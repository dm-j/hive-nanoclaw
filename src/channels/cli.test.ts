/**
 * CLI admin transport: a routed line's `to.instance` reaches the router as
 * InboundEvent.instance.
 *
 * What breaks without it: init-first-agent's welcome for a named adapter
 * instance (a second Telegram bot registered as `telegram-mega`) arrives
 * instance-less, the router resolves the DEFAULT instance's row, and the
 * welcome leaves through the wrong bot (or auto-creates an unwired row).
 * Kill condition: delete `instance: to.instance` from the routed InboundEvent
 * in handleLine (or the instance parse in parseAddress) and the first case
 * goes red; drop the `log.warn` on a rejected `to.instance` and the last case
 * goes red.
 *
 * Chat delivery forwards the runner's failureNotice flag so the setup ping
 * can tell a failed run from a real reply. Kill condition: drop the flag from
 * deliver() and the failure-notice case goes red.
 */
import fs from 'fs';
import net from 'net';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { log } from '../log.js';
import type { ResponseOutcome } from '../response-registry.js';
import type { InboundEvent } from './adapter.js';

// vi.mock factories are hoisted above imports, so the socket dir is a hoisted
// literal: the adapter must never bind a running install's data/cli.sock.
const { TEST_DIR } = vi.hoisted(() => ({ TEST_DIR: `/tmp/nanoclaw-cli-channel-test-${process.pid}` }));
vi.mock('../config.js', async () => {
  const actual = await vi.importActual<typeof import('../config.js')>('../config.js');
  return { ...actual, DATA_DIR: TEST_DIR };
});

import { closeDb, initTestDb, runMigrations } from '../db/index.js';
import { createPendingApproval } from '../db/sessions.js';
import { FAILURE_NOTICE_FIELD, approvalCode, renderCard } from './cli.js';
import { getChannelAdapterExact, initChannelAdapters, teardownChannelAdapters } from './channel-registry.js';

let nextEvent: ((event: InboundEvent) => void) | null = null;
let nextChat: (() => void) | null = null;
const actions: Array<{ questionId: string; value: string; userId: string }> = [];
let actionOutcome: ResponseOutcome = 'accepted';
const chatLines: string[] = [];

beforeAll(async () => {
  fs.mkdirSync(TEST_DIR, { recursive: true });
  await initChannelAdapters(() => ({
    onInbound(_p, _t, m) {
      chatLines.push((m.content as { text: string }).text);
      nextChat?.();
    },
    onInboundEvent(event) {
      nextEvent?.(event);
    },
    onMetadata() {},
    onAction(questionId, value, userId) {
      actions.push({ questionId, value, userId });
      return Promise.resolve(actionOutcome);
    },
  }));
});

afterAll(async () => {
  await teardownChannelAdapters();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

/** Write one routed (`to`-bearing) line over the socket; resolve with the event the adapter handed the host. */
function routed(to: Record<string, unknown>): Promise<InboundEvent> {
  return new Promise((resolve, reject) => {
    nextEvent = resolve;
    const socket = net.connect(path.join(TEST_DIR, 'cli.sock'), () => {
      socket.end(JSON.stringify({ text: 'hello', to }) + '\n');
    });
    socket.once('error', reject);
  });
}

describe('cli channel: routed message carries to.instance', () => {
  const to = { channelType: 'telegram', platformId: 'telegram:42', threadId: null };

  it('stamps a named instance onto the InboundEvent', async () => {
    const event = await routed({ ...to, instance: 'telegram-mega' });
    expect(event).toMatchObject({ channelType: 'telegram', platformId: 'telegram:42', instance: 'telegram-mega' });
  });

  it('leaves instance undefined when the address has none (default instance)', async () => {
    const event = await routed(to);
    expect(event.instance).toBeUndefined();
  });

  it('drops an instance that is not URL-safe and warns so the downgrade is visible', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    try {
      const event = await routed({ ...to, instance: 'bad/key' });
      expect(event.instance).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('non-URL-safe to.instance'), { instance: 'bad/key' });
    } finally {
      warn.mockRestore();
    }
  });
});

/** Connect a chat client, deliver one outbound content object, resolve with the line the client reads. */
async function deliverToChat(content: Record<string, unknown>): Promise<Record<string, unknown>> {
  const socket = net.connect(path.join(TEST_DIR, 'cli.sock'));
  const line = new Promise<Record<string, unknown>>((resolve, reject) => {
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const idx = buffer.indexOf('\n');
      if (idx < 0) return;
      const raw = buffer.slice(0, idx);
      Promise.resolve()
        .then(() => JSON.parse(raw))
        .then(resolve, reject);
    });
    socket.once('error', reject);
    socket.once('close', () => reject(new Error('socket closed before a line arrived')));
  });
  const inbound = new Promise<void>((resolve) => {
    nextChat = resolve;
    socket.write(JSON.stringify({ text: 'ping' }) + '\n');
  });
  // A socket failure before the inbound callback rejects here instead of hanging.
  await Promise.race([inbound, line.then(() => undefined)]);
  await getChannelAdapterExact('cli')!.deliver('local', null, { kind: 'chat', content });
  const received = await line;
  socket.end();
  return received;
}

describe('cli channel: chat delivery', () => {
  it('forwards the failureNotice flag on a runner failure notice', async () => {
    const line = await deliverToChat({
      text: "Sorry, something went wrong and I couldn't answer. Whoever runs this NanoClaw can look into it using the logs: https://docs.nanoclaw.dev/operate/troubleshooting#start-here",
      failureNotice: true,
    });
    expect(line).toEqual({
      text: "Sorry, something went wrong and I couldn't answer. Whoever runs this NanoClaw can look into it using the logs: https://docs.nanoclaw.dev/operate/troubleshooting#start-here",
      failureNotice: true,
    });
  });

  it('sends a normal reply without the flag', async () => {
    expect(await deliverToChat({ text: 'pong' })).toEqual({ text: 'pong' });
  });
});

// The runner can't share host modules, so its notice constants have copies here,
// in the chat client and in setup; one test keeps them in sync.
describe('runner notice constants', () => {
  it('match their host copies', () => {
    const read = (file: string) => fs.readFileSync(path.join(process.cwd(), file), 'utf-8');
    const runner = read('container/agent-runner/src/formatter.ts');
    expect(runner.match(/const FAILURE_NOTICE_FIELD = '([^']+)'/)?.[1]).toBe(FAILURE_NOTICE_FIELD);
    expect(read('scripts/chat.ts').match(/const FAILURE_NOTICE_FIELD = '([^']+)'/)?.[1]).toBe(FAILURE_NOTICE_FIELD);
    const notice = /const GENERIC_FAILURE_NOTICE =\s*"([^"]+)";/;
    expect(runner.match(notice)?.[1]).toBeTruthy();
    expect(read('setup/lib/agent-ping.ts').match(notice)?.[1]).toBe(runner.match(notice)?.[1]);
  });
});

describe('cli channel: approval cards', () => {
  const card = { type: 'ask_question', questionId: 'appr-1765000000000-k3x9qz', title: 'Approve: agent_create', question: 'Agent X wants to run it.\nWith exactly these details:\n{"name":"Oak"}' };

  it('renders a card as text with the short code, and nothing else as a card', () => {
    const t = renderCard(card)!;
    expect(t).toContain('Approval needed: Approve: agent_create');
    expect(t).toContain('{"name":"Oak"}');
    expect(t).toContain('approve k3x9qz');
    expect(approvalCode(card.questionId)).toBe('k3x9qz');
    expect(renderCard({ text: 'hello' })).toBeNull();
    expect(renderCard('plain')).toBeNull();
  });

  it('delivers a card to the connected terminal as text', async () => {
    const adapter = getChannelAdapterExact('cli')!;
    const got = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(path.join(TEST_DIR, 'cli.sock'), () => socket.write(JSON.stringify({ text: 'hi' }) + '\n'));
      socket.once('error', reject);
      let buf = '';
      socket.on('data', (c) => {
        buf += c.toString();
        if (buf.includes('\n')) {
          resolve(JSON.parse(buf.split('\n')[0]).text);
          socket.destroy();
        }
      });
      setTimeout(() => void adapter.deliver('local', null, { kind: 'chat-sdk', content: card } as never), 150);
    });
    expect(got).toContain('approve k3x9qz');
  });

  async function typed(line: string, wait = 250): Promise<string[]> {
    return new Promise((resolve, reject) => {
      const out: string[] = [];
      const socket = net.connect(path.join(TEST_DIR, 'cli.sock'), () => socket.write(JSON.stringify({ text: line }) + '\n'));
      socket.once('error', reject);
      let buf = '';
      socket.on('data', (c) => {
        buf += c.toString();
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          out.push(JSON.parse(buf.slice(0, i)).text);
          buf = buf.slice(i + 1);
        }
      });
      setTimeout(() => {
        socket.destroy();
        resolve(out);
      }, wait);
    });
  }

  it('takes "approve <code>" for a waiting card as the owner\'s answer and never gives it to the agent', async () => {
    await runMigrations(await initTestDb());
    await createPendingApproval({
      approval_id: card.questionId, request_id: card.questionId, action: 'shim_exec', payload: '{}', created_at: new Date().toISOString(),
      title: card.title, question: card.question, options_json: '[]', channel_type: 'cli', platform_id: 'local', approver_user_id: 'cli:local',
    });
    actions.length = 0; chatLines.length = 0; actionOutcome = 'accepted';
    const replies = await typed('approve K3X9QZ');
    expect(actions).toEqual([{ questionId: card.questionId, value: 'approve', userId: 'cli:local' }]);
    expect(chatLines).toEqual([]);
    expect(replies.join('\n')).toContain('Approved');
    const replies2 = await typed('reject k3x9qz');
    expect(actions[1]).toMatchObject({ value: 'reject' });
    expect(replies2.join('\n')).toContain('Refused');
    await closeDb();
  });

  it('shows a waiting card when a terminal connects', async () => {
    await runMigrations(await initTestDb());
    await createPendingApproval({
      approval_id: 'appr-1765000000001-w4it1n', request_id: 'x', action: 'shim_exec', payload: '{}', created_at: new Date().toISOString(),
      title: 'Approve: thing', question: 'Please.', options_json: '[]', channel_type: 'cli', platform_id: 'local', approver_user_id: 'cli:local',
    });
    const replies = await typed('hello', 400);
    expect(replies.join('\n')).toContain('approve w4it1n');
    await closeDb();
  });

  it('a code that matches no waiting card is ordinary chat for the agent', async () => {
    await runMigrations(await initTestDb());
    actions.length = 0; chatLines.length = 0;
    await typed('approve zzzzzz');
    expect(actions).toEqual([]);
    expect(chatLines).toEqual(['approve zzzzzz']);
    await closeDb();
  });

  it('a refused answer says so and leaves the card', async () => {
    await runMigrations(await initTestDb());
    await createPendingApproval({
      approval_id: 'appr-1765000000002-n0pe00', request_id: 'y', action: 'shim_exec', payload: '{}', created_at: new Date().toISOString(),
      title: 'Approve: t', question: 'q', options_json: '[]', channel_type: 'cli', platform_id: 'local', approver_user_id: 'someone-else',
    });
    actionOutcome = 'refused';
    const replies = await typed('approve n0pe00');
    expect(replies.join('\n')).toContain('not addressed to you');
    actionOutcome = 'accepted';
    await closeDb();
  });
});
