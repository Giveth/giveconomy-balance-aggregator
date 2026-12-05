import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { redactUrl } from 'src/modules/subgraph/subgraph-credentials';

export type AlertSeverity = 'error' | 'warning' | 'info';

export type Alert = {
  severity: AlertSeverity;
  title: string;
  description: string;
  fields?: { name: string; value: string; inline?: boolean }[];
  /**
   * Alerts with the same key are sent at most once per throttle window, so a
   * problem that persists re-alerts at most that often.
   */
  dedupeKey: string;
};

const COLORS: Record<AlertSeverity, number> = {
  error: 0xe74c3c,
  warning: 0xf1c40f,
  info: 0x2ecc71,
};

export const DEFAULT_ALERT_THROTTLE_MS = 30 * 60 * 1000;
const DELIVERY_TIMEOUT_MS = 5000;
const DISCORD_API = 'https://discord.com/api/v10';

/**
 * Posts alerts to a Discord channel as v6-core's Discord bot, reusing its
 * settings: DISCORD_BOT_TOKEN and DISCORD_ALERT_CHANNEL_ID. Off unless both
 * are set. It only calls the REST API (one message per alert) and never opens
 * a gateway connection, which could interfere with v6-core's own login.
 * Delivery runs in the background and never throws into the caller; a
 * failure, rate limiting included, is logged as a warning and not retried.
 * The bot token is a credential: it is never logged or put in an alert.
 */
@Injectable()
export class DiscordAlertService {
  private readonly logger = new Logger(DiscordAlertService.name);
  private readonly botToken: string | undefined;
  private readonly channelId: string | undefined;
  private readonly mentionRoleIds: string[];
  private readonly mentionUserIds: string[];
  private readonly sourceLabel: string;
  private readonly lastSentAt = new Map<string, number>();
  private readonly inFlight = new Set<Promise<void>>();

  constructor(
    configService: ConfigService,
    readonly throttleMs = DEFAULT_ALERT_THROTTLE_MS,
  ) {
    const botToken = (
      configService.get<string>('DISCORD_BOT_TOKEN') || ''
    ).trim();
    const channelId = (
      configService.get<string>('DISCORD_ALERT_CHANNEL_ID') || ''
    ).trim();
    if (channelId && !/^\d+$/.test(channelId)) {
      this.logger.warn(
        'DISCORD_ALERT_CHANNEL_ID is not a channel id; Discord alerts are off',
      );
    }
    const valid = botToken !== '' && /^\d+$/.test(channelId);
    this.botToken = valid ? botToken : undefined;
    this.channelId = valid ? channelId : undefined;
    this.mentionRoleIds = this.readIds(
      configService,
      'DISCORD_ALERT_MENTION_ROLE_IDS',
    );
    this.mentionUserIds = this.readIds(
      configService,
      'DISCORD_ALERT_MENTION_USER_IDS',
    );
    this.sourceLabel =
      (configService.get<string>('DISCORD_ALERT_SOURCE_LABEL') || '').trim() ||
      'balance-aggregator';
  }

  /** A comma-separated list of Discord ids; non-numeric entries are dropped. */
  private readIds(configService: ConfigService, key: string): string[] {
    const entries = (configService.get<string>(key) || '')
      .split(',')
      .map(entry => entry.trim())
      .filter(Boolean);
    const invalid = entries.filter(entry => !/^\d+$/.test(entry));
    if (invalid.length > 0) {
      this.logger.warn(
        `Ignoring ${key} entries that aren't Discord ids: ${invalid.join(
          ', ',
        )}`,
      );
    }
    return entries.filter(entry => /^\d+$/.test(entry));
  }

  get enabled(): boolean {
    return this.botToken !== undefined;
  }

  /**
   * Queue an alert for delivery unless alerts are off or the same dedupe key
   * was sent within the throttle window.
   * @returns whether the alert was queued
   */
  send(alert: Alert): boolean {
    if (!this.enabled) {
      return false;
    }
    const now = Date.now();
    const last = this.lastSentAt.get(alert.dedupeKey);
    if (last !== undefined && now - last < this.throttleMs) {
      return false;
    }
    this.lastSentAt.set(alert.dedupeKey, now);
    const delivery = this.deliver(alert).catch(error => {
      // deliver() catches its own failures; this is the last line of defence,
      // as an unhandled rejection would kill the process.
      this.logger.warn(
        `Discord alert not delivered: ${
          error instanceof Error ? error.name : 'unknown error'
        }`,
      );
    });
    this.inFlight.add(delivery);
    delivery.then(() => this.inFlight.delete(delivery));
    return true;
  }

  /** Let the next alert with this dedupe key through at once. */
  resetThrottle(dedupeKey: string) {
    this.lastSentAt.delete(dedupeKey);
  }

  /** Resolves once every queued alert has been delivered or has failed. */
  async whenIdle(): Promise<void> {
    await Promise.all([...this.inFlight]);
  }

  private async deliver(alert: Alert): Promise<void> {
    try {
      // Built in here, from values coerced to strings: an odd value (a null
      // wallet from the subgraph, say) must not turn into a rejection.
      const isError = alert.severity === 'error';
      const roles = isError ? this.mentionRoleIds : [];
      const users = isError ? this.mentionUserIds : [];
      const mention = [
        ...roles.map(role => `<@&${role}>`),
        ...users.map(user => `<@${user}>`),
      ].join(' ');
      const payload = {
        ...(mention ? { content: mention } : {}),
        allowed_mentions: { parse: [], roles, users },
        embeds: [
          {
            title: truncate(scrubUrls(alert.title), 256),
            description: truncate(scrubUrls(alert.description), 4096),
            color: COLORS[alert.severity],
            fields: (alert.fields ?? []).slice(0, 25).map(field => ({
              name: truncate(scrubUrls(field.name), 256),
              value: truncate(scrubUrls(field.value), 1024) || '-',
              inline: field.inline ?? true,
            })),
            footer: { text: truncate(this.sourceLabel, 2048) },
            timestamp: new Date().toISOString(),
          },
        ],
      };
      await axios.post(
        `${DISCORD_API}/channels/${this.channelId}/messages`,
        payload,
        {
          headers: { Authorization: `Bot ${this.botToken}` },
          timeout: DELIVERY_TIMEOUT_MS,
        },
      );
    } catch (error) {
      // Only the status and message: the error's request config holds the
      // bot token in its headers.
      const status = (error as { response?: { status?: number } })?.response
        ?.status;
      const message = (error instanceof Error ? error.message : String(error))
        .split(this.botToken)
        .join('<redacted>');
      this.logger.warn(
        `Discord alert "${scrubUrls(alert.title)}" not delivered${
          status ? ` (HTTP ${status})` : ''
        }${
          status === 429
            ? '; rate limited, not retried (it re-alerts after the throttle window)'
            : ''
        }: ${scrubUrls(message)}`,
      );
    }
  }
}

const truncate = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

/**
 * The value as a string, with query strings dropped and gateway keys
 * redacted from any URL in it.
 */
const scrubUrls = (value: unknown): string =>
  String(value ?? '').replace(/https?:\/\/[^\s)>"']+/gi, url =>
    redactUrl(url.split('?')[0]),
  );
