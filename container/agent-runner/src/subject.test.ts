/**
 * The message `subject`: a 2-5 word label the agent adds in a projected session. The recipient never sees it; it rides in the outbound content and
 * the vault transcript prints it as a search cue. Cleaned here; the transcript writer cleans it again.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildSystemPromptAddendum } from './destinations.js';
import { chatContent, cleanSubject, SUBJECT_MAX } from './subject.js';
import { getUndeliveredMessages } from './db/messages-out.js';
import { closeSessionDb, getInboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import { sendMessage } from './mcp-tools/core.js';
import { autoAppendTaskLog, dispatchResultText } from './poll-loop.js';
import type { RoutingContext } from './formatter.js';

const chatRouting: RoutingContext = { platformId: 'telegram:99', channelType: 'telegram', threadId: null, inReplyTo: 'in-1', taskRun: false };
const contents = () => getUndeliveredMessages().map((m) => JSON.parse(m.content));

beforeEach(() => {
  initTestSessionDb();
  getInboundDb()
    .prepare(`INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id) VALUES ('dmj', 'DMJ', 'channel', 'telegram', 'telegram:99', NULL)`)
    .run();
});
afterEach(() => {
  closeSessionDb();
  delete process.env.NANOCLAW_PROJECTED_CONFIG;
});

describe('cleanSubject', () => {
  it('keeps a plain label', () => expect(cleanSubject('USB drive replacement')).toBe('USB drive replacement'));
  it('is one line, without asterisks, quotes or angle brackets', () => {
    expect(cleanSubject('  a\n**b**\t"c" <d>  ')).toBe('a b c d');
  });
  it('is capped', () => expect(cleanSubject('x'.repeat(500))!.length).toBe(SUBJECT_MAX));
  it('is absent when nothing usable remains or the value is not text', () => {
    expect(cleanSubject('  **  ')).toBeUndefined();
    expect(cleanSubject(42)).toBeUndefined();
    expect(cleanSubject(undefined)).toBeUndefined();
  });
  it('chatContent adds the subject only when there is one', () => {
    expect(JSON.parse(chatContent('hi', 'Topic'))).toEqual({ text: 'hi', subject: 'Topic' });
    expect(JSON.parse(chatContent('hi', '  '))).toEqual({ text: 'hi' });
  });
});

describe('a subject on the way out', () => {
  it('a final-text block with subject="…" carries it in the content, and the body stays clean', async () => {
    await dispatchResultText('<message to="dmj" subject="USB drive replacement">That is frustrating.</message>', chatRouting);
    expect(contents()).toEqual([{ text: 'That is frustrating.', subject: 'USB drive replacement' }]);
  });
  it('a block without a subject is unchanged', async () => {
    await dispatchResultText('<message to="dmj">hello</message>', chatRouting);
    expect(contents()).toEqual([{ text: 'hello' }]);
  });
  it('a hostile subject cannot add markup or a second line', async () => {
    await dispatchResultText('<message to="dmj" subject="a **b**\u0009c">hello</message>', chatRouting);
    expect(contents()[0].subject).toBe('a b c');
  });
  it('send_message takes an optional subject', async () => {
    await sendMessage.handler({ to: 'dmj', text: 'hello', subject: 'Greeting' });
    await sendMessage.handler({ to: 'dmj', text: 'again' });
    expect(contents()).toEqual([{ text: 'hello', subject: 'Greeting' }, { text: 'again' }]);
  });
  it('the task run log shows the inner text, not the attribute', async () => {
    await autoAppendTaskLog('<message to="dmj" subject="Topic">done</message>');
    const logRow = getUndeliveredMessages().find((m) => m.kind === 'task_log');
    expect(JSON.parse(logRow!.content).text).toBe('[undelivered → dmj] done');
  });
});

describe('the prompt asks for a subject only in a projected session', () => {
  const writeProjected = () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'proj-')), 'projected.json');
    fs.writeFileSync(f, JSON.stringify({ version: 1, timezone: 'UTC', assistantName: 'Lumen', settings: { n: 6, cueTurns: 2, keep: 3, ttlMs: 1000, briefDeadlineMs: 1000, retention: 'count' } }));
    process.env.NANOCLAW_PROJECTED_CONFIG = f;
  };
  it('not projected: no mention', () => {
    process.env.NANOCLAW_PROJECTED_CONFIG = path.join(os.tmpdir(), 'no-such-projected.json');
    expect(buildSystemPromptAddendum('Lumen')).not.toContain('subject=');
  });
  it('projected: asks for it and says the recipient never sees it', () => {
    writeProjected();
    const p = buildSystemPromptAddendum('Lumen');
    expect(p).toContain('subject="2–5 word topic"');
    expect(p).toContain('never sees');
    expect(p).toContain('on its own');
  });
});
