/**
 * Time zone module: the owner's CURRENT time zone, which an agent may set for its own group when the owner says where they are
 * (docs/time-zones.md in hive-infra). It is the existing per-group `timezone` (empty = the home zone the host runs in, declared per deployment).
 * Setting it needs no approval: it is one reversible field of the agent's own group, validated, logged, and the result carries the impact report
 * so that the agent asks the owner how to handle standing and upcoming events, as a human assistant would.
 */
import { registerResource } from '../../cli/crud.js';
import { GROUP_SCOPE_RESOURCES } from '../../cli/registry.js';
import type { CallerContext } from '../../cli/frame.js';
import { TIMEZONE as HOME_TIMEZONE } from '../../config.js';
import { resolveGroupTimezone } from '../../container-config.js';
import { getAgentGroup, getAgentGroupByFolder } from '../../db/agent-groups.js';
import { getContainerConfig, updateContainerConfigScalars } from '../../db/container-configs.js';
import { findTaskSessions } from '../../db/sessions.js';
import { log } from '../../log.js';
import { withExistingMailboxSession } from '../../session-manager.js';
import { isValidTimezone } from '../../timezone.js';
import { parseTaskContent } from '../scheduling/task-content.js';
import { buildImpact, hoursAhead, reviewInstructions, type LiveTask } from './impact.js';

// A group-scoped agent (the default) may use only the resources in this set. `timezone` acts on the caller's own group alone (the handler ignores any
// group argument for an agent), so it belongs here; adding it from the module keeps the upstream registry file untouched.
GROUP_SCOPE_RESOURCES.add('timezone');

async function groupFrom(args: Record<string, unknown>, ctx: CallerContext) {
  // Inside a container the group is the caller's own and cannot be named; the host names it.
  const ref = ctx.caller === 'agent' ? ctx.agentGroupId : ((args.group ?? args.agent_group_id) as string | undefined);
  if (!ref) throw new Error('--group <id or folder> is required');
  const g = (await getAgentGroup(ref)) ?? (await getAgentGroupByFolder(ref));
  if (!g) throw new Error('group not found');
  return g;
}

async function liveTasks(agentGroupId: string): Promise<LiveTask[]> {
  const out: LiveTask[] = [];
  for (const s of await findTaskSessions(agentGroupId)) {
    const rows = await withExistingMailboxSession(s.agent_group_id, s.id, (mailbox) => mailbox.listLiveTasks());
    for (const r of rows ?? []) {
      out.push({
        seriesId: r.seriesId ?? r.id,
        processAfter: r.processAfter,
        recurrence: r.recurrence,
        prompt: parseTaskContent(r.content).prompt,
        status: r.status,
      });
    }
  }
  return out;
}

function snapshot(current: string, now: Date) {
  return {
    current_timezone: current,
    home_timezone: HOME_TIMEZONE,
    following_home: current === HOME_TIMEZONE,
    hours_ahead_of_home: hoursAhead(HOME_TIMEZONE, current, now),
  };
}

registerResource({
  name: 'timezone',
  plural: 'timezone',
  table: 'container_configs',
  description:
    "The owner's current time zone. The host runs on a home zone; when the owner travels, set the current zone so that you and the scheduled tasks operate on the owner's time. " +
    'Changing it returns a review of the standing and upcoming events that you then ask the owner about.',
  idColumn: 'agent_group_id',
  columns: [{ name: 'agent_group_id', type: 'string', description: 'The agent group.' }],
  operations: {},
  customOperations: {
    show: {
      access: 'open',
      description: "Show the owner's current time zone and the home zone. (Host: --group <id or folder>.)",
      handler: async (args, ctx) => {
        const g = await groupFrom(args, ctx);
        return { agent_group_id: g.id, ...snapshot(await resolveGroupTimezone(g.id), new Date()) };
      },
    },
    set: {
      access: 'open',
      description:
        'Set the owner\'s current time zone for your group: --timezone <IANA id, e.g. Europe/Lisbon>, or --timezone "" to return to the home zone. ' +
        'Use it when the owner tells you where they are (or that they are home again). The result lists the standing and upcoming events to review with the owner. ' +
        'It applies to scheduled tasks at once and to your clock from your next wake. (Host: --group <id or folder>.)',
      args: [
        { name: 'timezone', type: 'string', description: 'IANA zone id, or "" for the home zone.', required: true },
        {
          name: 'group',
          type: 'string',
          description: 'Agent group id or folder (host callers; your own group inside a container).',
        },
      ],
      examples: ['ncl timezone set --timezone Europe/Lisbon', 'ncl timezone set --timezone ""'],
      handler: async (args, ctx) => {
        const g = await groupFrom(args, ctx);
        const raw = String(args.timezone ?? '').trim();
        if (raw !== '' && !isValidTimezone(raw)) {
          throw new Error(
            `invalid --timezone: "${raw}" is not an IANA zone id (for example "Europe/Lisbon"); pass "" for the home zone`,
          );
        }
        const config = await getContainerConfig(g.id);
        if (!config) throw new Error(`no container config for group ${g.id}`);
        const before = await resolveGroupTimezone(g.id);
        await updateContainerConfigScalars(g.id, { timezone: raw === '' ? null : raw });
        const after = await resolveGroupTimezone(g.id);
        const now = new Date();
        const impact = before === after ? [] : buildImpact(await liveTasks(g.id), before, after, now);
        // Metadata only: never task text.
        log.info('Current time zone set', {
          agentGroupId: g.id,
          by: ctx.caller,
          from: before,
          to: after,
          items: impact.length,
        });
        const ahead = hoursAhead(before, after, now);
        return {
          agent_group_id: g.id,
          changed: before !== after,
          previous_timezone: before,
          ...snapshot(after, now),
          applies: 'scheduled tasks now; your clock and the times you are shown from your next wake',
          impact,
          review: reviewInstructions(before, after, ahead, impact),
        };
      },
    },
  },
});
