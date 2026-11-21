/**
 * Projected-session module: a per-group switch and settings for the context the Pi provider assembles each turn (tail,
 * briefings, new message). The provider and assembler are in container/agent-runner/src/{providers/pi.ts,projected};
 * the briefing path is src/modules/briefing. This module owns the settings (central DB), the spawn-time file the
 * container reads, and the `ncl projected` resource.
 */
import './migration.js';
import { registerResource } from '../../cli/crud.js';
import { getAgentGroup, getAgentGroupByFolder } from '../../db/agent-groups.js';
import { registerSpawnPrepare } from '../../spawn-prepare.js';
import { prepareProjected } from './prepare.js';
import { DEFAULTS, getProjected, setProjected } from './settings.js';

registerSpawnPrepare('projected', prepareProjected);

async function groupFrom(args: Record<string, unknown>) {
  const ref = (args.group ?? args.agent_group_id) as string | undefined;
  if (!ref) throw new Error('--group <id or folder> is required');
  const g = (await getAgentGroup(ref)) ?? (await getAgentGroupByFolder(ref));
  if (!g) throw new Error('group not found');
  return g;
}

const settingsFromArgs = (args: Record<string, unknown>): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(DEFAULTS)) {
    if (args[key] === undefined) continue;
    out[key] = key === 'retention' ? String(args[key]) : Number(args[key]);
  }
  return out;
};

registerResource({
  name: 'projected',
  plural: 'projected',
  table: 'projected_settings',
  description:
    'Projected sessions: the agent never resumes a provider transcript. Each turn is built from a briefing, a literal tail and the new message. ' +
    'Requires provider "pi". Changes take effect when the group\'s container next starts.',
  idColumn: 'agent_group_id',
  columns: [
    { name: 'agent_group_id', type: 'string', description: 'The agent group.' },
    { name: 'enabled', type: 'number', description: '1 = projected.' },
    { name: 'settings', type: 'json', description: 'n, cueTurns, keep, retention, ttlMs, briefDeadlineMs.' },
    { name: 'updated_at', type: 'string', description: 'Auto-set.', generated: true },
  ],
  operations: {},
  customOperations: {
    show: {
      access: 'open',
      description: "Show a group's projected settings. --group <id or folder>",
      handler: async (args) => {
        const g = await groupFrom(args);
        const row = await getProjected(g.id);
        return {
          agent_group_id: g.id,
          enabled: row?.enabled ?? false,
          settings: row?.settings ?? DEFAULTS,
          configured: !!row,
        };
      },
    },
    enable: {
      access: 'approval',
      description:
        'Make a group projected, optionally changing settings: --group <id> [--n 12] [--cueTurns 5] [--keep 3] [--retention window|count] [--ttlMs 180000] [--briefDeadlineMs 25000].',
      handler: async (args) => {
        const g = await groupFrom(args);
        const row = await setProjected(g.id, true, settingsFromArgs(args));
        return {
          agent_group_id: g.id,
          enabled: true,
          settings: row.settings,
          note: 'takes effect when the container next starts; the group must use provider "pi"',
        };
      },
    },
    disable: {
      access: 'approval',
      description: 'Stop a group being projected. --group <id or folder>',
      handler: async (args) => {
        const g = await groupFrom(args);
        await setProjected(g.id, false);
        return { agent_group_id: g.id, enabled: false };
      },
    },
  },
});
