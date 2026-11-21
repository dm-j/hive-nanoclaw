// Grants live in the central DB: one row per (agent group, shim). Changed only through `ncl shims grant|revoke`.
import { getDb } from '../../db/connection.js';
import type { Grant } from './effective.js';

export async function listGrants(agentGroupId: string): Promise<Grant[]> {
  const rows = await getDb().all<{ shim_id: string; env: string }>(
    'SELECT shim_id, env FROM shim_grants WHERE agent_group_id = ? ORDER BY shim_id',
    agentGroupId,
  );
  return rows.map((r) => ({ shimId: r.shim_id, env: parseEnv(r.env) }));
}

export function parseEnv(text: string): Record<string, string> {
  try {
    const v = JSON.parse(text) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === 'string')) as Record<string, string>;
  } catch {
    return {};
  }
}

export async function addGrant(
  agentGroupId: string,
  shimId: string,
  env: Record<string, string>,
  by: string | null,
): Promise<void> {
  await getDb().run(
    `INSERT INTO shim_grants (agent_group_id, shim_id, env, granted_by, granted_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (agent_group_id, shim_id) DO UPDATE SET env = excluded.env, granted_by = excluded.granted_by, granted_at = excluded.granted_at`,
    agentGroupId,
    shimId,
    JSON.stringify(env),
    by,
    new Date().toISOString(),
  );
}

export async function removeGrant(agentGroupId: string, shimId: string): Promise<boolean> {
  const r = await getDb().run('DELETE FROM shim_grants WHERE agent_group_id = ? AND shim_id = ?', agentGroupId, shimId);
  return r.changes > 0;
}
