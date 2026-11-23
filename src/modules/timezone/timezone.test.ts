/** `ncl timezone`: the owner's current zone, set by the agent for its OWN group only, validated, no approval. Real resources and DB, agent and host callers. */
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
  buildAgentGroupImage: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../config.js', async () => {
  const actual = await vi.importActual<typeof import('../../config.js')>('../../config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-timezone-module', TIMEZONE: 'America/Chicago' };
});

const TEST_DIR = '/tmp/nanoclaw-test-timezone-module';

import { dispatch } from '../../cli/dispatch.js';
import type { CallerContext, ResponseFrame } from '../../cli/frame.js';
import { closeDb, createAgentGroup, initTestDb, runMigrations } from '../../db/index.js';
import { ensureContainerConfig, getContainerConfig } from '../../db/container-configs.js';
import { createSession } from '../../db/sessions.js';
import './index.js';

const OWN = 'ag-tz-own';
const OTHER = 'ag-tz-other';
const agent: CallerContext = { caller: 'agent', sessionId: 'sess-tz', agentGroupId: OWN, messagingGroupId: 'mg-own' };
const host: CallerContext = { caller: 'host' } as CallerContext;
const iso = () => new Date().toISOString();

const run = (command: string, args: Record<string, unknown>, ctx: CallerContext = agent): Promise<ResponseFrame> =>
  dispatch({ id: 'req', command, args }, ctx);

beforeEach(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  const db = await initTestDb();
  await runMigrations(db);
  for (const id of [OWN, OTHER]) {
    await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: iso() });
    await ensureContainerConfig(id);
  }
  await createSession({
    id: 'sess-tz',
    agent_group_id: OWN,
    messaging_group_id: null,
    thread_id: 'test:tz',
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: null,
    created_at: iso(),
  });
});

afterEach(async () => {
  await closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('ncl timezone', () => {
  it('shows the home zone and follows it until set', async () => {
    const res = await run('timezone-show', {});
    expect(res.ok).toBe(true);
    expect((res as { data: Record<string, unknown> }).data).toMatchObject({
      current_timezone: 'America/Chicago',
      home_timezone: 'America/Chicago',
      following_home: true,
      hours_ahead_of_home: 0,
    });
  });

  it('a group-scoped agent sets its own group zone without approval; the result says what changed and what to review', async () => {
    const res = await run('timezone-set', { timezone: 'Europe/Lisbon' });
    expect(res.ok).toBe(true);
    const data = (res as { data: Record<string, unknown> }).data;
    expect(data).toMatchObject({
      agent_group_id: OWN,
      changed: true,
      previous_timezone: 'America/Chicago',
      current_timezone: 'Europe/Lisbon',
      following_home: false,
      impact: [],
    });
    expect(String(data.review)).toContain('now Europe/Lisbon');
    expect((await getContainerConfig(OWN))?.timezone).toBe('Europe/Lisbon');
    expect((await getContainerConfig(OTHER))?.timezone).toBeNull();
  });

  it('an agent cannot name another group: the guard refuses the call and nothing changes', async () => {
    const res = await run('timezone-set', { timezone: 'Asia/Tokyo', group: OTHER });
    expect(res.ok).toBe(false);
    expect((await getContainerConfig(OTHER))?.timezone).toBeNull();
    expect((await getContainerConfig(OWN))?.timezone).toBeNull();
  });

  it('refuses an invalid zone and changes nothing', async () => {
    const res = await run('timezone-set', { timezone: 'Mars/Olympus' });
    expect(res.ok).toBe(false);
    expect((await getContainerConfig(OWN))?.timezone).toBeNull();
  });

  it('an empty value returns to the home zone; setting the same zone again reports no change', async () => {
    await run('timezone-set', { timezone: 'Europe/Lisbon' });
    const same = await run('timezone-set', { timezone: 'Europe/Lisbon' });
    expect((same as { data: Record<string, unknown> }).data).toMatchObject({ changed: false });
    const home = await run('timezone-set', { timezone: '' });
    expect((home as { data: Record<string, unknown> }).data).toMatchObject({
      changed: true,
      current_timezone: 'America/Chicago',
      following_home: true,
    });
    expect((await getContainerConfig(OWN))?.timezone).toBeNull();
  });

  it('the host names the group', async () => {
    const res = await run('timezone-set', { timezone: 'Asia/Tokyo', group: OTHER }, host);
    expect(res.ok).toBe(true);
    expect((await getContainerConfig(OTHER))?.timezone).toBe('Asia/Tokyo');
  });
});
