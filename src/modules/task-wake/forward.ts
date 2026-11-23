/**
 * Task wake: a due task created from a chat is run in THAT conversation, not in the task's own empty session.
 *
 * The task session stays the scheduler and the bookkeeping (list, cancel, recurrence, run log are unchanged). When one of
 * its rows is due and names an origin session, the task session's container asks the host (`task_forward`) to put the
 * prompt into the origin session as an ordinary turn. The origin session then answers it with its own history (for a
 * projected session: its stored turns and a briefing) and its reply goes back through the conversation's normal route.
 *
 * Failure is quiet: any refusal is an answer with `ok: false`, and the task session runs the task itself as before.
 */
import { getSession, isTaskThread } from '../../db/sessions.js';
import { getMessagingGroup } from '../../db/messaging-groups.js';
import { log } from '../../log.js';
import { writeSessionMessage } from '../../session-manager.js';
import type { Session } from '../../types.js';

export const MAX_PROMPT_CHARS = 8000;
const SAFE_ID = /^[A-Za-z0-9._:@-]{1,120}$/;

export interface ForwardOutcome {
  ok: boolean;
  error?: { code: string; message: string };
}

const refuse = (code: string, message: string): ForwardOutcome => ({ ok: false, error: { code, message } });

export function turnText(seriesId: string, prompt: string): string {
  return (
    `[Scheduled task "${seriesId}", set earlier in this conversation, is due now. ` +
    `Carry out its instruction and answer here as you normally would.]\n${prompt}`
  );
}

/** Decide and perform the forward. Never throws. */
export async function forwardTask(content: Record<string, unknown>, from: Session): Promise<ForwardOutcome> {
  const { originSessionId, rowId, seriesId, prompt } = content;
  if (typeof originSessionId !== 'string' || !SAFE_ID.test(originSessionId))
    return refuse('invalid-args', 'originSessionId');
  if (typeof rowId !== 'string' || !SAFE_ID.test(rowId)) return refuse('invalid-args', 'rowId');
  if (typeof seriesId !== 'string' || !SAFE_ID.test(seriesId)) return refuse('invalid-args', 'seriesId');
  if (typeof prompt !== 'string' || !prompt.trim()) return refuse('invalid-args', 'prompt must be non-empty');
  if (prompt.length > MAX_PROMPT_CHARS) return refuse('too-large', `prompt is over ${MAX_PROMPT_CHARS} characters`);
  // Only a task session may ask: the request names a conversation to speak into.
  if (!isTaskThread(from.thread_id)) return refuse('forbidden', 'only a task session may forward a task');

  const origin = await getSession(originSessionId);
  if (!origin) return refuse('origin-gone', 'the origin session no longer exists');
  if (origin.agent_group_id !== from.agent_group_id)
    return refuse('forbidden', 'the origin belongs to another agent group');
  if (origin.status !== 'active') return refuse('origin-closed', `the origin session is ${origin.status}`);
  if (isTaskThread(origin.thread_id) || !origin.messaging_group_id)
    return refuse('origin-not-chat', 'the origin is not a conversation');
  const mg = await getMessagingGroup(origin.messaging_group_id);
  if (!mg) return refuse('origin-not-chat', 'the origin conversation is not wired');

  try {
    await writeSessionMessage(origin.agent_group_id, origin.id, {
      id: `task-fire-${rowId}`,
      kind: 'chat',
      timestamp: new Date().toISOString(),
      channelType: mg.channel_type,
      platformId: mg.platform_id,
      threadId: origin.thread_id,
      content: JSON.stringify({ text: turnText(seriesId, prompt), sender: 'Scheduler', senderId: 'scheduler' }),
      trigger: true,
    });
  } catch (e) {
    // The same row forwarded twice (a retry after a lost answer) has the same id: that is "already done".
    if (/UNIQUE|constraint/i.test(String((e as Error)?.message))) return { ok: true };
    return refuse('write-failed', String((e as Error)?.message ?? e).slice(0, 200));
  }
  return { ok: true };
}

export async function handleTaskForward(content: Record<string, unknown>, session: Session): Promise<void> {
  const requestId = content.requestId;
  if (typeof requestId !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(requestId)) {
    log.warn('task_forward without a usable requestId', { sessionId: session.id });
    return;
  }
  const outcome = await forwardTask(content, session);
  // Metadata only: never the prompt.
  log.info('task forward', {
    sessionId: session.id,
    origin: content.originSessionId,
    ok: outcome.ok,
    code: outcome.error?.code,
  });
  await writeSessionMessage(session.agent_group_id, session.id, {
    id: `task-fwd-resp-${requestId}`,
    kind: 'system',
    timestamp: new Date().toISOString(),
    content: JSON.stringify({ type: 'task_forward_response', requestId, ...outcome }),
    trigger: false,
  });
}
