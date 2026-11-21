import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const DIR = vi.hoisted(() => '/tmp/nanoclaw-test-projected');
vi.mock('../../config.js', async () => {
  const actual = await vi.importActual<typeof import('../../config.js')>('../../config.js');
  return { ...actual, DATA_DIR: DIR, GROUPS_DIR: `${DIR}/groups` };
});

import { closeDb, createAgentGroup, initTestDb, runMigrations } from '../../db/index.js';
import './index.js';
import { prepareProjected, PROJECTED_FILE } from './prepare.js';
import { DEFAULTS, getProjected, isProjectedEnabled, resolveSettings, setProjected } from './settings.js';
import { sessionDir } from '../../session-manager.js';

describe('resolveSettings', () => {
  it('defaults are the agreed numbers', () => {
    expect(DEFAULTS).toMatchObject({
      n: 12,
      cueTurns: 5,
      keep: 3,
      retention: 'window',
      ttlMs: 180000,
      briefDeadlineMs: 25000,
    });
    expect(resolveSettings(undefined)).toEqual(DEFAULTS);
  });
  it("refuses a tail smaller than the briefer's cue, unknown keys and out-of-range values", () => {
    expect(() => resolveSettings({ n: 4 })).toThrow(/at least cueTurns/);
    expect(() => resolveSettings({ n: 12, cueTurns: 13 })).toThrow(/at least cueTurns/);
    expect(() => resolveSettings({ bogus: 1 })).toThrow(/unknown setting/);
    expect(() => resolveSettings({ keep: 99 })).toThrow(/keep/);
    expect(() => resolveSettings({ retention: 'sliding' })).toThrow(/retention/);
    expect(() => resolveSettings({ n: 12.5 })).toThrow(/integer/);
  });
});

describe('projected settings in the DB', () => {
  beforeEach(async () => {
    fs.rmSync(DIR, { recursive: true, force: true });
    fs.mkdirSync(DIR, { recursive: true });
    await runMigrations(await initTestDb());
    await createAgentGroup({
      id: 'ag-1',
      name: 'Lumen',
      folder: 'lumen',
      agent_provider: 'pi',
      created_at: new Date().toISOString(),
    });
  });
  afterEach(async () => {
    await closeDb();
    fs.rmSync(DIR, { recursive: true, force: true });
  });

  it('is off until enabled; enable merges settings, disable keeps them', async () => {
    expect(await isProjectedEnabled('ag-1')).toBe(false);
    await setProjected('ag-1', true, { keep: 4 });
    expect((await getProjected('ag-1'))?.settings.keep).toBe(4);
    await setProjected('ag-1', false);
    expect(await isProjectedEnabled('ag-1')).toBe(false);
    expect((await getProjected('ag-1'))?.settings.keep).toBe(4);
    await expect(setProjected('ag-1', true, { n: 3 })).rejects.toThrow();
  });

  it('writes projected.json only for an enabled group and removes a stale one', async () => {
    const session = { id: 's1' } as any;
    const group = { id: 'ag-1', name: 'Lumen' } as any;
    const file = path.join(sessionDir('ag-1', 's1'), PROJECTED_FILE);
    await prepareProjected({ agentGroup: group, session });
    expect(fs.existsSync(file)).toBe(false);
    await setProjected('ag-1', true, { n: 14 });
    await prepareProjected({ agentGroup: group, session });
    const body = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(body).toMatchObject({ version: 1, assistantName: 'Lumen', settings: { n: 14, cueTurns: 5 } });
    expect(typeof body.timezone).toBe('string');
    await setProjected('ag-1', false);
    await prepareProjected({ agentGroup: group, session });
    expect(fs.existsSync(file)).toBe(false);
  });
});
