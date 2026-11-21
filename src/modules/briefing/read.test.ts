import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../session-manager.js', () => ({ writeSessionMessage: vi.fn().mockResolvedValue(undefined) }));
const projectedRow = vi.hoisted(() => ({ value: { enabled: true, settings: {} } as unknown }));
vi.mock('../projected/settings.js', () => ({ getProjected: vi.fn(async () => projectedRow.value) }));

import { writeSessionMessage } from '../../session-manager.js';
import { allow, callSeekerRead, handleWikiRead, RATE } from './read.js';

let server: http.Server | undefined;
let dir = '';
async function seeker(handler: (url: string, res: http.ServerResponse) => void): Promise<string> {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seekr-'));
  const sock = path.join(dir, 's.sock');
  server = http.createServer((req, res) => handler(req.url ?? '', res));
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
const json = (res: http.ServerResponse, code: number, o: unknown) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(o));
};
const session = (id = 's1') => ({ id, agent_group_id: 'g1' }) as never;

describe('callSeekerRead', () => {
  it('asks for the link (encoded) and returns the structured read', async () => {
    let got = '';
    const sock = await seeker((url, res) => {
      got = url;
      json(res, 200, {
        ok: true,
        path: 'Chen.md',
        kind: 'block',
        blockKind: 'paragraph',
        status: 'active',
        notes: ['n'],
        truncated: false,
        text: 'Scan on 3 Dec',
        startLine: 4,
        endLine: 4,
        extra: 'dropped',
      });
    });
    const o = await callSeekerRead(sock, '[[Chen#^a1]]');
    expect(got).toBe('/v1/read?link=%5B%5BChen%23%5Ea1%5D%5D');
    expect(o).toMatchObject({
      ok: true,
      path: 'Chen.md',
      kind: 'block',
      text: 'Scan on 3 Dec',
      startLine: 4,
      endLine: 4,
    });
    expect(o).not.toHaveProperty('extra');
  });
  it('maps failures to codes and never throws', async () => {
    const sock = await seeker((_u, res) => json(res, 404, { ok: false, error: 'block ^zz not found' }));
    const nf = await callSeekerRead(sock, 'Chen#^zz');
    expect(nf.error?.code).toBe('not-found');
    server!.close();
    expect((await callSeekerRead(sock, 'x')).error?.code).toBe('unavailable');
    expect((await callSeekerRead(undefined, 'x')).error?.code).toBe('not-configured');
    expect((await callSeekerRead('/x', '')).error?.code).toBe('invalid-args');
    expect((await callSeekerRead('/x', 'a'.repeat(501))).error?.code).toBe('invalid-args');
    expect((await callSeekerRead('/x', { $ne: 1 })).error?.code).toBe('invalid-args');
  });
});

describe('rate limit', () => {
  it('allows a burst up to the limit, then refuses, then recovers after a minute', () => {
    const t = 1_000_000;
    for (let i = 0; i < RATE.perMinute; i++) expect(allow('rl', t + i)).toBe(true);
    expect(allow('rl', t + 100)).toBe(false);
    expect(allow('other', t + 100)).toBe(true);
    expect(allow('rl', t + 61_000)).toBe(true);
  });
});

describe('handleWikiRead', () => {
  it('answers a projected session with a wiki_read_response carrying the request id', async () => {
    process.env.HIVE_SEEKER_SOCKET = await seeker((_u, res) =>
      json(res, 200, {
        ok: true,
        path: 'A.md',
        kind: 'note',
        status: 'active',
        notes: [],
        truncated: false,
        text: 'T',
        startLine: 1,
        endLine: 1,
      }),
    );
    await handleWikiRead({ requestId: 'wiki-1', path: 'A' }, session('hw1'));
    const m = (writeSessionMessage as any).mock.calls[0][2];
    expect(m.id).toBe('wiki-resp-wiki-1');
    const c = JSON.parse(m.content);
    expect(c).toMatchObject({ type: 'wiki_read_response', requestId: 'wiki-1', ok: true, text: 'T' });
    expect(m.trigger).toBe(false);
  });
  it('refuses a group that is not projected, without calling the Seeker', async () => {
    projectedRow.value = { enabled: false, settings: {} };
    let called = false;
    process.env.HIVE_SEEKER_SOCKET = await seeker((_u, res) => {
      called = true;
      json(res, 200, { ok: true, text: 'x' });
    });
    await handleWikiRead({ requestId: 'wiki-2', path: 'A' }, session('hw2'));
    expect(JSON.parse((writeSessionMessage as any).mock.calls[0][2].content).error.code).toBe('forbidden');
    expect(called).toBe(false);
  });
  it('ignores a request without a usable id', async () => {
    await handleWikiRead({ requestId: '../x', path: 'A' }, session('hw3'));
    await handleWikiRead({ path: 'A' }, session('hw3'));
    expect(writeSessionMessage).not.toHaveBeenCalled();
  });
});
