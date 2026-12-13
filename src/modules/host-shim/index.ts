/**
 * Host-shim module: wrap a CLI, an API or a script in a validated, self-describing tool, and grant it per agent group.
 *
 *   pool (scripts, any language)  ∩  ceiling (operator)  ∩  grants (central DB, `ncl shims`)  =  what a group may run
 *
 * Registers: the grants table, the `shim_exec` delivery action (the call path), the spawn-time manifest writer, and the
 * `ncl shims` resource. The container side is container/agent-runner/src/mcp-tools/shims.ts.
 */
import './migration.js';
import { getAgentGroup, getAgentGroupByFolder } from '../../db/agent-groups.js';
import { registerResource } from '../../cli/crud.js';
import { reenterGuardedDeliveryAction, registerDeliveryAction } from '../../delivery.js';
import { registerSpawnPrepare } from '../../spawn-prepare.js';
import { registerApprovalHandler } from '../approvals/index.js';
import { handleShimExec, onShimDeny, precheckShimExec, requestShimHold } from './call.js';
import { shimExecAction } from './guard.js';
import { addGrant, removeGrant } from './grants.js';
import { prepareShims } from './prepare.js';
import { SHIM_ID_RE } from './pool.js';
import { resolveForGroup } from './resolve.js';
import { getAllAgentGroups } from '../../db/agent-groups.js';

// Guarded: the call is checked against the live grants, ceiling and pool of the calling session's own group, and a shim that declares
// `approval` in its --help (or cannot describe itself) is held for the owner's card; the approved replay runs it (./guard.ts).
registerDeliveryAction('shim_exec', handleShimExec, {
  guardAction: shimExecAction,
  precheck: precheckShimExec,
  requestHold: requestShimHold,
  onDeny: onShimDeny,
});
registerApprovalHandler('shim_exec', reenterGuardedDeliveryAction('shim_exec'));
registerSpawnPrepare('host-shim', async (input) => {
  await prepareShims(input);
});

async function groupFrom(args: Record<string, unknown>) {
  const ref = (args.group ?? args.agent_group_id) as string | undefined;
  if (!ref) return undefined;
  return (await getAgentGroup(ref)) ?? (await getAgentGroupByFolder(ref));
}

const parseEnvArg = (v: unknown): Record<string, string> => {
  if (v === undefined || v === '') return {};
  const parsed = typeof v === 'string' ? JSON.parse(v) : v;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error('--env must be a JSON object of strings');
  for (const [k, x] of Object.entries(parsed)) {
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(k) || typeof x !== 'string')
      throw new Error('--env keys must be UPPER_SNAKE and values strings');
    if (k.startsWith('NANOCLAW_') || k === 'PATH' || k === 'HOME') throw new Error(`--env may not set ${k}`);
  }
  return parsed as Record<string, string>;
};

registerResource({
  name: 'shim',
  plural: 'shims',
  table: 'shim_grants',
  description:
    'MCP shims: scripts wrapped as validated, self-describing tools. A group may run a shim only if it is granted, ' +
    "the operator's ceiling allows it (when one exists) and it is in the pool. Changes take effect for new calls at " +
    "once and for the tool list when the group's container next starts.",
  idColumn: 'shim_id',
  scopeField: 'agent_group_id',
  columns: [
    { name: 'agent_group_id', type: 'string', description: 'The agent group. References agent_groups.id.' },
    {
      name: 'shim_id',
      type: 'string',
      description: 'The shim, `<server>/<name>`; the agent sees the tool `<server>_<name>`.',
    },
    {
      name: 'env',
      type: 'json',
      description: 'Per-group settings passed to the script as environment variables (UPPER_SNAKE names).',
    },
    { name: 'granted_by', type: 'string', description: 'Informational.' },
    { name: 'granted_at', type: 'string', description: 'Auto-set.', generated: true },
  ],
  operations: {},
  customOperations: {
    list: {
      access: 'open',
      description: 'List shim grants with their effective state. Use --group <id or folder> for one group.',
      handler: async (args) => {
        const groups = args.group || args.agent_group_id ? [await groupFrom(args)] : await getAllAgentGroups();
        const rows = [];
        for (const g of groups) {
          if (!g) throw new Error('group not found');
          const r = await resolveForGroup(g);
          const active = new Set(r.active.map((s) => s.id));
          const dropped = new Map(r.dropped.map((d) => [d.shimId, d.reason]));
          for (const grant of r.grants) {
            rows.push({
              agent_group_id: g.id,
              shim_id: grant.shimId,
              tool_name: grant.shimId.replace('/', '_'),
              state: active.has(grant.shimId) ? 'active' : `inactive: ${dropped.get(grant.shimId) ?? 'unknown'}`,
              env_keys: Object.keys(grant.env).sort(),
            });
          }
        }
        return rows;
      },
    },
    grant: {
      access: 'approval',
      description:
        'Grant a shim to an agent group. Use --group <id or folder> --shim <server/name> [--env \'{"NAME":"value"}\'].',
      handler: async (args) => {
        const g = await groupFrom(args);
        if (!g) throw new Error('--group must name an existing agent group');
        const shim = String(args.shim ?? '');
        if (!SHIM_ID_RE.test(shim)) throw new Error('--shim must look like server/name');
        const r = await resolveForGroup(g);
        if (!r.pool.entries.has(shim)) throw new Error(`"${shim}" is not in the pool`);
        if (r.ceiling.ids && !r.ceiling.ids.has(shim))
          throw new Error(`"${shim}" is not allowed by this deployment's ceiling`);
        await addGrant(g.id, shim, parseEnvArg(args.env), (args.granted_by as string | undefined) ?? null);
        return {
          agent_group_id: g.id,
          shim_id: shim,
          granted: true,
          note: 'new calls work at once; the tool list updates when the container restarts',
        };
      },
    },
    revoke: {
      access: 'approval',
      description: 'Revoke a shim from an agent group. Use --group <id or folder> --shim <server/name>.',
      handler: async (args) => {
        const g = await groupFrom(args);
        if (!g) throw new Error('--group must name an existing agent group');
        const shim = String(args.shim ?? '');
        if (!SHIM_ID_RE.test(shim)) throw new Error('--shim must look like server/name');
        return {
          agent_group_id: g.id,
          shim_id: shim,
          revoked: await removeGrant(g.id, shim),
          note: 'calls stop at once',
        };
      },
    },
    pool: {
      access: 'open',
      hostOnly: true,
      description: 'List the shim pool, the ceiling and any scripts rejected from the pool.',
      handler: async () => {
        const { discoverPool, loadCeiling } = await import('./pool.js');
        const pool = discoverPool();
        const ceiling = loadCeiling();
        return {
          shims: [...pool.entries.keys()].sort(),
          ceiling: ceiling.ids ? [...ceiling.ids].sort() : null,
          ceiling_error: ceiling.error ?? null,
          problems: pool.problems,
        };
      },
    },
  },
});
