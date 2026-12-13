/**
 * Shim approval: a shim whose `--help` declares `"approval"`, or that the operator's ceiling lists under `"approval"`, is held for the owner
 * before it runs. The guard catalog entry for `shim_exec`: allow when the shim needs no approval, hold when it does, deny when
 * the approval is too old. A grant (the approved card, carried by the replay) satisfies the hold, never a deny, and must be for
 * exactly this shim and these arguments.
 *
 * The decision never trusts the container: the shim is looked up in the live grants, ceiling and pool of the calling session's
 * own group, and its description is the host's cached `--help`. A call for a shim that is not granted is allowed through to the
 * handler, which answers it as forbidden (the guard has nothing to hold there).
 */
import { ALLOW, DENY, HOLD, defineGuardedAction, type GuardInput } from '../../guard/index.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import type { PendingApproval } from '../../types.js';
import { helpFor, type Help } from './manifest.js';
import { SHIM_ID_RE } from './pool.js';
import { resolveForGroup } from './resolve.js';

/** An approved card older than this is not run: the owner decided on something that may have changed. */
export const APPROVAL_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface ApprovalNeed {
  shimId: string;
  toolName: string;
  help: Help;
  summary: string;
}

/** Does this call need the owner's approval? Null when the shim is not granted to the group (the handler refuses it) or needs none. */
export async function approvalNeed(agentGroupId: string, shimId: unknown): Promise<ApprovalNeed | null> {
  if (typeof shimId !== 'string' || !SHIM_ID_RE.test(shimId)) return null;
  const group = await getAgentGroup(agentGroupId);
  if (!group) return null;
  const r = await resolveForGroup(group);
  const shim = r.active.find((s) => s.id === shimId);
  if (!shim) return null;
  const { help } = await helpFor(shim, r.root, r.stateDir);
  // Declared by the script itself, or required by the operator's ceiling (which holds even when the script's --help fails or lies).
  const required = help.approval ?? (r.ceiling.approval?.has(shimId) ? { summary: '' } : null);
  if (!required) return null;
  return { shimId, toolName: shim.toolName, help, summary: required.summary };
}

const sameCall = (grant: PendingApproval, input: GuardInput): boolean => {
  try {
    const held = JSON.parse(grant.payload) as { shimId?: unknown; args?: unknown };
    return held.shimId === input.payload.shimId && held.args === input.payload.args;
  } catch {
    return false;
  }
};

export const shimExecAction = defineGuardedAction({
  action: 'shims.exec',
  grantActionName: 'shim_exec',
  grantCoversRequest: sameCall,
  decide: async (input) => {
    if (input.actor.kind !== 'agent') return DENY('a shim call comes from an agent session');
    const need = await approvalNeed(input.actor.agentGroupId, input.payload.shimId);
    if (!need) return ALLOW('the shim needs no approval (or is not granted: the handler refuses it)');
    if (input.grant) {
      const age = Date.now() - Date.parse(input.grant.created_at);
      if (!(age >= 0 && age <= APPROVAL_MAX_AGE_MS))
        return DENY('the approval is more than 24 hours old; ask the owner again');
    }
    return HOLD(`${need.shimId} needs the owner's approval before it runs`);
  },
});
