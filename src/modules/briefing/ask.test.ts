import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../session-manager.js', () => ({ writeSessionMessage: vi.fn().mockResolvedValue(undefined) }));
const projectedRow = vi.hoisted(() => ({ value: { enabled: true, settings: {} } as unknown }));
vi.mock('../projected/settings.js', () => ({ getProjected: vi.fn(async () => projectedRow.value) }));

import { writeSessionMessage } from '../../session-manager.js';
import { allowAsk, callSeekerAsk, handleVaultAsk, RATE } from './ask.js';

let server: http.Server | undefined;
let dir = '';
async function seeker(code: number, answer: unknown, seen: unknown[] = []): Promise<string> {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seeka-'));
  // Windows has no socket files: a named pipe stands in there.
  const sock = process.platform === 'win32' ? `\\\\.\\pipe\\${path.basename(dir)}` : path.join(dir, 's.sock');
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push(JSON.parse(body));
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((r) => server!.listen(sock, r));
  return sock;
}
afterEach(() => {
  server?.close();
  server = undefined;
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.HIVE_SEEKER_SOCKET;
  projectedRow.value = { enabled: true, settings: {} };
  vi.clearAllMocks();
});
const sent = () => JSON.parse((vi.mocked(writeSessionMessage).mock.calls[0]![2] as { content: string }).content);

describe('vault_ask on the host', () => {
  it('passes the question and a free-text asker through; no asker is left for the Seeker to fill in', async () => {
    const seen: unknown[] = [];
    const sock = await seeker(200, { ok: true, found: true, markdown: 'A. [[X]]' }, seen);
    expect(await callSeekerAsk(sock, { question: 'When is my birthday?', askAs: "Sam's neighbour" })).toMatchObject({
      ok: true,
      found: true,
      markdown: 'A. [[X]]',
    });
    await callSeekerAsk(sock, { question: 'q' });
    expect(seen).toEqual([
      { question: 'When is my birthday?', ask_as: "Sam's neighbour", detail: 'bullets' },
      { question: 'q', detail: 'bullets' },
    ]);
  });
  it('refuses bad input without calling, and maps failures to codes', async () => {
    const sock = await seeker(429, { error: 'too many requests in progress' });
    expect((await callSeekerAsk(sock, { question: ' ' })).error?.code).toBe('invalid-args');
    expect((await callSeekerAsk(sock, { question: 'q', askAs: 'a\nb' })).error?.code).toBe('invalid-args');
    expect((await callSeekerAsk(sock, { question: 'q', detail: 'huge' })).error?.code).toBe('invalid-args');
    expect((await callSeekerAsk(sock, { question: 'q' })).error?.code).toBe('busy');
    expect((await callSeekerAsk(undefined, { question: 'q' })).error?.code).toBe('not-configured');
  });
  it('answers only projected groups', async () => {
    projectedRow.value = undefined;
    await handleVaultAsk({ requestId: 'r1', question: 'q' }, { id: 's-off', agent_group_id: 'g' } as never);
    expect(sent()).toMatchObject({
      type: 'vault_ask_response',
      requestId: 'r1',
      ok: false,
      error: { code: 'forbidden' },
    });
  });
  it('limits the rate per session', () => {
    for (let i = 0; i < RATE.perMinute; i++) expect(allowAsk('s-rate', 1000)).toBe(true);
    expect(allowAsk('s-rate', 1000)).toBe(false);
    expect(allowAsk('s-rate', 62_000)).toBe(true);
  });
});
