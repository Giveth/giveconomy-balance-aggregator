/**
 * Ask the running aggregator to re-read one or more networks from the start.
 *
 *   npm run resync:request -- 10          # Optimism
 *   node dist/scripts/request-resync.js 10 100
 *
 * Use it after a network's stored balances were built from wrong subgraph data
 * that has since been fixed (issue Giveth/GIVeconomy-service#68: on 2026-10-26
 * a faulty indexer behind the gateway served an Optimism index missing all
 * history before ~Oct 2025). The aggregator resumes from its saved position
 * even when the subgraph URL changes, so without a re-sync wallets that never
 * move again keep their wrong balances.
 *
 * This only sets a flag; the service does not need to be stopped. Within
 * seconds the network's agent deletes that network's stored balances and
 * re-reads it from block 0, from the subgraph URL it loaded at boot. So deploy
 * the corrected `subgraphUrl` and restart the service first, and pause the
 * GIVeconomy snapshot fill until the network catches up (see the README,
 * "Re-syncing a network").
 *
 * It connects with its own connection that never syncs the schema or runs
 * migrations, and prints which database it targets (chosen by NODE_ENV).
 */
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';

import ConfigureModule from '../modules/configure.module';
import { getDatabaseConnectionOptions } from '../modules/database.module';
import { DataFetchState } from '../modules/fetch-state/data-fetch-state.entity';
import { DataFetchStateService } from '../modules/fetch-state/data-fetch-state.service';

@Module({
  imports: [
    ConfigureModule,
    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (configService: ConfigService) =>
        getDatabaseConnectionOptions(configService),
    }),
    TypeOrmModule.forFeature([DataFetchState]),
  ],
  providers: [DataFetchStateService],
})
class RequestResyncModule {}

const parseNetworks = (args: string[]): number[] => {
  const networks = args.map(arg => Number(arg));
  if (
    networks.length === 0 ||
    networks.some(network => !Number.isInteger(network) || network <= 0)
  ) {
    throw new Error(
      'Usage: request-resync <networkId> [<networkId> ...]  (e.g. 10 for Optimism)',
    );
  }
  return networks;
};

async function main() {
  const networks = parseNetworks(process.argv.slice(2));
  const app = await NestFactory.createApplicationContext(RequestResyncModule, {
    logger: ['error', 'warn', 'log'],
  });
  try {
    const config = app.get(ConfigService);
    console.log(
      `Target database: ${config.get<string>(
        'DATABASE_NAME',
      )} on ${config.get<string>('DATABASE_HOST')}:${config.get<string>(
        'DATABASE_PORT',
      )} (NODE_ENV=${process.env.NODE_ENV ?? 'unset'})`,
    );
    const service = app.get(DataFetchStateService);
    let missing = 0;
    for (const network of networks) {
      const flagged = await service.requestResync(network);
      if (flagged === 0) {
        missing += 1;
        console.error(
          `No active fetch state for network ${network}; nothing flagged`,
        );
      } else {
        console.log(
          `Re-sync requested for network ${network} (${flagged} fetch state)`,
        );
      }
    }
    process.exitCode = missing > 0 ? 1 : 0;
  } finally {
    await app.close();
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
