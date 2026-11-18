// Everything the host needs to know about one group's shims, computed the same way for spawn, call and listing.
import path from 'node:path';
import type { AgentGroup } from '../../types.js';
import { effectiveShims } from './effective.js';
import { listGrants } from './grants.js';
import { discoverPool, loadCeiling, shimsRoot } from './pool.js';

export function stateDirFor(group: Pick<AgentGroup, 'folder'>, root: string = shimsRoot()): string {
  return path.join(root, 'state', group.folder);
}

export async function resolveForGroup(group: Pick<AgentGroup, 'id' | 'folder'>, root: string = shimsRoot()) {
  const pool = discoverPool(root);
  const ceiling = loadCeiling(root);
  const grants = await listGrants(group.id);
  const { active, dropped } = effectiveShims(grants, pool.entries, ceiling.ids);
  return { root, pool, ceiling, grants, active, dropped, stateDir: stateDirFor(group, root) };
}
