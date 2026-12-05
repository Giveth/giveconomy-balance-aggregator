import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import {
  Alert,
  DiscordAlertService,
} from 'src/modules/alert/discord-alert.service';

jest.mock('axios');
const mockedPost = axios.post as jest.MockedFunction<typeof axios.post>;

const TOKEN = 'secret-bot-token';
const CHANNEL_ID = '123456789012345678';
const MESSAGES_URL = `https://discord.com/api/v10/channels/${CHANNEL_ID}/messages`;

const makeService = (env: Record<string, string> = {}, throttleMs?: number) =>
  new DiscordAlertService(
    {
      get: (key: string) =>
        ({
          DISCORD_BOT_TOKEN: TOKEN,
          DISCORD_ALERT_CHANNEL_ID: CHANNEL_ID,
          ...env,
        }[key]),
    } as unknown as ConfigService,
    throttleMs,
  );

const ALERT: Alert = {
  severity: 'error',
  title: 'Subgraph page refused: optimism (10)',
  description: 'Subgraph returned 1 negative balance(s)',
  fields: [{ name: 'Wallet', value: '0xabc' }],
  dedupeKey: 'refusal:10:negative balance',
};

let warnLog: jest.SpyInstance;
beforeEach(() => {
  mockedPost.mockReset();
  mockedPost.mockResolvedValue({ status: 204 } as never);
  warnLog = jest
    .spyOn(Logger.prototype, 'warn')
    .mockImplementation(() => undefined);
});
afterEach(() => {
  warnLog.mockRestore();
  jest.restoreAllMocks();
});

describe('DiscordAlertService', () => {
  it('posts one embed to the channel as the bot, with a timeout', async () => {
    const service = makeService({
      DISCORD_ALERT_SOURCE_LABEL: 'balance-aggregator prod',
      DISCORD_ALERT_MENTION_ROLE_IDS: '111, 222',
      DISCORD_ALERT_MENTION_USER_IDS: '333, ,not-a-user, 444',
    });

    expect(service.send(ALERT)).toBe(true);
    await service.whenIdle();

    expect(mockedPost).toHaveBeenCalledTimes(1);
    const [url, payload, options] = mockedPost.mock.calls[0];
    expect(url).toBe(MESSAGES_URL);
    expect(options).toEqual({
      headers: { Authorization: `Bot ${TOKEN}` },
      timeout: 5000,
    });
    expect(payload).toEqual({
      content: '<@&111> <@&222> <@333> <@444>',
      allowed_mentions: {
        parse: [],
        roles: ['111', '222'],
        users: ['333', '444'],
      },
      embeds: [
        {
          title: ALERT.title,
          description: ALERT.description,
          color: 0xe74c3c,
          fields: [{ name: 'Wallet', value: '0xabc', inline: true }],
          footer: { text: 'balance-aggregator prod' },
          timestamp: expect.any(String),
        },
      ],
    });
  });

  it('mentions roles and users only for errors', async () => {
    const service = makeService({
      DISCORD_ALERT_MENTION_ROLE_IDS: '111',
      DISCORD_ALERT_MENTION_USER_IDS: '333',
    });

    service.send({ ...ALERT, severity: 'warning', dedupeKey: 'w' });
    await service.whenIdle();

    const payload = mockedPost.mock.calls[0][1] as Record<string, unknown>;
    expect(payload.content).toBeUndefined();
    expect(payload.allowed_mentions).toEqual({
      parse: [],
      roles: [],
      users: [],
    });
  });

  it('sends a dedupe key at most once per throttle window', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const service = makeService({}, 30 * 60 * 1000);

    expect(service.send(ALERT)).toBe(true);
    now.mockReturnValue(1_000_000 + 29 * 60 * 1000);
    expect(service.send(ALERT)).toBe(false);
    expect(service.send({ ...ALERT, dedupeKey: 'other' })).toBe(true);
    now.mockReturnValue(1_000_000 + 30 * 60 * 1000);
    expect(service.send(ALERT)).toBe(true);
    await service.whenIdle();

    expect(mockedPost).toHaveBeenCalledTimes(3);
  });

  it('swallows a delivery failure and logs it without the token', async () => {
    mockedPost.mockRejectedValue(
      Object.assign(new Error(`Request failed for Bot ${TOKEN}`), {
        response: { status: 401 },
        config: { headers: { Authorization: `Bot ${TOKEN}` } },
      }),
    );
    const service = makeService();

    expect(service.send(ALERT)).toBe(true);
    await expect(service.whenIdle()).resolves.toBeUndefined();

    expect(warnLog).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(warnLog.mock.calls);
    expect(logged).toContain('HTTP 401');
    expect(logged).not.toContain(TOKEN);
  });

  it('does not retry when rate limited', async () => {
    mockedPost.mockRejectedValue(
      Object.assign(new Error('Request failed with status code 429'), {
        response: { status: 429 },
      }),
    );
    const service = makeService();

    service.send(ALERT);
    await service.whenIdle();

    expect(mockedPost).toHaveBeenCalledTimes(1);
    expect(`${warnLog.mock.calls[0][0]}`).toContain('rate limited');
    expect(service.send(ALERT)).toBe(false); // throttled, not resent
  });

  it.each([
    ['the token', { DISCORD_BOT_TOKEN: '' }],
    ['the channel id', { DISCORD_ALERT_CHANNEL_ID: '' }],
    ['a valid channel id', { DISCORD_ALERT_CHANNEL_ID: '../users/@me' }],
  ])('does nothing without %s', async (_, env) => {
    const service = makeService(env);

    expect(service.enabled).toBe(false);
    expect(service.send(ALERT)).toBe(false);
    await service.whenIdle();

    expect(mockedPost).not.toHaveBeenCalled();
  });

  it('turns odd field values into text instead of failing', async () => {
    const service = makeService();

    service.send({
      ...ALERT,
      fields: [
        { name: 'Wallet', value: null as unknown as string },
        { name: 'Block', value: 42 as unknown as string },
      ],
    });
    await expect(service.whenIdle()).resolves.toBeUndefined();

    const payload = mockedPost.mock.calls[0][1] as {
      embeds: { fields: { value: string }[] }[];
    };
    expect(payload.embeds[0].fields.map(f => f.value)).toEqual(['-', '42']);
    expect(warnLog).not.toHaveBeenCalled();
  });

  it('lets an alert through again once its throttle is reset', () => {
    const service = makeService();

    expect(service.send(ALERT)).toBe(true);
    expect(service.send(ALERT)).toBe(false);
    service.resetThrottle(ALERT.dedupeKey);
    expect(service.send(ALERT)).toBe(true);
  });

  it('keeps URL credentials out of the embed', async () => {
    const service = makeService();

    service.send({
      ...ALERT,
      description:
        'failed for https://gateway.thegraph.com/api/abc123/subgraphs/id/x?key=k',
    });
    await service.whenIdle();

    const payload = JSON.stringify(mockedPost.mock.calls[0][1]);
    expect(payload).not.toContain('abc123');
    expect(payload).not.toContain('key=k');
    expect(payload).toContain('/api/<redacted>/subgraphs/id/x');
  });
});
