/** The projected-session settings the host wrote at spawn (`projected.json` in the session directory), or null when this session is not projected. */
import fs from 'node:fs';

import type { ProjectedSettings } from './session.js';

export const PROJECTED_PATH = '/workspace/projected.json';

export interface ProjectedConfig {
  settings: ProjectedSettings;
  timezone: string;
  /** The zone the host runs in; differs from `timezone` while the owner is away from home. Absent in files written by older hosts. */
  homeTimezone?: string;
  assistantName: string;
}

export function loadProjectedConfig(file: string = process.env.NANOCLAW_PROJECTED_CONFIG ?? PROJECTED_PATH): ProjectedConfig | null {
  let raw: any;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  const s = raw?.settings;
  if (raw?.version !== 1 || !s || typeof raw.timezone !== 'string') return null;
  const ints = ['n', 'cueTurns', 'keep', 'ttlMs', 'briefDeadlineMs'] as const;
  if (!ints.every((k) => Number.isInteger(s[k]) && s[k] >= 0)) return null;
  if ((s.retention !== 'count' && s.retention !== 'window') || s.n < s.cueTurns) return null;
  return { settings: s as ProjectedSettings, timezone: raw.timezone, homeTimezone: typeof raw.homeTimezone === 'string' && raw.homeTimezone ? raw.homeTimezone : undefined, assistantName: typeof raw.assistantName === 'string' ? raw.assistantName : 'Agent' };
}
