// Spawn-time: tell the container whether this session is projected, and with what settings (projected.json in the session dir).
import fs from 'node:fs';
import path from 'node:path';
import { TIMEZONE as HOME_TIMEZONE } from '../../config.js';
import { resolveGroupTimezone } from '../../container-config.js';
import { log } from '../../log.js';
import { sessionDir } from '../../session-manager.js';
import type { SpawnPrepareInput } from '../../spawn-prepare.js';
import { getProjected } from './settings.js';

export const PROJECTED_FILE = 'projected.json';

export async function prepareProjected({ agentGroup, session }: SpawnPrepareInput): Promise<void> {
  const dir = sessionDir(agentGroup.id, session.id);
  const file = path.join(dir, PROJECTED_FILE);
  fs.mkdirSync(dir, { recursive: true });
  const row = await getProjected(agentGroup.id);
  if (!row?.enabled) {
    fs.rmSync(file, { force: true }); // a stale file must never keep a disabled group projected
    return;
  }
  const body = {
    version: 1,
    settings: row.settings,
    timezone: await resolveGroupTimezone(agentGroup.id),
    // The zone the host runs in (declared per deployment). The owner's current zone above may differ from it while they travel.
    homeTimezone: HOME_TIMEZONE,
    assistantName: agentGroup.name,
  };
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(body, null, 2));
  fs.renameSync(tmp, file);
  log.info('projected session settings written', {
    agentGroupId: agentGroup.id,
    sessionId: session.id,
    ...row.settings,
  });
}
