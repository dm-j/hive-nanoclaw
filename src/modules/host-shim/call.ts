/**
 * Host side of a shim call. The container writes a `shim_exec` system message; this runs the script and answers with a
 * system message the container finds by request id (the same lookup its `ncl` client uses, without its dispatcher).
 *
 * The grant is checked here, at call time, against the live grants, ceiling and pool, not against the manifest the
 * container was started with: a revoked shim stops working at once, even in a container that still lists it.
 */
import { quoteForCard } from '../../card-text.js';
import { log } from '../../log.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { writeSessionMessage } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { notifyAgent, requestApproval } from '../approvals/index.js';
import { approvalNeed } from './guard.js';
import { helpFor } from './manifest.js';
import { SHIM_ID_RE } from './pool.js';
import { resolveForGroup } from './resolve.js';
import { MAX_ARGS_BYTES, runScript, shimEnv } from './run.js';

export interface ShimCallOutcome {
  ok: boolean;
  data?: { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; truncated: boolean };
  error?: { code: string; message: string };
}

export async function callShim(agentGroupId: string, shimId: unknown, argsJson: unknown): Promise<ShimCallOutcome> {
  const deny = (code: string, message: string): ShimCallOutcome => ({ ok: false, error: { code, message } });
  if (typeof shimId !== 'string' || !SHIM_ID_RE.test(shimId)) return deny('invalid-args', 'invalid shim id');
  const args = typeof argsJson === 'string' ? argsJson : '{}';
  if (Buffer.byteLength(args) > MAX_ARGS_BYTES) return deny('invalid-args', `arguments exceed ${MAX_ARGS_BYTES} bytes`);
  try {
    const parsed: unknown = JSON.parse(args);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
  } catch {
    return deny('invalid-args', 'arguments must be a JSON object');
  }
  const group = await getAgentGroup(agentGroupId);
  if (!group) return deny('forbidden', 'unknown agent group');
  const r = await resolveForGroup(group);
  const shim = r.active.find((s) => s.id === shimId);
  if (!shim) return deny('forbidden', `shim "${shimId}" is not granted to this agent`);
  const { help } = await helpFor(shim, r.root, r.stateDir);
  const res = await runScript(shim.abs, [args], {
    env: shimEnv(r.stateDir, {
      ...shim.env,
      NANOCLAW_AGENT_GROUP_ID: agentGroupId,
    }),
    cwd: r.stateDir,
    timeoutMs: help.timeoutMs,
    stdin: args,
  });
  return {
    ok: true,
    data: {
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      timedOut: res.timedOut,
      truncated: res.truncated,
    },
  };
}

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;
const NOTIFY_MAX_CHARS = 20_000;

/** An answer the container finds by request id (the same lookup its `ncl` client uses). */
async function answerRequest(session: Session, requestId: string, outcome: ShimCallOutcome): Promise<void> {
  if (content.replay === true) {
    // The approved replay: the original request was already answered ("pending"), so the result comes as a message.
    const d = outcome.data;
    const body = !outcome.ok
      ? `could not run: ${outcome.error?.message}`
      : d && d.exitCode === 0 && !d.timedOut
        ? d.stdout.trim() || '(no output)'
        : `failed (exit ${d?.exitCode}${d?.timedOut ? ', timed out' : ''}): ${(d?.stderr || d?.stdout || '').trim().slice(-2000)}`;
    await notifyAgent(
      session,
      `The owner approved and ${String(content.shimId)} was run. Result:\n${body.slice(0, NOTIFY_MAX_CHARS)}`,
    );
    return;
  }
  await answerRequest(session, requestId, outcome);
}

/** Validation before the guard: a malformed call is answered, never held. False = stop (already answered or logged). */
export async function precheckShimExec(content: Record<string, unknown>, session: Session): Promise<boolean> {
  const requestId = content.requestId;
  if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) {
    log.warn('shim_exec without a usable requestId', { sessionId: session.id });
    return false;
  }
  return true;
}

/**
 * The call needs the owner's approval: answer the waiting tool at once (nothing has run), then raise the card. The card shows
 * the shim and the arguments IN FULL (a card too long to show whole is refused, never trimmed). On approval the same call is
 * replayed (`replay: true`): it runs and its result reaches the agent as a message, because the original request is answered.
 */
export async function requestShimHold(content: Record<string, unknown>, session: Session): Promise<void> {
  const requestId = content.requestId as string;
  const shimId = content.shimId as string;
  const args = typeof content.args === 'string' ? content.args : '{}';
  await answerRequest(session, requestId, {
    ok: false,
    error: {
      code: 'approval-pending',
      message:
        'This needs the owner\'s approval. A card has been sent to them and NOTHING has run. Tell the owner you are waiting for their answer; ' +
        'you will be told the result. Do not call this again.',
    },
  });
  const need = await approvalNeed(session.agent_group_id, shimId);
  const group = await getAgentGroup(session.agent_group_id);
  if (!need || !group) return;
  let shown = args;
  try {
    shown = JSON.stringify(JSON.parse(args), null, 2);
  } catch {
    /* shown as received */
  }
  const what = need.summary || need.help.description;
  await requestApproval({
    session,
    agentName: group.name,
    action: 'shim_exec',
    payload: { shimId, args, requestId, replay: true },
    title: `Approve: ${need.toolName}`,
    question:
      `Agent ${quoteForCard(group.name)} wants to run "${need.toolName}".\n${quoteForCard(what)}\n\nWith exactly these details:\n${quoteForCard(shown)}`,
  });
}

/** Tell the requester a held call was denied (an approval that went stale, or a guard failure). */
export async function onShimDeny(content: Record<string, unknown>, session: Session, reason: string): Promise<void> {
  if (content.replay === true) {
    await notifyAgent(session, `The approved request to run ${String(content.shimId)} was not run: ${reason}.`);
    return;
  }
  const requestId = content.requestId;
  if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) return;
  await answerRequest(session, requestId, { ok: false, error: { code: 'forbidden', message: reason } });
}

export async function handleShimExec(content: Record<string, unknown>, session: Session): Promise<void> {
  const requestId = content.requestId as string;
  const outcome = await callShim(session.agent_group_id, content.shimId, content.args);
  // Metadata only: never the arguments or the output.
  log.info('shim call', {
    agentGroupId: session.agent_group_id,
    sessionId: session.id,
    shimId: content.shimId,
    ok: outcome.ok,
    exitCode: outcome.data?.exitCode,
  });
  await writeSessionMessage(session.agent_group_id, session.id, {
    id: `shim-resp-${requestId}`,
    kind: 'system',
    timestamp: new Date().toISOString(),
    content: JSON.stringify({ type: 'shim_response', requestId, ...outcome }),
    trigger: false,
  });
}
