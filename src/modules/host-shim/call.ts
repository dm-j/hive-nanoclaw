/**
 * Host side of a shim call. The container writes a `shim_exec` system message; this runs the script and answers with a
 * system message the container finds by request id (the same lookup its `ncl` client uses, without its dispatcher).
 *
 * The grant is checked here, at call time, against the live grants, ceiling and pool, not against the manifest the
 * container was started with: a revoked shim stops working at once, even in a container that still lists it.
 */
import { log } from '../../log.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { writeSessionMessage } from '../../session-manager.js';
import type { Session } from '../../types.js';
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

export async function handleShimExec(content: Record<string, unknown>, session: Session): Promise<void> {
  const requestId = content.requestId;
  if (typeof requestId !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(requestId)) {
    log.warn('shim_exec without a usable requestId', { sessionId: session.id });
    return;
  }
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
