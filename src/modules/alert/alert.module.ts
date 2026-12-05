import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { DiscordAlertService } from './discord-alert.service';

@Module({
  providers: [
    {
      provide: DiscordAlertService,
      inject: [ConfigService],
      useFactory: (configService: ConfigService) =>
        new DiscordAlertService(configService),
    },
  ],
  exports: [DiscordAlertService],
})
export class AlertModule {}
