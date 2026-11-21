/**
 * Spawn-prepare — the seam for work a module must do on the host just before a session's container starts.
 *
 * A module registers a function; `spawnContainer` runs every registered one after the session's routing and
 * destinations are written and before mounts are composed, so a file written into the session directory is already
 * there when the container mounts it. Each function is isolated: one that throws or runs past the budget costs only
 * itself, and the spawn goes on (a module that must fail closed handles its own failure). Registers nothing = does nothing.
 */
import { log } from './log.js';
import type { AgentGroup, Session } from './types.js';

export interface SpawnPrepareInput {
  agentGroup: AgentGroup;
  session: Session;
}

export type SpawnPrepare = (input: SpawnPrepareInput) => Promise<void>;

/** The longest one function may hold up a spawn. */
export const SPAWN_PREPARE_BUDGET_MS = 15_000;

const prepares: Array<{ name: string; fn: SpawnPrepare }> = [];

export function registerSpawnPrepare(name: string, fn: SpawnPrepare): void {
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(name))
    throw new Error(`Spawn-prepare name must be lowercase letters, digits and dashes: ${name}`);
  if (prepares.some((p) => p.name === name)) throw new Error(`Spawn-prepare registered twice: ${name}`);
  prepares.push({ name, fn });
}

export async function runSpawnPrepare(input: SpawnPrepareInput): Promise<void> {
  for (const { name, fn } of prepares) {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        fn(input),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`exceeded ${SPAWN_PREPARE_BUDGET_MS} ms`)),
            SPAWN_PREPARE_BUDGET_MS,
          );
        }),
      ]);
    } catch (err) {
      log.warn('spawn-prepare failed; the spawn continues', { name, sessionId: input.session.id, err });
    } finally {
      clearTimeout(timer);
    }
  }
}
