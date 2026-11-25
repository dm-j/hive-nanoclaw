/**
 * The call path end to end on the host: a `shim_exec` row in the session's outbound mailbox (what the container writes)
 * goes through the real delivery loop, runs the granted script, and an answer row appears in the inbound mailbox where
 * the container looks for it by request id. Not granted, revoked and malformed requests are answered, never dropped.
 */
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  killContainer: vi.fn(),
  buildAgentGroupImage: vi.fn().mockResolvedValue(undefined),
}));
const DIR = vi.hoisted(() => '/tmp/nanoclaw-test-host-shim-e2e');
vi.mock('../../config.js', async () => {
  const actual = await vi.importActual<typeof import('../../config.js')>('../../config.js');
  return { ...actual, DATA_DIR: DIR, GROUPS_DIR: `${DIR}/groups` };
});

import { closeDb, createAgentGroup, createMessagingGroup, initTestDb, runMigrations } from '../../db/index.js';
import { deliverSessionMessages, setDeliveryAdapter } from '../../delivery.js';
import { inboundDbPath, outboundDbPath } from '../../mailbox/sqlite/paths.js';
import { resolveSession } from '../../session-manager.js';
import './index.js';
import { addGrant, removeGrant } from './grants.js';

let root: string;
const now = () => new Date().toISOString();

beforeEach(async () => {
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.mkdirSync(DIR, { recursive: true });
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'shimroot-'));
  process.env.NANOCLAW_SHIMS_DIR = root;
  fs.mkdirSync(path.join(root, 'pool', 'math'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'pool', 'math', 'double_host.py'),
    '#!/usr/bin/env python3\nimport sys, json\nprint(json.loads(sys.argv[1])["n"] * 2)\n',
    { mode: 0o755 },
  );
  await runMigrations(await initTestDb());
  await createAgentGroup({
    id: 'ag-1',
    name: 'Computation',
    folder: 'computation',
    agent_provider: null,
    created_at: now(),
  });
  await createMessagingGroup({
    id: 'mg-1',
    channel_type: 'telegram',
    platform_id: 'telegram:1',
    name: 'c',
    is_group: 0,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  setDeliveryAdapter({
    async deliver() {
      return 'x';
    },
  });
});
afterEach(async () => {
  delete process.env.NANOCLAW_SHIMS_DIR;
  await closeDb();
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.rmSync(root, { recursive: true, force: true });
});

function request(agentGroupId: string, sessionId: string, requestId: string, shimId: string, args: string): void {
  const db = new Database(outboundDbPath(agentGroupId, sessionId));
  db.prepare(`INSERT INTO messages_out (id, timestamp, kind, content) VALUES (?, datetime('now'), 'system', ?)`).run(
    requestId,
    JSON.stringify({ action: 'shim_exec', requestId, shimId, args }),
  );
  db.close();
}

function answer(
  agentGroupId: string,
  sessionId: string,
  requestId: string,
): { ok: boolean; data?: { stdout: string }; error?: { code: string } } | null {
  const db = new Database(inboundDbPath(agentGroupId, sessionId), { readonly: true });
  // the same lookup the container uses
  const row = db
    .prepare("SELECT content FROM messages_in WHERE status = 'pending' AND content LIKE ?")
    .get(`%"requestId":"${requestId}"%`) as { content: string } | undefined;
  db.close();
  return row ? JSON.parse(row.content) : null;
}

describe('shim_exec through the delivery loop', () => {
  it('runs a granted python shim and answers where the container looks', async () => {
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    await addGrant('ag-1', 'math/double', {}, null);
    request('ag-1', session.id, 'shim-1', 'math/double', '{"n":21}');
    await deliverSessionMessages(session);
    expect(answer('ag-1', session.id, 'shim-1')).toMatchObject({
      type: 'shim_response',
      ok: true,
      data: { exitCode: 0, stdout: '42\n' },
    });
  });

  it('answers a call that is not granted, and one after revocation, with a refusal', async () => {
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    request('ag-1', session.id, 'shim-2', 'math/double', '{"n":1}');
    await deliverSessionMessages(session);
    expect(answer('ag-1', session.id, 'shim-2')).toMatchObject({ ok: false, error: { code: 'forbidden' } });

    await addGrant('ag-1', 'math/double', {}, null);
    request('ag-1', session.id, 'shim-3', 'math/double', '{"n":1}');
    await deliverSessionMessages(session);
    expect(answer('ag-1', session.id, 'shim-3')).toMatchObject({ ok: true });

    await removeGrant('ag-1', 'math/double');
    request('ag-1', session.id, 'shim-4', 'math/double', '{"n":1}');
    await deliverSessionMessages(session);
    expect(answer('ag-1', session.id, 'shim-4')).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  });

  it('an executable without the _host marker, and one renamed away, are refused even when a grant row exists', async () => {
    fs.writeFileSync(
      path.join(root, 'pool', 'math', 'secret.py'),
      '#!/usr/bin/env python3\nprint("should never run")\n',
      { mode: 0o755 },
    );
    await addGrant('ag-1', 'math/secret', {}, null);
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    request('ag-1', session.id, 'shim-6', 'math/secret', '{}');
    await deliverSessionMessages(session);
    const refused = answer('ag-1', session.id, 'shim-6');
    expect(refused).toMatchObject({ ok: false });
    expect(JSON.stringify(refused)).not.toContain('should never run');

    await addGrant('ag-1', 'math/double', {}, null);
    fs.renameSync(
      path.join(root, 'pool', 'math', 'double_host.py'),
      path.join(root, 'pool', 'math', 'double_host.py.off'),
    );
    request('ag-1', session.id, 'shim-7', 'math/double', '{"n":1}');
    await deliverSessionMessages(session);
    expect(answer('ag-1', session.id, 'shim-7')).toMatchObject({ ok: false });
  });

  it('a session can only run shims granted to its own group', async () => {
    await createAgentGroup({ id: 'ag-2', name: 'Other', folder: 'other', agent_provider: null, created_at: now() });
    await addGrant('ag-2', 'math/double', {}, null);
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    request('ag-1', session.id, 'shim-5', 'math/double', '{"n":1}');
    await deliverSessionMessages(session);
    expect(answer('ag-1', session.id, 'shim-5')).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  });
});
