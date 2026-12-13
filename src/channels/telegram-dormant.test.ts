/**
 * Hive review gate (docs/channels.md): the Telegram adapter must be DORMANT without its token: no adapter is built, so nothing starts, polls
 * or calls out. With a token key present it builds. (The key holds a placeholder in Hive; the real token is injected by OneCLI.)
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => ({}) as Record<string, string>);
vi.mock('../env.js', () => ({
  readEnvFile: (keys: string[]) => Object.fromEntries(keys.filter((k) => env[k]).map((k) => [k, env[k]])),
}));
const fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ result: { username: 'x_bot' } }) });
vi.stubGlobal('fetch', fetchSpy);

import { createTelegramBridge, telegramInstanceBridgeFactory } from './telegram.js';

afterEach(() => {
  for (const k of Object.keys(env)) delete env[k];
  fetchSpy.mockClear();
});

describe('telegram adapter without its token', () => {
  it('builds nothing and makes no network call', () => {
    expect(createTelegramBridge()).toBeNull();
    expect(telegramInstanceBridgeFactory('other')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it('an empty value is the same as absent', () => {
    env.TELEGRAM_BOT_TOKEN = '';
    expect(createTelegramBridge()).toBeNull();
  });
  it('builds when the token key holds a value (a placeholder is enough)', () => {
    env.TELEGRAM_BOT_TOKEN = '1000000000:placeholder-placeholder-placeholder-0000';
    expect(createTelegramBridge()).not.toBeNull();
  });
});
