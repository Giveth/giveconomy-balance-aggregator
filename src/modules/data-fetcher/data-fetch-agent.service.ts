import { Injectable, Logger } from '@nestjs/common';
import {
  Alert,
  DiscordAlertService,
} from 'src/modules/alert/discord-alert.service';
import {
  LoadBlockchainConfigService,
  SingleFetchConfig,
} from 'src/modules/data-fetcher/load-blockchain-config.service';
import { DataFetchStateService } from 'src/modules/fetch-state/data-fetch-state.service';
import {
  GraphqlClientAdapterService,
  SubgraphBalanceChangeEntity,
} from 'src/modules/subgraph/graphql-client-adapter.service';
import {
  redactFetchConfig,
  redactUrl,
} from 'src/modules/subgraph/subgraph-credentials';
import { TokenBalanceService } from 'src/modules/token-balance/token-balance.service';

@Injectable()
export class DataFetchAgentService {
  private logger = new Logger(DataFetchAgentService.name);
  constructor(
    readonly dataFetchStateService: DataFetchStateService,
    readonly loadBlockChainConfigService: LoadBlockchainConfigService,
    readonly tokenBalanceService: TokenBalanceService,
    readonly graphqlClientAdapterService: GraphqlClientAdapterService,
    readonly alerts: DiscordAlertService,
  ) {}

  async startFetch() {
    const blockChainConfig =
      await this.loadBlockChainConfigService.getBlockchainConfig();
    await this.dataFetchStateService.resetFetchStatesActiveStatus();
    Promise.all(
      blockChainConfig.networks.map(fetchConfig => {
        const fetchAgent = new FetchAgent(
          fetchConfig,
          this.dataFetchStateService,
          this.graphqlClientAdapterService,
          this.tokenBalanceService,
          this.loadBlockChainConfigService,
          this.alerts,
        );
        return fetchAgent.run();
      }),
    )
      .then(() => {
        this.logger.log('All fetch agents are running');
      })
      .catch(err => {
        this.logger.error('Error when starting fetch agents', String(err));
      });
  }
}

export class FetchAgent {
  isRunning = false;
  fetchId: string;
  private logger = new Logger(FetchAgent.name);
  private refusals = new RepeatedProblemLog(
    message => this.logger.error(message),
    count =>
      `Fetch id ${this.fetchId}: subgraph data refused on ${count} consecutive fetches, still retrying`,
  );
  private mismatchWarnings = new RepeatedProblemLog(
    message => this.logger.warn(message),
    count =>
      `Fetch id ${this.fetchId}: stored ${count} page(s) in a row with balances that don't add up`,
  );
  /**
   * A page was refused since the last fetch that got through, so the next
   * one that does sends a "recovered" alert.
   */
  private refusalPending = false;
  constructor(
    readonly fetchConfig: SingleFetchConfig,
    readonly dataFetchStateService: DataFetchStateService,
    readonly graphqlClientAdapterService: GraphqlClientAdapterService,
    readonly tokenBalanceService: TokenBalanceService,
    readonly loadBlockChainConfigService: LoadBlockchainConfigService,
    readonly alerts: DiscordAlertService,
  ) {}

  async run() {
    this.logger.log(
      `Start fetch - config: ${JSON.stringify(
        redactFetchConfig(this.fetchConfig),
      )}`,
    );
    this.fetchId = await this.dataFetchStateService.initializeFetchConfig(
      this.fetchConfig,
    );

    setInterval(() => {
      this.fetch();
    }, this.fetchConfig.fetchInterval);
  }

  async fetch() {
    // Previous fetch is still running
    if (this.isRunning) {
      this.logger.debug(`Fetch id ${this.fetchId} is still running`);
      return;
    }

    const subgraphPaginationLimit =
      await this.loadBlockChainConfigService.getSubgraphPaginationLimit();

    this.logger.debug('Fetching id ' + this.fetchId);

    try {
      this.isRunning = true;
      let fetchState = await this.dataFetchStateService.getFetchState(
        this.fetchId,
      );
      if (fetchState.resyncRequested) {
        // Done here, inside the isRunning guard, so no fetch of this network
        // can interleave with the wipe-and-rewind.
        this.logger.warn(
          `Re-sync requested for fetch id ${this.fetchId}: deleting network ${this.fetchConfig.network} balances and re-reading from the start`,
        );
        await this.dataFetchStateService.resetForResync(
          this.fetchId,
          this.fetchConfig.network,
        );
        fetchState = await this.dataFetchStateService.getFetchState(
          this.fetchId,
        );
      }
      const { lastUpdateTime, paginationSkip } = fetchState;
      const { subgraphUrl, contractAddress, subgraphApiKey } = this.fetchConfig;
      let latestBalanceChange: SubgraphBalanceChangeEntity;
      const take = 500;
      let skip = paginationSkip;
      // How far this network's balances are complete in the DB. It is the
      // subgraph head only once this fetch has caught up; while it is still
      // paging through history it is the last point saved. Reporting the head
      // mid-catch-up (as this used to) told consumers such as the GIVpower
      // snapshot fill that balances were complete when they were not.
      let indexedUpTo: { timestamp: number; number: number } | undefined;
      let mismatchStored = false;
      let result: {
        balanceChanges: SubgraphBalanceChangeEntity[];
        block: { timestamp: number; number: number };
      };

      // eslint-disable-next-line no-constant-condition
      while (true) {
        this.logger.debug(`
Fetch id ${this.fetchId} - subgraph url ${redactUrl(
          subgraphUrl,
        )} - last update time ${lastUpdateTime} - skip ${skip} - take ${take}
        `);
        result = await this.graphqlClientAdapterService.getBalanceChanges({
          subgraphUrl,
          contractAddress,
          sinceTimestamp: lastUpdateTime,
          skip,
          take,
          subgraphApiKey,
        });
        const { balanceChanges } = result;
        let reachedPaginationLimit = false;
        if (balanceChanges.length > 0) {
          latestBalanceChange = balanceChanges[balanceChanges.length - 1];
          reachedPaginationLimit =
            skip + balanceChanges.length >= subgraphPaginationLimit;
          if (reachedPaginationLimit) {
            this.logger.debug(
              `Reached pagination limit. Fetch id ${this.fetchId}, last update time ${latestBalanceChange.time}\n`,
              `Next time start from the latest balance change time minus 1 second\n`,
              `Popping all balance changes with time ${latestBalanceChange.time}`,
            );

            do {
              this.logger.debug(
                `Popping balance change with time ${
                  balanceChanges[balanceChanges.length - 1].time
                }`,
              );
              balanceChanges.pop();
            } while (
              balanceChanges.length > 0 &&
              balanceChanges[balanceChanges.length - 1].time ===
                latestBalanceChange.time
            );
          }

          // Check only what this page will save: popped changes come back in
          // the next fetch and are checked then.
          const mismatches = await this.checkPage(balanceChanges);
          mismatchStored = mismatchStored || mismatches;

          // TODO: save token balance and updating fetch state should be in a transaction
          await this.tokenBalanceService.saveTokenBalanceFromSubgraphMany(
            balanceChanges,
            this.fetchConfig.network,
          );
          this.logger.debug(
            `Fetched ${balanceChanges.length} for id ${this.fetchId} and persisted`,
          );

          skip += balanceChanges.length;
          await this.dataFetchStateService.updatePaginationSkip(
            this.fetchId,
            skip,
          );
        }

        if (balanceChanges.length < take || reachedPaginationLimit) {
          // Update last update time and block number and reset pagination skip
          if (latestBalanceChange) {
            this.logger.debug(
              `Fetching completed. Fetch id ${this.fetchId}, last update time ${latestBalanceChange.time}`,
            );
            let lastUpdateTime = +latestBalanceChange.time;
            let lastBlockNumber = +latestBalanceChange.block;

            if (reachedPaginationLimit) {
              lastUpdateTime = lastUpdateTime > 0 ? lastUpdateTime - 1 : 0;
              lastBlockNumber = lastBlockNumber > 0 ? lastBlockNumber - 1 : 0;
            }

            await this.dataFetchStateService.updateLastUpdateTimeAndBlockNumber(
              this.fetchId,
              {
                lastUpdateTime,
                lastBlockNumber,
              },
            );
            if (reachedPaginationLimit) {
              indexedUpTo = {
                timestamp: lastUpdateTime,
                number: lastBlockNumber,
              };
            }
          } else {
            await this.dataFetchStateService.updatePaginationSkip(
              this.fetchId,
              0,
            );
          }
          break;
        }
      }

      await this.dataFetchStateService.updateLatestIndexedBlockNumberAndTimestamp(
        this.fetchId,
        indexedUpTo ?? result.block,
      );
      const refusedFetches = this.refusals.clear();
      if (refusedFetches > 0) {
        this.logger.log(
          `Fetch id ${this.fetchId} accepted the subgraph data after ${refusedFetches} refused fetch(es)`,
        );
      }
      if (!mismatchStored) {
        this.mismatchWarnings.clear();
      }
      // Only refusals recover: rows that didn't add up stay stored, so a
      // mismatch warning gets no follow-up.
      if (this.refusalPending) {
        this.refusalPending = false;
        const sent = this.alerts.send({
          severity: 'info',
          title: `Recovered: ${this.networkLabel()}`,
          description:
            'The network fetched without refusing a page again and is advancing.',
          fields: [
            ...this.networkFields(),
            {
              name: 'Refused fetches before recovery',
              value: `${refusedFetches}`,
            },
          ],
          dedupeKey: `recovered:${this.fetchConfig.network}`,
        });
        if (sent) {
          // So a refusal right after this note alerts at once instead of
          // leaving "Recovered" as the channel's last word on a stalled
          // network. A recovery note is itself throttled, which bounds a
          // network that keeps flapping.
          this.alerts.resetThrottle(this.refusalAlertKey());
        }
      }
    } catch (e) {
      if (e instanceof RefusedPageError) {
        const consecutive = this.refusals.report(e.message);
        this.refusalPending = true;
        this.alerts.send({
          severity: 'error',
          title: `Subgraph page refused: ${this.networkLabel()}`,
          description: `${e.message}. The network stops advancing until a fetch is accepted, which also holds back least-indexed-block-timestamp and the GIVpower snapshot fill.`,
          fields: [
            ...this.networkFields(),
            { name: 'Problem', value: 'negative balance' },
            ...changeFields(e.offending),
            { name: 'Offending changes', value: `${e.offendingCount}` },
            { name: 'Consecutive refused fetches', value: `${consecutive}` },
          ],
          dedupeKey: this.refusalAlertKey(),
        });
      } else {
        this.logger.error(`Error on fetch id ${this.fetchId} - `, String(e));
      }
    } finally {
      this.isRunning = false;
    }
  }

  /**
   * Check a subgraph page before it is stored.
   *
   * Why: the gateway routes each query to one of several indexers, and on
   * 2026-10-26 one served an Optimism index missing all history before
   * ~Oct 2025 (Giveth/GIVeconomy-service#68). Its withdrawals came back with
   * newBalance far below zero, and its deposits with newBalance too low.
   *
   * - A negative newBalance throws `RefusedPageError`: a staked balance can't
   *   be negative. Nothing of the page is stored and the saved position is
   *   kept (pages saved earlier in the same fetch stay), so the next tick
   *   retries the same page, likely on a healthy indexer. A source that stays
   *   wrong stalls this network (and, through
   *   least-indexed-block-timestamp, the GIVpower snapshot fill).
   * - Balances that don't add up are only warned about; the page is stored
   *   as returned. Each change should continue the wallet's history:
   *   previous balance + amount = newBalance (withdrawal amounts are
   *   negative). The previous balance is the wallet's earlier change in this
   *   page, else its latest stored balance, else 0. A change at or before the
   *   block of the stored latest balance (re-delivered, or a page boundary
   *   inside that block) isn't compared.
   *
   * @returns whether the page had balances that don't add up
   */
  private async checkPage(
    balanceChanges: SubgraphBalanceChangeEntity[],
  ): Promise<boolean> {
    if (balanceChanges.length === 0) {
      return false;
    }

    const negativeChanges = balanceChanges.filter(change =>
      String(change.newBalance).trim().startsWith('-'),
    );
    if (negativeChanges.length > 0) {
      const [first] = negativeChanges;
      throw new RefusedPageError(
        `Subgraph returned ${negativeChanges.length} negative balance(s) for fetch id ${this.fetchId}` +
          ` (e.g. ${first.account} newBalance ${first.newBalance} at time ${first.time}, id ${first.id});` +
          ' refusing the page and retrying next tick',
        { change: first },
        negativeChanges.length,
      );
    }

    const stored = await this.tokenBalanceService.getLatestBalances(
      [...new Set(balanceChanges.map(change => change.account))],
      this.fetchConfig.network,
    );
    const previousInPage = new Map<string, bigint>();
    const mismatches: OffendingChange[] = [];
    for (const change of balanceChanges) {
      const latest = stored.get(change.account);
      const block = Number(change.block);
      const newBalance = toBigInt(change.newBalance);
      if (latest && block <= latest.fromBlock) {
        // Not compared. One in the stored block may be stored already or
        // follow the stored balance; either way the next change continues
        // from it.
        if (block === latest.fromBlock && newBalance !== undefined) {
          previousInPage.set(change.account, newBalance);
        }
        continue;
      }
      const amount = toBigInt(change.amount);
      const previous =
        previousInPage.get(change.account) ??
        toBigInt(latest ? latest.balance : '0');
      if (
        previous === undefined ||
        amount === undefined ||
        newBalance === undefined ||
        previous + amount !== newBalance
      ) {
        mismatches.push({ change, previous: `${previous}` });
      }
      if (newBalance !== undefined) {
        previousInPage.set(change.account, newBalance);
      }
    }
    if (mismatches.length === 0) {
      return false;
    }
    const [first] = mismatches;
    const message =
      `Subgraph returned ${mismatches.length} balance change(s) that don't add up for fetch id ${this.fetchId}` +
      ` (e.g. ${first.change.account} ${first.previous} + ${first.change.amount} != ${first.change.newBalance} at block ${first.change.block}, id ${first.change.id});` +
      ' storing them as returned';
    const consecutive = this.mismatchWarnings.report(message);
    this.alerts.send({
      severity: 'warning',
      title: `Balance changes that don't add up: ${this.networkLabel()}`,
      description: `${message}. Check the wallet against the subgraph; if the stored balances are wrong, re-sync the network.`,
      fields: [
        ...this.networkFields(),
        { name: 'Problem', value: "balances don't add up" },
        ...changeFields(first),
        { name: 'Offending changes', value: `${mismatches.length}` },
        { name: 'Consecutive pages', value: `${consecutive}` },
      ],
      dedupeKey: `mismatch:${this.fetchConfig.network}`,
    });
    return true;
  }

  private refusalAlertKey(): string {
    return `refusal:${this.fetchConfig.network}`;
  }

  private networkLabel(): string {
    return `${this.fetchConfig.name} (${this.fetchConfig.network})`;
  }

  private networkFields(): Alert['fields'] {
    return [
      { name: 'Network', value: this.networkLabel() },
      { name: 'Fetch id', value: `${this.fetchId}` },
    ];
  }
}

const REPEAT_LOG_INTERVAL_MS = 60_000;

type OffendingChange = {
  change: SubgraphBalanceChangeEntity;
  /** Balance the change should have continued from */
  previous?: string;
};

class RefusedPageError extends Error {
  constructor(
    message: string,
    readonly offending: OffendingChange,
    readonly offendingCount: number,
  ) {
    super(message);
  }
}

const formatTime = (seconds: string | number): string => {
  const date = new Date(Number(seconds) * 1000);
  return Number.isNaN(date.getTime())
    ? `${seconds}`
    : `${date.toISOString()} (${seconds})`;
};

const changeFields = ({
  change,
  previous,
}: OffendingChange): Alert['fields'] => [
  { name: 'Wallet', value: change.account, inline: false },
  { name: 'Block', value: `${change.block}` },
  { name: 'Time', value: formatTime(change.time) },
  { name: 'Change id', value: `${change.id}`, inline: false },
  ...(previous !== undefined
    ? [{ name: 'Previous balance', value: previous }]
    : []),
  { name: 'Amount', value: `${change.amount}` },
  { name: 'New balance', value: `${change.newBalance}` },
];

/**
 * A problem that recurs every tick while its cause lasts would log the same
 * line every few seconds. Log a message in full whenever it differs from the
 * last one, so the wallet, block and id of each new case are kept, and while
 * it repeats unchanged only a count about once a minute.
 */
class RepeatedProblemLog {
  private count = 0;
  private lastMessage: string | undefined;
  private lastLoggedAt = 0;

  constructor(
    private readonly log: (message: string) => void,
    private readonly summary: (count: number) => string,
  ) {}

  /** @returns how many reports there were since the last clear */
  report(message: string): number {
    this.count += 1;
    const now = Date.now();
    if (message !== this.lastMessage) {
      this.log(message);
      this.lastMessage = message;
      this.lastLoggedAt = now;
    } else if (now - this.lastLoggedAt >= REPEAT_LOG_INTERVAL_MS) {
      this.log(this.summary(this.count));
      this.lastLoggedAt = now;
    }
    return this.count;
  }

  /** @returns how many reports there were since the last clear */
  clear(): number {
    const count = this.count;
    this.count = 0;
    this.lastMessage = undefined;
    this.lastLoggedAt = 0;
    return count;
  }
}

const toBigInt = (value: string): bigint | undefined => {
  try {
    return BigInt(String(value).trim());
  } catch {
    return undefined;
  }
};
