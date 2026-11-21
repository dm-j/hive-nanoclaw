import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../session-manager.js', () => ({ writeSessionMessage: vi.fn().mockResolvedValue(undefined) }));
const projectedRow = vi.hoisted(() => ({ value: { enabled: true, settings: { briefDeadlineMs: 2000 } } as unknown }));
vi.mock('../projected/settings.js', () => ({ getProjected: vi.fn(async () => projectedRow.value) }));

import { writeSessionMessage } from '../../session-manager.js';
import { callSeeker, handleBriefRequest } from './call.js';

let server: http.Server | undefined;
let dir = '';
async function seeker(handler: (body: any, res: http.ServerResponse) => void): Promise<string> {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seek-'));
  const sock = path.join(dir, 's.sock');
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () =>
      handler({ url: req.url, method: req.method, body: JSON.parse(Buffer.concat(chunks).toString()) }, res),
    );
  });
  await new Promise<void>((r) => server!.listen(sock, r));
  return sock;
}
afterEach(() => {
  server?.close();
  server = undefined;
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.HIVE_SEEKER_SOCKET;
  vi.clearAllMocks();
});
const json = (res: http.ServerResponse, code: number, o: unknown) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(o));
};

describe('callSeeker', () => {
  it('posts turns/briefings/hint and returns the markdown', async () => {
    let got: any;
    const sock = await seeker((r, res) => {
      got = r;
      json(res, 200, { ok: true, markdown: 'Chen: scan on 3 Dec. [[Chen#^a1]]' });
    });
    const o = await callSeeker(sock, { turns: 'hello', briefings: 'old', hint: 'h' });
    expect(o.ok).toBe(true);
    expect(o.markdown).toContain('scan on 3 Dec');
    expect(got.url).toBe('/v1/brief');
    expect(got.body).toEqual({ turns: 'hello', briefings: 'old', hint: 'h' });
  });
  it('maps failures to codes and never throws', async () => {
    const sock = await seeker((_r, res) => json(res, 422, { ok: false, error: 'no accepted briefing' }));
    expect((await callSeeker(sock, { turns: 'x' })).error?.code).toBe('no-briefing');
    server!.close();
    expect((await callSeeker(sock, { turns: 'x' })).error?.code).toBe('unavailable');
    expect((await callSeeker(undefined, { turns: 'x' })).error?.code).toBe('not-configured');
    expect((await callSeeker('/x', { turns: '' })).error?.code).toBe('invalid-args');
    expect((await callSeeker('/x', { turns: 'a'.repeat(130_000) })).error?.code).toBe('too-large');
  });
  it('429 is "busy"; a slow Seeker times out at the deadline', async () => {
    let mode = 429;
    const sock = await seeker((_r, res) => {
      if (mode === 429) json(res, 429, { error: 'too many' });
    });
    expect((await callSeeker(sock, { turns: 'x' })).error?.code).toBe('busy');
    mode = 0;
    const t0 = Date.now();
    expect((await callSeeker(sock, { turns: 'x' }, 150)).error?.code).toBe('timeout');
    expect(Date.now() - t0).toBeLessThan(1500);
  });
});

describe('handleBriefRequest', () => {
  const session = { id: 's1', agent_group_id: 'g1' } as any;
  it('answers into the session mailbox, keyed by request id, without triggering a wake', async () => {
    process.env.HIVE_SEEKER_SOCKET = await seeker((_r, res) => json(res, 200, { ok: true, markdown: 'B' }));
    await handleBriefRequest({ requestId: 'brief-1', turns: 'hi' }, session);
    const call = vi.mocked(writeSessionMessage).mock.calls[0];
    expect(call[0]).toBe('g1');
    expect(call[1]).toBe('s1');
    const msg = call[2] as any;
    expect(msg.trigger).toBe(false);
    expect(JSON.parse(msg.content)).toMatchObject({
      type: 'brief_response',
      requestId: 'brief-1',
      ok: true,
      markdown: 'B',
    });
    expect(msg.content).toContain('"requestId":"brief-1"'); // what the container's response lookup matches
  });
  it('refuses a group that is not projected, and says so', async () => {
    projectedRow.value = { enabled: false, settings: { briefDeadlineMs: 2000 } };
    process.env.HIVE_SEEKER_SOCKET = await seeker((_r, res) => json(res, 200, { ok: true, markdown: 'B' }));
    await handleBriefRequest({ requestId: 'brief-3', turns: 'hi' }, session);
    expect(JSON.parse((vi.mocked(writeSessionMessage).mock.calls[0][2] as any).content).error.code).toBe('forbidden');
    projectedRow.value = { enabled: true, settings: { briefDeadlineMs: 2000 } };
  });
  it('drops a request with no usable id, and answers an unconfigured host with an error rather than silence', async () => {
    await handleBriefRequest({ requestId: '../x', turns: 'hi' }, session);
    expect(writeSessionMessage).not.toHaveBeenCalled();
    await handleBriefRequest({ requestId: 'brief-2', turns: 'hi' }, session);
    expect(JSON.parse((vi.mocked(writeSessionMessage).mock.calls[0][2] as any).content).error.code).toBe(
      'not-configured',
    );
  });
});
