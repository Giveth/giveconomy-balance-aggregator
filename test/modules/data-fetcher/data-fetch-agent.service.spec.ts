import { ConsoleLogger, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { DiscordAlertService } from 'src/modules/alert/discord-alert.service';
import { FetchAgent } from 'src/modules/data-fetcher/data-fetch-agent.service';
import { SingleFetchConfig } from 'src/modules/data-fetcher/load-blockchain-config.service';
import { DataFetchState } from 'src/modules/fetch-state/data-fetch-state.entity';
import { SubgraphBalanceChangeEntity } from 'src/modules/subgraph/graphql-client-adapter.service';

jest.mock('axios');
const mockedPost = axios.post as jest.MockedFunction<typeof axios.post>;

const makeAlerts = (enabled = false) =>
  new DiscordAlertService({
    get: (key: string) =>
      enabled
        ? {
            DISCORD_BOT_TOKEN: 'bot-token',
            DISCORD_ALERT_CHANNEL_ID: '42',
          }[key]
        : undefined,
  } as unknown as ConfigService);

const FETCH_CONFIG: SingleFetchConfig = {
  name: 'optimism',
  network: 10,
  contractAddress: '0x301c739cf6bfb6b47a74878bdeb13f92f13ae5e7',
  subgraphUrl: 'https://subgraph.example.com',
  fetchInterval: 5000,
};

const HEAD = { number: 140_000_000, timestamp: 1_764_000_000 };

// By default each change is a first deposit of 1 by its own wallet, so it
// passes the continuity check against an empty store.
const change = (
  time: number,
  block: number,
  newBalance = '1',
  overrides: Partial<SubgraphBalanceChangeEntity> = {},
): SubgraphBalanceChangeEntity => ({
  id: `${block}`,
  time: `${time}`,
  block: `${block}`,
  newBalance,
  amount: '1',
  account: `0x${block}`,
  contractAddress: FETCH_CONFIG.contractAddress,
  ...overrides,
});

const makeAgent = (params: {
  state?: Partial<DataFetchState>;
  pages: SubgraphBalanceChangeEntity[][];
  paginationLimit?: number;
  stored?: Record<string, { balance: string; fromBlock: number }>;
  alerts?: DiscordAlertService;
}) => {
  let state: Partial<DataFetchState> = {
    id: 'fetch-id',
    lastUpdateTime: 0,
    paginationSkip: 0,
    resyncRequested: false,
    ...params.state,
  };
  const dataFetchStateService = {
    getFetchState: jest.fn(async () => ({ ...state })),
    resetForResync: jest.fn(async () => {
      state = { ...state, lastUpdateTime: 0, paginationSkip: 0 };
      state.resyncRequested = false;
    }),
    updatePaginationSkip: jest.fn(async () => undefined),
    updateLastUpdateTimeAndBlockNumber: jest.fn(async () => undefined),
    updateLatestIndexedBlockNumberAndTimestamp: jest.fn(async () => undefined),
  };
  const pages = [...params.pages];
  const graphqlClientAdapterService = {
    getBalanceChanges: jest.fn(async () => ({
      balanceChanges: pages.shift() ?? [],
      block: HEAD,
    })),
  };
  const tokenBalanceService = {
    saveTokenBalanceFromSubgraphMany: jest.fn(async () => []),
    getLatestBalances: jest.fn(
      async () => new Map(Object.entries(params.stored ?? {})),
    ),
  };
  const loadBlockChainConfigService = {
    getSubgraphPaginationLimit: jest.fn(
      async () => params.paginationLimit ?? 4000,
    ),
  };
  const agent = new FetchAgent(
    FETCH_CONFIG,
    dataFetchStateService as never,
    graphqlClientAdapterService as never,
    tokenBalanceService as never,
    loadBlockChainConfigService as never,
    params.alerts ?? makeAlerts(),
  );
  agent.fetchId = 'fetch-id';
  return {
    agent,
    dataFetchStateService,
    graphqlClientAdapterService,
    tokenBalanceService,
  };
};

describe('FetchAgent', () => {
  it('reports the subgraph head as indexed once it has caught up', async () => {
    const { agent, dataFetchStateService } = makeAgent({
      pages: [[change(100, 10), change(200, 20)]],
    });

    await agent.fetch();

    expect(
      dataFetchStateService.updateLatestIndexedBlockNumberAndTimestamp,
    ).toHaveBeenCalledWith('fetch-id', HEAD);
  });

  it('reports only the last saved point, not the head, while still catching up', async () => {
    // Pagination limit 2: the fetch stops mid-history, drops the changes at
    // the last timestamp and resumes from one second before it next time.
    const { agent, dataFetchStateService } = makeAgent({
      pages: [[change(100, 10), change(200, 20)]],
      paginationLimit: 2,
    });

    await agent.fetch();

    expect(
      dataFetchStateService.updateLastUpdateTimeAndBlockNumber,
    ).toHaveBeenCalledWith('fetch-id', {
      lastUpdateTime: 199,
      lastBlockNumber: 19,
    });
    expect(
      dataFetchStateService.updateLatestIndexedBlockNumberAndTimestamp,
    ).toHaveBeenCalledWith('fetch-id', { timestamp: 199, number: 19 });
  });

  it('wipes and rewinds a network flagged for re-sync before fetching it', async () => {
    const {
      agent,
      dataFetchStateService,
      graphqlClientAdapterService,
      tokenBalanceService,
    } = makeAgent({
      state: { lastUpdateTime: 1_700_000_000, resyncRequested: true },
      pages: [[change(100, 10)]],
    });

    await agent.fetch();

    expect(dataFetchStateService.resetForResync).toHaveBeenCalledWith(
      'fetch-id',
      FETCH_CONFIG.network,
    );
    expect(
      dataFetchStateService.resetForResync.mock.invocationCallOrder[0],
    ).toBeLessThan(
      graphqlClientAdapterService.getBalanceChanges.mock.invocationCallOrder[0],
    );
    expect(graphqlClientAdapterService.getBalanceChanges).toHaveBeenCalledWith(
      expect.objectContaining({ sinceTimestamp: 0, skip: 0 }),
    );
    expect(
      tokenBalanceService.saveTokenBalanceFromSubgraphMany,
    ).toHaveBeenCalled();
  });

  it('does not reset a network that was not flagged', async () => {
    const { agent, dataFetchStateService } = makeAgent({
      state: { lastUpdateTime: 1_700_000_000 },
      pages: [[]],
    });

    await agent.fetch();

    expect(dataFetchStateService.resetForResync).not.toHaveBeenCalled();
  });
  it('stores nothing and keeps its position when a page holds a negative balance', async () => {
    const { agent, dataFetchStateService, tokenBalanceService } = makeAgent({
      state: { lastUpdateTime: 1_700_000_000 },
      pages: [
        [
          change(1_700_000_100, 10),
          change(1_700_000_200, 20, '-109300305476177184924781738'),
        ],
      ],
    });

    await agent.fetch();

    expect(
      tokenBalanceService.saveTokenBalanceFromSubgraphMany,
    ).not.toHaveBeenCalled();
    expect(dataFetchStateService.updatePaginationSkip).not.toHaveBeenCalled();
    expect(
      dataFetchStateService.updateLastUpdateTimeAndBlockNumber,
    ).not.toHaveBeenCalled();
    expect(
      dataFetchStateService.updateLatestIndexedBlockNumberAndTimestamp,
    ).not.toHaveBeenCalled();
    expect(agent.isRunning).toBe(false);
  });

  it('retries the refused page on the next tick and stores it once it is clean', async () => {
    const {
      agent,
      dataFetchStateService,
      graphqlClientAdapterService,
      tokenBalanceService,
    } = makeAgent({
      state: { lastUpdateTime: 1_700_000_000 },
      pages: [[change(1_700_000_100, 10, '-5')], [change(1_700_000_100, 10)]],
    });

    await agent.fetch();

    // The refused fetch moved nothing, so the retry must ask for the same page.
    expect(dataFetchStateService.updatePaginationSkip).not.toHaveBeenCalled();
    expect(
      dataFetchStateService.updateLastUpdateTimeAndBlockNumber,
    ).not.toHaveBeenCalled();
    expect(
      dataFetchStateService.updateLatestIndexedBlockNumberAndTimestamp,
    ).not.toHaveBeenCalled();

    await agent.fetch();

    const calls = graphqlClientAdapterService.getBalanceChanges.mock
      .calls as unknown as Array<[Record<string, unknown>]>;
    expect(calls).toHaveLength(2);
    expect(calls[1][0]).toEqual(calls[0][0]);
    expect(
      tokenBalanceService.saveTokenBalanceFromSubgraphMany,
    ).toHaveBeenCalledTimes(1);
  });

  it('keeps a page saved earlier in the fetch when a later page is refused', async () => {
    // A full page (take = 500) makes the fetch ask for the next one.
    const firstPage = Array.from({ length: 500 }, (_, i) =>
      change(1_700_000_000 + i + 1, 1000 + i),
    );
    const { agent, dataFetchStateService, tokenBalanceService } = makeAgent({
      state: { lastUpdateTime: 1_700_000_000 },
      pages: [firstPage, [change(1_700_001_000, 2000, '-5')]],
    });

    await agent.fetch();

    expect(
      tokenBalanceService.saveTokenBalanceFromSubgraphMany,
    ).toHaveBeenCalledTimes(1);
    expect(
      tokenBalanceService.saveTokenBalanceFromSubgraphMany,
    ).toHaveBeenCalledWith(firstPage, FETCH_CONFIG.network);
    expect(dataFetchStateService.updatePaginationSkip.mock.calls).toEqual([
      ['fetch-id', 500],
    ]);
    expect(
      dataFetchStateService.updateLastUpdateTimeAndBlockNumber,
    ).not.toHaveBeenCalled();
    expect(
      dataFetchStateService.updateLatestIndexedBlockNumberAndTimestamp,
    ).not.toHaveBeenCalled();
  });

  it('logs a refusal in full when it changes, otherwise a count about once a minute', async () => {
    const pages = [
      ...Array.from({ length: 4 }, () => [change(100, 10, '-5')]),
      [change(100, 10, '-7')],
    ];
    const { agent } = makeAgent({ pages });
    const errorLog = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const now = jest.spyOn(Date, 'now');
    try {
      now.mockReturnValue(1_000_000);
      await agent.fetch(); // 1st: full error
      now.mockReturnValue(1_030_000);
      await agent.fetch(); // 30 s later: quiet
      now.mockReturnValue(1_060_000);
      await agent.fetch(); // 60 s after the last log: count
      now.mockReturnValue(1_070_000);
      await agent.fetch(); // quiet
      now.mockReturnValue(1_075_000);
      await agent.fetch(); // different detail: full error again

      const messages = errorLog.mock.calls.map(([message]) => `${message}`);
      expect(messages).toHaveLength(3);
      expect(messages[0]).toContain('newBalance -5');
      expect(messages[1]).toContain('3 consecutive fetches');
      expect(messages[2]).toContain('newBalance -7');
    } finally {
      errorLog.mockRestore();
      now.mockRestore();
    }
  });

  it('logs a failed request without its headers, which carry the API key', async () => {
    const output: string[] = [];
    const capture = (chunk: unknown) => {
      output.push(String(chunk));
      return true;
    };
    const stdout = jest.spyOn(process.stdout, 'write');
    const stderr = jest.spyOn(process.stderr, 'write');
    stdout.mockImplementation(capture as never);
    stderr.mockImplementation(capture as never);
    Logger.overrideLogger(new ConsoleLogger());
    try {
      const { agent, graphqlClientAdapterService } = makeAgent({ pages: [] });
      graphqlClientAdapterService.getBalanceChanges.mockRejectedValueOnce(
        Object.assign(new Error('connect ECONNREFUSED'), {
          config: { headers: { Authorization: 'Bearer secret-key' } },
        }),
      );
      await agent.fetch();
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }

    expect(output.join('')).toContain('connect ECONNREFUSED');
    expect(output.join('')).not.toContain('secret-key');
  });

  describe('balances that do not add up', () => {
    const WALLET = '0xwallet';
    const stored = { [WALLET]: { balance: '100', fromBlock: 5 } };
    let warnLog: jest.SpyInstance;
    beforeEach(() => {
      warnLog = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
    });
    afterEach(() => warnLog.mockRestore());

    it('stores a mismatching page as returned and warns', async () => {
      // Stored 100, deposit 50: an index missing the earlier history says 50.
      const page = [change(100, 10, '50', { account: WALLET, amount: '50' })];
      const { agent, dataFetchStateService, tokenBalanceService } = makeAgent({
        stored,
        pages: [page],
      });

      await agent.fetch();

      expect(tokenBalanceService.getLatestBalances).toHaveBeenCalledWith(
        [WALLET],
        FETCH_CONFIG.network,
      );
      expect(
        tokenBalanceService.saveTokenBalanceFromSubgraphMany,
      ).toHaveBeenCalledWith(page, FETCH_CONFIG.network);
      expect(
        dataFetchStateService.updateLastUpdateTimeAndBlockNumber,
      ).toHaveBeenCalledWith('fetch-id', {
        lastUpdateTime: 100,
        lastBlockNumber: 10,
      });
      expect(warnLog).toHaveBeenCalledTimes(1);
      expect(`${warnLog.mock.calls[0][0]}`).toContain(
        `${WALLET} 100 + 50 != 50 at block 10`,
      );
    });

    it('does not warn about a page that continues the stored history', async () => {
      const page = [
        change(100, 10, '150', { account: WALLET, amount: '50' }),
        change(200, 20, '120', { account: WALLET, amount: '-30' }),
      ];
      const { agent, tokenBalanceService } = makeAgent({
        stored,
        pages: [page],
      });

      await agent.fetch();

      expect(warnLog).not.toHaveBeenCalled();
      expect(
        tokenBalanceService.saveTokenBalanceFromSubgraphMany,
      ).toHaveBeenCalledWith(page, FETCH_CONFIG.network);
    });

    it('does not compare re-delivered or older changes, and still stores them', async () => {
      // Stored latest is 150 from block 20 (+100 then +50 in that block).
      // The page re-delivers an older change and both block-20 changes, then
      // a new one that continues from the last of them.
      const page = [
        change(100, 15, '999', { account: WALLET, amount: '1' }),
        change(200, 20, '100', { account: WALLET, amount: '100' }),
        change(200, 20, '150', { account: WALLET, amount: '50' }),
        change(300, 30, '170', { account: WALLET, amount: '20' }),
      ];
      const { agent, tokenBalanceService } = makeAgent({
        stored: { [WALLET]: { balance: '150', fromBlock: 20 } },
        pages: [page],
      });

      await agent.fetch();

      expect(warnLog).not.toHaveBeenCalled();
      expect(
        tokenBalanceService.saveTokenBalanceFromSubgraphMany,
      ).toHaveBeenCalledWith(page, FETCH_CONFIG.network);
    });

    it('does not warn about two changes in one block split across a page boundary', async () => {
      // Page 1 ends with the wallet's first change in block 2000 (balance
      // 100); page 2 starts with its second change in that block, then a
      // later one. By page 2 the first change is the stored latest.
      const firstPage = [
        ...Array.from({ length: 499 }, (_, i) =>
          change(1_700_000_000 + i + 1, 1000 + i),
        ),
        change(1_700_001_000, 2000, '100', { account: WALLET, amount: '100' }),
      ];
      const secondPage = [
        change(1_700_001_000, 2000, '130', { account: WALLET, amount: '30' }),
        change(1_700_002_000, 3000, '110', { account: WALLET, amount: '-20' }),
      ];
      const { agent, tokenBalanceService } = makeAgent({
        state: { lastUpdateTime: 1_700_000_000 },
        pages: [firstPage, secondPage],
      });
      tokenBalanceService.getLatestBalances
        .mockResolvedValueOnce(new Map())
        .mockResolvedValueOnce(
          new Map([[WALLET, { balance: '100', fromBlock: 2000 }]]),
        );

      await agent.fetch();

      expect(warnLog).not.toHaveBeenCalled();
      expect(
        tokenBalanceService.saveTokenBalanceFromSubgraphMany.mock.calls,
      ).toEqual([
        [firstPage, FETCH_CONFIG.network],
        [secondPage, FETCH_CONFIG.network],
      ]);
    });

    it('does not check or warn about changes popped at the pagination limit', async () => {
      const kept = change(100, 10);
      // Mismatching, but popped: it comes back in the next fetch.
      const popped = change(200, 20, '50', { account: WALLET, amount: '1' });
      const { agent, tokenBalanceService } = makeAgent({
        pages: [[kept, popped]],
        paginationLimit: 2,
      });

      await agent.fetch();

      expect(warnLog).not.toHaveBeenCalled();
      expect(
        tokenBalanceService.saveTokenBalanceFromSubgraphMany,
      ).toHaveBeenCalledWith([kept], FETCH_CONFIG.network);
    });
  });

  describe('Discord alerts', () => {
    type Embed = {
      title: string;
      color: number;
      fields: { name: string; value: string }[];
    };
    const embedsPosted = () =>
      mockedPost.mock.calls.map(
        ([, payload]) => (payload as { embeds: Embed[] }).embeds[0],
      );
    const field = (embed: Embed, name: string) =>
      embed.fields.find(f => f.name === name)?.value;

    let errorLog: jest.SpyInstance;
    let warnLog: jest.SpyInstance;
    beforeEach(() => {
      mockedPost.mockReset();
      mockedPost.mockResolvedValue({ status: 204 } as never);
      errorLog = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      warnLog = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
    });
    afterEach(() => {
      errorLog.mockRestore();
      warnLog.mockRestore();
    });

    it('alerts once on a refusal, not again on a repeat, and once on recovery', async () => {
      const alerts = makeAlerts(true);
      const negative = change(1_700_000_100, 10, '-5');
      const { agent } = makeAgent({
        alerts,
        pages: [[negative], [negative], [change(1_700_000_100, 10)]],
      });

      await agent.fetch();
      await agent.fetch();
      await alerts.whenIdle();

      let embeds = embedsPosted();
      expect(embeds).toHaveLength(1);
      expect(embeds[0].title).toContain('Subgraph page refused: optimism (10)');
      expect(field(embeds[0], 'Problem')).toBe('negative balance');
      expect(field(embeds[0], 'Wallet')).toBe(negative.account);
      expect(field(embeds[0], 'Block')).toBe('10');
      expect(field(embeds[0], 'New balance')).toBe('-5');
      expect(field(embeds[0], 'Consecutive refused fetches')).toBe('1');

      await agent.fetch(); // clean
      await alerts.whenIdle();

      embeds = embedsPosted();
      expect(embeds).toHaveLength(2);
      expect(embeds[1].title).toBe('Recovered: optimism (10)');
      expect(field(embeds[1], 'Refused fetches before recovery')).toBe('2');
      expect(mockedPost.mock.calls[0][0]).toBe(
        'https://discord.com/api/v10/channels/42/messages',
      );
    });

    it('warns about balances that do not add up, with their balances, and sends no recovery', async () => {
      const alerts = makeAlerts(true);
      const { agent } = makeAgent({
        alerts,
        stored: { '0xwallet': { balance: '100', fromBlock: 5 } },
        pages: [
          [change(100, 10, '50', { account: '0xwallet', amount: '50' })],
          [],
        ],
      });

      await agent.fetch();
      await alerts.whenIdle();

      let embeds = embedsPosted();
      expect(embeds).toHaveLength(1);
      expect(embeds[0].color).toBe(0xf1c40f);
      expect(field(embeds[0], 'Problem')).toBe("balances don't add up");
      expect(field(embeds[0], 'Previous balance')).toBe('100');
      expect(field(embeds[0], 'Amount')).toBe('50');
      expect(field(embeds[0], 'New balance')).toBe('50');

      await agent.fetch(); // no mismatch, but the stored rows are still wrong
      await alerts.whenIdle();

      embeds = embedsPosted();
      expect(embeds).toHaveLength(1);
    });

    it('alerts a refusal right after a recovery, within the throttle window', async () => {
      const alerts = makeAlerts(true);
      const negative = change(1_700_000_100, 10, '-5');
      const clean = change(1_700_000_100, 10);
      const { agent } = makeAgent({
        alerts,
        pages: [[negative], [clean], [negative]],
      });

      await agent.fetch(); // refused
      await agent.fetch(); // recovered
      await agent.fetch(); // refused again, a few seconds later
      await alerts.whenIdle();

      expect(embedsPosted().map(embed => embed.title)).toEqual([
        'Subgraph page refused: optimism (10)',
        'Recovered: optimism (10)',
        'Subgraph page refused: optimism (10)',
      ]);
    });

    it('sends nothing, not even a recovery, when alerts are off', async () => {
      const { agent } = makeAgent({
        pages: [[change(1_700_000_100, 10, '-5')], [change(1_700_000_100, 10)]],
      });

      await agent.fetch();
      await agent.fetch();

      expect(mockedPost).not.toHaveBeenCalled();
    });
  });
});
