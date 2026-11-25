// What a group may actually run: its grants, within the ceiling, that exist in the pool. Pure; sorted by server, then tool name.
import { byServerThenName, MAX_TOOL_NAME, toolNameFor, type PoolEntry } from './pool.js';

export interface Grant {
  shimId: string;
  env: Record<string, string>;
}

export interface ActiveShim extends PoolEntry {
  toolName: string;
  env: Record<string, string>;
}

export interface DroppedShim {
  shimId: string;
  reason: 'not-in-pool' | 'not-in-ceiling' | 'tool-name-collision' | 'tool-name-too-long';
}

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function effectiveShims(
  grants: Grant[],
  pool: Map<string, PoolEntry>,
  ceiling: Set<string> | null,
): { active: ActiveShim[]; dropped: DroppedShim[] } {
  const active: ActiveShim[] = [];
  const dropped: DroppedShim[] = [];
  const taken = new Map<string, string>();
  for (const g of [...grants].sort((a, b) => byCodeUnit(a.shimId, b.shimId))) {
    const entry = pool.get(g.shimId);
    if (!entry) {
      dropped.push({ shimId: g.shimId, reason: 'not-in-pool' });
      continue;
    }
    if (ceiling && !ceiling.has(g.shimId)) {
      dropped.push({ shimId: g.shimId, reason: 'not-in-ceiling' });
      continue;
    }
    const toolName = toolNameFor(g.shimId);
    if (toolName.length > MAX_TOOL_NAME) {
      dropped.push({ shimId: g.shimId, reason: 'tool-name-too-long' });
      continue;
    }
    if (taken.has(toolName)) {
      dropped.push({ shimId: g.shimId, reason: 'tool-name-collision' });
      continue;
    }
    taken.set(toolName, g.shimId);
    active.push({ ...entry, toolName, env: g.env });
  }
  active.sort((a, b) => byServerThenName(a.id, b.id));
  return { active, dropped };
}
