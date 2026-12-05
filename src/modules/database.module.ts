import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CreateTokenBalanceInsertTrigger1684090897120 } from 'src/migrations/1684090897120-CreateTokenBalanceInsertTrigger';
import { DataFetchState } from 'src/modules/fetch-state/data-fetch-state.entity';
import { TokenBalanceUpdate } from 'src/modules/token-balance/token-balance-update.entity';
import { TokenBalance } from 'src/modules/token-balance/token-balance.entity';
import { DataSource } from 'typeorm';
import { PostgresConnectionOptions } from 'typeorm/driver/postgres/PostgresConnectionOptions';

/**
 * Connection to the service database from the loaded env config, without
 * schema sync or migrations. The service adds those in `DatabaseModule`;
 * one-off scripts use this as is so they never alter the schema.
 */
export const getDatabaseConnectionOptions = (
  configService: ConfigService,
): PostgresConnectionOptions => ({
  type: 'postgres',
  host: configService.get<string>('DATABASE_HOST'),
  port: configService.get<number>('DATABASE_PORT'),
  username: configService.get<string>('DATABASE_USER'),
  password: configService.get<string>('DATABASE_PASSWORD'),
  database: configService.get<string>('DATABASE_NAME'),
  entities: [TokenBalance, TokenBalanceUpdate, DataFetchState],
  synchronize: false,
  ssl:
    configService.get<string>('DATABASE_SSL') !== 'false'
      ? configService.get<string>('CA_CERT')
        ? {
            rejectUnauthorized: true,
            ca: configService.get<string>('CA_CERT'),
          }
        : {
            rejectUnauthorized: false,
          }
      : false,
});

@Module({
  imports: [
    ConfigModule,
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: async (
        configService: ConfigService,
      ): Promise<PostgresConnectionOptions> => ({
        ...getDatabaseConnectionOptions(configService),
        synchronize: true, // process.env.NODE_ENV !== 'production', TODO: change to false in production
        migrations: [CreateTokenBalanceInsertTrigger1684090897120],
      }),
      dataSourceFactory: async (options: PostgresConnectionOptions) => {
        const dataSource = await new DataSource(options).initialize();
        if (options.synchronize) {
          await dataSource.synchronize();
        }
        await dataSource.runMigrations({});
        return dataSource;
      },
    }),
  ],
})
export class DatabaseModule {}
