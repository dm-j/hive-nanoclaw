// Projected-session settings, one row per agent group in the central DB. Changed only through `ncl projected`.
import { getDb } from '../../db/connection.js';

export interface ProjectedSettings {
  /** Responder tail: grows to 2n turns, resets to n. */
  n: number;
  /** Turns the briefer is handed as its cue. n must be at least this. */
  cueTurns: number;
  /** Stored briefings shown before the new one (the briefer saw these and will not repeat them). */
  keep: number;
  retention: 'count' | 'window';
  /** The model provider's cache lifetime, used when the router cannot say. */
  ttlMs: number;
  /** How long a turn waits for its briefing before going on with the ones it has. */
  briefDeadlineMs: number;
}

export const DEFAULTS: ProjectedSettings = {
  n: 12,
  cueTurns: 5,
  keep: 3,
  retention: 'window',
  ttlMs: 180_000,
  briefDeadlineMs: 25_000,
};

const INT_BOUNDS: Record<'n' | 'cueTurns' | 'keep' | 'ttlMs' | 'briefDeadlineMs', [number, number]> = {
  n: [2, 100],
  cueTurns: [1, 50],
  keep: [0, 12],
  ttlMs: [10_000, 3_600_000],
  briefDeadlineMs: [1_000, 120_000],
};

/** Merge over the defaults and validate. Throws with the reason; never returns a setting that would break an invariant. */
export function resolveSettings(partial: Record<string, unknown> | undefined): ProjectedSettings {
  const merged: Record<string, unknown> = { ...DEFAULTS, ...(partial ?? {}) };
  for (const key of Object.keys(partial ?? {})) if (!(key in DEFAULTS)) throw new Error(`unknown setting "${key}"`);
  for (const [key, [lo, hi]] of Object.entries(INT_BOUNDS)) {
    const v = merged[key];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < lo || v > hi)
      throw new Error(`${key} must be an integer from ${lo} to ${hi}`);
  }
  if (merged.retention !== 'count' && merged.retention !== 'window')
    throw new Error('retention must be "count" or "window"');
  const s = merged as unknown as ProjectedSettings;
  if (s.n < s.cueTurns)
    throw new Error(
      `n (${s.n}) must be at least cueTurns (${s.cueTurns}): the responder has to see what the briefer saw`,
    );
  return s;
}

export interface ProjectedRow {
  enabled: boolean;
  settings: ProjectedSettings;
}

export async function getProjected(agentGroupId: string): Promise<ProjectedRow | null> {
  const row = await getDb().get<{ enabled: number; settings: string }>(
    'SELECT enabled, settings FROM projected_settings WHERE agent_group_id = ?',
    agentGroupId,
  );
  if (!row) return null;
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(row.settings) as Record<string, unknown>;
  } catch {
    /* a corrupt blob means defaults, never a refusal to start */
  }
  try {
    return { enabled: row.enabled === 1, settings: resolveSettings(parsed) };
  } catch {
    return { enabled: row.enabled === 1, settings: DEFAULTS };
  }
}

export async function isProjectedEnabled(agentGroupId: string): Promise<boolean> {
  return (await getProjected(agentGroupId))?.enabled === true;
}

export async function setProjected(
  agentGroupId: string,
  enabled: boolean,
  partial?: Record<string, unknown>,
): Promise<ProjectedRow> {
  const existing = await getProjected(agentGroupId);
  const settings = resolveSettings({ ...(existing?.settings ?? {}), ...(partial ?? {}) });
  await getDb().run(
    `INSERT INTO projected_settings (agent_group_id, enabled, settings, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (agent_group_id) DO UPDATE SET enabled = excluded.enabled, settings = excluded.settings, updated_at = excluded.updated_at`,
    agentGroupId,
    enabled ? 1 : 0,
    JSON.stringify(settings),
    new Date().toISOString(),
  );
  return { enabled, settings };
}
