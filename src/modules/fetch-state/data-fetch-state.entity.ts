import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity()
export class DataFetchState {
  @PrimaryColumn()
  id: string;

  @Column()
  contractAddress: string;

  @Column()
  network: number;

  @Column()
  lastUpdateTime: number;

  @Column()
  lastBlockNumber: number;

  @Column()
  paginationSkip: number;

  @Column()
  latestIndexedBlockNumber: number;

  @Column()
  latestIndexedBlockTimestamp: number;

  @Column({ default: false })
  isActive: boolean;

  /**
   * Set by `scripts/request-resync` when this network's subgraph data was
   * wrong and has been fixed (issue Giveth/GIVeconomy-service#68). The fetch
   * agent then deletes the network's stored balances and re-reads it from the
   * start. Without it, the agent resumes from its saved position, so wallets
   * that never move again keep their wrong balances forever.
   */
  @Column({ default: false })
  resyncRequested: boolean;
}
