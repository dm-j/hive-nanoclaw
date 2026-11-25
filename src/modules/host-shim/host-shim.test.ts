import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { effectiveShims } from './effective.js';
import { buildManifest, canonicalJson, genericHelp, helpFor, parseHelp } from './manifest.js';
import { byServerThenName, discoverPool, loadCeiling, toolNameFor } from './pool.js';
import { runScript, shimEnv } from './run.js';

let root: string;
const poolDir = () => path.join(root, 'pool');

function shim(server: string, file: string, body: string, mode = 0o755): string {
  const dir = path.join(poolDir(), server);
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, file);
  fs.writeFileSync(p, body, { mode });
  fs.chmodSync(p, mode);
  return p;
}

const HELP = JSON.stringify({
  description: 'Use when the user asks   for the weather\nin a city',
  inputSchema: { type: 'object', required: ['city'], properties: { city: { type: 'string' } } },
});

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'shims-'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('pool', () => {
  it('finds executables in any language, ignores helpers, strips the extension', () => {
    shim('weather', 'current_host.sh', '#!/bin/sh\n');
    shim('weather', 'forecast_host.py', '#!/usr/bin/env python3\n');
    shim('weather', 'helper.txt', 'not executable', 0o644);
    shim('_lib', 'shared_host.sh', '#!/bin/sh\n');
    const { entries, problems } = discoverPool(root);
    expect([...entries.keys()]).toEqual(['weather/current', 'weather/forecast']);
    expect(problems).toEqual([]);
  });

  it('only <name>_host files are shims: libraries, docs, tests and executables without the marker are unreachable', () => {
    shim('notes', 'read_host.sh', '#!/bin/sh\n');
    shim('notes', 'write.sh', '#!/bin/sh\n'); // executable, but no marker: not a shim
    shim('notes', 'read_host.test.mjs', '#!/usr/bin/env node\n'); // stem "read_host.test": a helper
    shim('notes', 'lib.py', '#!/usr/bin/env python3\n');
    shim('notes', 'README.md', 'docs', 0o644);
    shim('notes', '_host.sh', '#!/bin/sh\n'); // leading underscore: a helper
    shim('notes', 'hosted.sh', '#!/bin/sh\n'); // contains "host" but does not end in _host
    const { entries } = discoverPool(root);
    expect([...entries.keys()]).toEqual(['notes/read']);
  });

  it('renaming a shim out of the pattern switches it off, and back on again', () => {
    const p = shim('notes', 'read_host.sh', '#!/bin/sh\n');
    expect(discoverPool(root).entries.has('notes/read')).toBe(true);
    fs.renameSync(p, path.join(path.dirname(p), 'read.sh.off'));
    expect(discoverPool(root).entries.has('notes/read')).toBe(false);
    fs.renameSync(path.join(path.dirname(p), 'read.sh.off'), p);
    expect(discoverPool(root).entries.has('notes/read')).toBe(true);
  });

  it('rejects a symlink that leaves the pool, bad ids, and an ambiguous id', () => {
    const outside = path.join(root, 'outside.sh');
    fs.writeFileSync(outside, '#!/bin/sh\n', { mode: 0o755 });
    fs.mkdirSync(path.join(poolDir(), 'bad'), { recursive: true });
    fs.symlinkSync(outside, path.join(poolDir(), 'bad', 'escape_host'));
    shim('Bad', 'x_host.sh', '#!/bin/sh\n');
    shim('dup', 'a_host.sh', '#!/bin/sh\n');
    shim('dup', 'a_host.py', '#!/usr/bin/env python3\n');
    const { entries, problems } = discoverPool(root);
    expect(entries.size).toBe(0);
    expect(problems.join('\n')).toMatch(/outside the pool/);
    expect(problems.join('\n')).toMatch(/ambiguous/);
  });

  it('an absent pool is empty, not an error', () => {
    expect(discoverPool(root).entries.size).toBe(0);
  });
});

describe('presentation order', () => {
  it('is by server, then tool name, not by the joined tool name', () => {
    const ids = ['a-b/y', 'a/z', 'a/b', 'b/a', 'a_b/c'];
    const sorted = [...ids].sort(byServerThenName);
    expect(sorted).toEqual(['a/b', 'a/z', 'a-b/y', 'a_b/c', 'b/a']);
    expect(sorted.map(toolNameFor)).not.toEqual(sorted.map(toolNameFor).sort());
  });
});

describe('ceiling', () => {
  it('absent means no restriction; present restricts; unreadable fails closed', () => {
    expect(loadCeiling(root).ids).toBeNull();
    fs.writeFileSync(path.join(root, 'ceiling.json'), JSON.stringify({ shims: ['a/b'] }));
    expect([...loadCeiling(root).ids!]).toEqual(['a/b']);
    fs.writeFileSync(path.join(root, 'ceiling.json'), '{ nope');
    const bad = loadCeiling(root);
    expect(bad.ids!.size).toBe(0);
    expect(bad.error).toMatch(/ceiling.json/);
  });
});

describe('effective set', () => {
  const pool = (ids: string[]) => new Map(ids.map((id) => [id, { id, abs: `/p/${id}`, sha256: 'x'.repeat(64) }]));

  it('is grants within the ceiling that exist, sorted by tool name whatever the grant order', () => {
    const grants = ['notes/write', 'calendar/add', 'notes/read'].map((shimId) => ({ shimId, env: {} }));
    const a = effectiveShims(grants, pool(['calendar/add', 'notes/read', 'notes/write']), null);
    const b = effectiveShims([...grants].reverse(), pool(['notes/write', 'notes/read', 'calendar/add']), null);
    expect(a.active.map((s) => s.toolName)).toEqual(['calendar_add', 'notes_read', 'notes_write']);
    expect(b.active.map((s) => s.toolName)).toEqual(a.active.map((s) => s.toolName));
  });

  it('drops what is not in the pool or the ceiling, and a tool-name collision', () => {
    const grants = ['a/b', 'a/c', 'a/b_c', 'a_b/c', 'ghost/x'].map((shimId) => ({ shimId, env: {} }));
    const r = effectiveShims(
      grants,
      pool(['a/b', 'a/c', 'a/b_c', 'a_b/c']),
      new Set(['a/b', 'a/b_c', 'a_b/c', 'ghost/x']),
    );
    expect(r.active.map((s) => s.id)).toEqual(['a/b', 'a/b_c']); // a/b_c sorts first and keeps the name a_b_c
    expect(Object.fromEntries(r.dropped.map((d) => [d.shimId, d.reason]))).toEqual({
      'a/c': 'not-in-ceiling',
      'a_b/c': 'tool-name-collision',
      'ghost/x': 'not-in-pool',
    });
    expect(toolNameFor('a/b')).toBe('a_b');
  });
});

describe('manifest determinism (prompt-cache stability)', () => {
  const entry = (id: string) => ({ id, abs: `/p/${id}`, sha256: 'y'.repeat(64), toolName: toolNameFor(id), env: {} });
  const helpA = parseHelp(HELP)!;
  const helpB = parseHelp(
    JSON.stringify({
      inputSchema: { properties: { city: { type: 'string' } }, required: ['city'], type: 'object' },
      description: 'Use when the user asks for the weather in a city',
    }),
  )!;

  it('normalises description whitespace and schema key order', () => {
    expect(helpA).toEqual(helpB);
    expect(canonicalJson(helpA)).toBe(canonicalJson(helpB));
  });

  it('same tools, any input order, give the same bytes and hash', () => {
    const items = ['z/last', 'a/first', 'm/mid'].map((id) => ({ shim: entry(id), help: helpA }));
    const one = buildManifest(items);
    const two = buildManifest([...items].reverse());
    expect(canonicalJson(one)).toBe(canonicalJson(two));
    expect(one.hash).toBe(two.hash);
    expect(one.tools.map((t) => t.toolName)).toEqual(['a_first', 'm_mid', 'z_last']);
  });

  it('a changed description changes the hash', () => {
    const base = buildManifest([{ shim: entry('a/b'), help: helpA }]);
    const changed = buildManifest([{ shim: entry('a/b'), help: { ...helpA, description: 'different' } }]);
    expect(changed.hash).not.toBe(base.hash);
  });

  it('rejects unusable self-descriptions', () => {
    for (const bad of [
      '',
      'not json',
      '{}',
      JSON.stringify({ description: 'x' }),
      JSON.stringify({ description: 'x', inputSchema: { type: 'array' } }),
    ])
      expect(parseHelp(bad)).toBeNull();
    expect(genericHelp('a/b').inputSchema.type).toBe('object');
  });

  it('a script that describes itself differently each run still yields one schema: help is cached by content and env', async () => {
    const counter = path.join(root, 'count');
    const p = shim(
      'w',
      'now.sh',
      `#!/bin/sh
case "$1" in --help)
  n=$(cat ${counter} 2>/dev/null || echo 0); n=$((n+1)); echo $n > ${counter}
  echo '{"description":"call number '$n'","inputSchema":{"type":"object"}}'; exit 0;; esac
`,
    );
    const e = { ...entry('w/now'), abs: p, sha256: 'c'.repeat(64) };
    const state = path.join(root, 'state', 'g');
    const first = await helpFor(e, root, state);
    const second = await helpFor(e, root, state);
    expect(first.fromCache).toBe(false);
    expect(second.fromCache).toBe(true);
    expect(second.help.description).toBe(first.help.description);
    // different script bytes (a new hash) are described afresh
    const third = await helpFor({ ...e, sha256: 'd'.repeat(64) }, root, state);
    expect(third.fromCache).toBe(false);
  });
});

describe('running shims in several languages', () => {
  const state = () => path.join(root, 'state', 'g');
  const run = (abs: string, args: string[], extra: Record<string, string> = {}, timeoutMs?: number) =>
    runScript(abs, args, { env: shimEnv(state(), extra), cwd: state(), timeoutMs });

  it('sh', async () => {
    const p = shim('t', 'sh.sh', '#!/bin/sh\nprintf "%s" "$1"\n');
    const r = await run(p, ['{"a":1}']);
    expect(r).toMatchObject({ ok: true, exitCode: 0, stdout: '{"a":1}' });
  });

  it('python3', async () => {
    const p = shim('t', 'py.py', '#!/usr/bin/env python3\nimport sys, json\nprint(json.loads(sys.argv[1])["n"] * 2)\n');
    expect((await run(p, ['{"n":21}'])).stdout.trim()).toBe('42');
  });

  it('node', async () => {
    const p = shim('t', 'js.js', '#!/usr/bin/env node\nconsole.log(JSON.parse(process.argv[2]).s.toUpperCase())\n');
    expect((await run(p, ['{"s":"hi"}'])).stdout.trim()).toBe('HI');
  });

  it('the same JSON arrives on stdin', async () => {
    const p = shim('t', 'stdin.sh', '#!/bin/sh\ncat\n');
    const r = await runScript(p, [], { env: shimEnv(state()), cwd: state(), stdin: '{"x":true}' });
    expect(r.stdout).toBe('{"x":true}');
  });

  it('a non-zero exit is reported, with stderr', async () => {
    const p = shim('t', 'fail.sh', '#!/bin/sh\necho oops >&2\nexit 3\n');
    expect(await run(p, [])).toMatchObject({ ok: false, exitCode: 3, stderr: 'oops\n' });
  });

  it('a timeout kills the script and its children', async () => {
    const pidfile = path.join(root, 'child.pid');
    const p = shim('t', 'slow.sh', `#!/bin/sh\nsleep 30 &\necho $! > ${pidfile}\nwait\n`);
    const r = await run(p, [], {}, 700);
    expect(r.timedOut).toBe(true);
    await new Promise((res) => setTimeout(res, 200));
    const pid = Number(fs.readFileSync(pidfile, 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it('output is capped and the script stopped', async () => {
    const p = shim('t', 'flood.sh', '#!/bin/sh\nyes x\n');
    const r = await run(p, [], {}, 10_000);
    expect(r.truncated).toBe(true);
    expect(r.ok).toBe(false);
    expect(r.stdout.length).toBeLessThanOrEqual(1024 * 1024);
  });

  it('the host environment does not reach the script; HOME and caches are in the state dir', async () => {
    process.env.NANOCLAW_TEST_SECRET = 'hunter2';
    try {
      const p = shim('t', 'env.sh', '#!/bin/sh\nenv\n');
      const r = await run(p, [], { MY_SETTING: 'on' });
      expect(r.stdout).not.toMatch(/hunter2|NANOCLAW_TEST_SECRET/);
      expect(r.stdout).toMatch(/MY_SETTING=on/);
      expect(r.stdout).toContain(`HOME=${path.join(state(), 'home')}`);
    } finally {
      delete process.env.NANOCLAW_TEST_SECRET;
    }
  });

  it('a toolchain PATH can be pinned', async () => {
    process.env.NANOCLAW_SHIM_PATH = '/nonexistent-toolchain';
    try {
      const p = shim('t', 'path.sh', '#!/bin/sh\necho "$PATH"\n');
      expect((await run(p, [])).stdout.trim()).toBe('/nonexistent-toolchain');
    } finally {
      delete process.env.NANOCLAW_SHIM_PATH;
    }
  });
});
