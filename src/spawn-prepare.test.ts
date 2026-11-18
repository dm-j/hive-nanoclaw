import { beforeEach, describe, expect, it, vi } from 'vitest';

const input = { agentGroup: { id: 'ag', folder: 'f' }, session: { id: 's' } } as never;

async function fresh() {
  vi.resetModules();
  return import('./spawn-prepare.js');
}

describe('spawn-prepare', () => {
  beforeEach(() => vi.useRealTimers());

  it('does nothing when nothing is registered', async () => {
    const m = await fresh();
    await expect(m.runSpawnPrepare(input)).resolves.toBeUndefined();
  });

  it('runs every registered function in registration order, with the group and session', async () => {
    const m = await fresh();
    const seen: string[] = [];
    m.registerSpawnPrepare('first', async (i) => void seen.push(`first:${i.session.id}`));
    m.registerSpawnPrepare('second', async (i) => void seen.push(`second:${i.agentGroup.id}`));
    await m.runSpawnPrepare(input);
    expect(seen).toEqual(['first:s', 'second:ag']);
  });

  it('one that throws costs only itself', async () => {
    const m = await fresh();
    const seen: string[] = [];
    m.registerSpawnPrepare('bad', async () => {
      throw new Error('boom');
    });
    m.registerSpawnPrepare('good', async () => void seen.push('good'));
    await m.runSpawnPrepare(input);
    expect(seen).toEqual(['good']);
  });

  it('one that runs past the budget is abandoned and the spawn goes on', async () => {
    vi.useFakeTimers();
    const m = await fresh();
    const seen: string[] = [];
    m.registerSpawnPrepare('hangs', () => new Promise<void>(() => {}));
    m.registerSpawnPrepare('after', async () => void seen.push('after'));
    const done = m.runSpawnPrepare(input);
    await vi.advanceTimersByTimeAsync(m.SPAWN_PREPARE_BUDGET_MS + 1);
    await done;
    expect(seen).toEqual(['after']);
  });

  it('rejects a duplicate or malformed name', async () => {
    const m = await fresh();
    m.registerSpawnPrepare('one', async () => {});
    expect(() => m.registerSpawnPrepare('one', async () => {})).toThrow(/twice/);
    expect(() => m.registerSpawnPrepare('Bad Name', async () => {})).toThrow();
  });
});
