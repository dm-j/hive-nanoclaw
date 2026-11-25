import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_DIR = vi.hoisted(() => '/tmp/nanoclaw-test-host-shim');
vi.mock('../../config.js', async () => {
  const actual = await vi.importActual<typeof import('../../config.js')>('../../config.js');
  return { ...actual, DATA_DIR: TEST_DIR };
});

import { closeDb, createAgentGroup, initTestDb, runMigrations } from '../../db/index.js';
import { dispatch } from '../../cli/dispatch.js';
import '../../cli/resources/index.js';
import './index.js';
import { callShim } from './call.js';
import { addGrant, listGrants, removeGrant } from './grants.js';
import { MANIFEST_FILE, prepareShims } from './prepare.js';
import { runSpawnPrepare } from '../../spawn-prepare.js';

const group = {
  id: 'ag-1',
  name: 'Agent',
  folder: 'agent-one',
  agent_provider: null,
  created_at: new Date().toISOString(),
};
const session = { id: 'sess-1', agent_group_id: 'ag-1' } as never;
let root: string;

function shim(server: string, file: string, body: string): void {
  const dir = path.join(root, 'pool', server);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, file), body, { mode: 0o755 });
}

const ECHO = `#!/bin/sh
case "$1" in --help) echo '{"description":"Echo the city","inputSchema":{"type":"object","properties":{"city":{"type":"string"}}}}'; exit 0;; esac
printf 'city=%s group=%s' "$(printf '%s' "$1" | sed 's/.*"city":"\\([^"]*\\)".*/\\1/')" "$NANOCLAW_AGENT_GROUP_ID"
`;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'shimroot-'));
  process.env.NANOCLAW_SHIMS_DIR = root;
  await runMigrations(await initTestDb());
  await createAgentGroup(group);
  shim('weather', 'current_host.sh', ECHO);
  shim('notes', 'read_host.sh', ECHO);
});
afterEach(async () => {
  delete process.env.NANOCLAW_SHIMS_DIR;
  await closeDb();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('grants and calls', () => {
  it('a shim not granted cannot be called; granting makes it work at once; revoking stops it at once', async () => {
    const args = JSON.stringify({ city: 'Chicago' });
    expect(await callShim('ag-1', 'weather/current', args)).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    await addGrant('ag-1', 'weather/current', {}, null);
    const ok = await callShim('ag-1', 'weather/current', args);
    expect(ok.ok).toBe(true);
    expect(ok.data!.stdout).toBe('city=Chicago group=ag-1');
    await removeGrant('ag-1', 'weather/current');
    expect(await callShim('ag-1', 'weather/current', args)).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  });

  it('the ceiling overrides a grant', async () => {
    await addGrant('ag-1', 'weather/current', {}, null);
    fs.writeFileSync(path.join(root, 'ceiling.json'), JSON.stringify({ shims: ['notes/read'] }));
    expect((await callShim('ag-1', 'weather/current', '{}')).ok).toBe(false);
    fs.writeFileSync(path.join(root, 'ceiling.json'), JSON.stringify({ shims: ['notes/read', 'weather/current'] }));
    expect((await callShim('ag-1', 'weather/current', '{}')).ok).toBe(true);
  });

  it('rejects malformed requests without running anything', async () => {
    await addGrant('ag-1', 'weather/current', {}, null);
    for (const [id, a] of [
      ['../etc/passwd', '{}'],
      ['weather/current', 'not json'],
      ['weather/current', '[1]'],
      ['weather/current', 'x'.repeat(200_000)],
    ] as const)
      expect((await callShim('ag-1', id, a)).error?.code).toBe('invalid-args');
  });

  it('per-group env reaches the script', async () => {
    shim('cfg', 'show_host.sh', '#!/bin/sh\nprintf "%s" "$WHO"\n');
    await addGrant('ag-1', 'cfg/show', { WHO: 'lumen' }, null);
    expect((await callShim('ag-1', 'cfg/show', '{}')).data!.stdout).toBe('lumen');
  });
});

describe('spawn-time manifest', () => {
  const manifestOf = () =>
    JSON.parse(fs.readFileSync(path.join(TEST_DIR, 'v2-sessions', 'ag-1', 'sess-1', MANIFEST_FILE), 'utf8'));

  it('lists granted shims sorted by tool name, with their descriptions, identically on every spawn', async () => {
    await addGrant('ag-1', 'weather/current', {}, null);
    await addGrant('ag-1', 'notes/read', {}, null);
    const input = { agentGroup: group, session } as never;
    await runSpawnPrepare(input);
    const first = fs.readFileSync(path.join(TEST_DIR, 'v2-sessions', 'ag-1', 'sess-1', MANIFEST_FILE), 'utf8');
    expect(manifestOf().tools.map((t: { toolName: string }) => t.toolName)).toEqual(['notes_read', 'weather_current']);
    await runSpawnPrepare(input);
    expect(fs.readFileSync(path.join(TEST_DIR, 'v2-sessions', 'ag-1', 'sess-1', MANIFEST_FILE), 'utf8')).toBe(first);
  });

  it('a revoked grant disappears from the next manifest; no grants gives an empty one', async () => {
    await addGrant('ag-1', 'weather/current', {}, null);
    await prepareShims({ agentGroup: group, session } as never);
    expect(manifestOf().tools).toHaveLength(1);
    await removeGrant('ag-1', 'weather/current');
    await prepareShims({ agentGroup: group, session } as never);
    expect(manifestOf().tools).toEqual([]);
  });

  it('fails closed: an unreadable ceiling means no shims', async () => {
    await addGrant('ag-1', 'weather/current', {}, null);
    fs.writeFileSync(path.join(root, 'ceiling.json'), '{ broken');
    await prepareShims({ agentGroup: group, session } as never);
    expect(manifestOf().tools).toEqual([]);
  });
});

describe('who can change grants', () => {
  it('an agent inside a container cannot list, grant or revoke shims', async () => {
    const ctx = { caller: 'agent' as const, sessionId: 'sess-1', agentGroupId: 'ag-1', messagingGroupId: '' };
    for (const command of ['shims-list', 'shims-grant', 'shims-revoke', 'shims-pool']) {
      const res = await dispatch({ id: command, command, args: { group: 'ag-1', shim: 'weather/current' } }, ctx);
      expect(res.ok, command).toBe(false);
    }
    expect(await listGrants('ag-1')).toEqual([]);
  });

  it('the host can grant, list and revoke', async () => {
    const host = { caller: 'host' as const };
    const grant = await dispatch(
      { id: '1', command: 'shims-grant', args: { group: 'agent-one', shim: 'weather/current', env: '{"A":"b"}' } },
      host as never,
    );
    expect(grant.ok).toBe(true);
    const list = await dispatch({ id: '2', command: 'shims-list', args: { group: 'agent-one' } }, host as never);
    expect(list).toMatchObject({ ok: true, data: [{ shim_id: 'weather/current', state: 'active', env_keys: ['A'] }] });
    const bad = await dispatch(
      { id: '3', command: 'shims-grant', args: { group: 'agent-one', shim: 'ghost/none' } },
      host as never,
    );
    expect(bad.ok).toBe(false);
    expect(
      (
        await dispatch(
          {
            id: '4',
            command: 'shims-grant',
            args: { group: 'agent-one', shim: 'weather/current', env: '{"PATH":"/x"}' },
          },
          host as never,
        )
      ).ok,
    ).toBe(false);
    const rev = await dispatch(
      { id: '5', command: 'shims-revoke', args: { group: 'agent-one', shim: 'weather/current' } },
      host as never,
    );
    expect(rev.ok).toBe(true);
    expect(await listGrants('ag-1')).toEqual([]);
  });
});
