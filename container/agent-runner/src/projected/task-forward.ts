/**
 * Container side of "a due task speaks in the conversation it was created in" (host side: src/modules/task-wake).
 *
 * Runs in the task session, before the pre-task scripts and before any model call. A due task row that names an origin
 * session (it was created by an agent in a chat), has no gate script and was not created `--isolated` is handed to the
 * host, which puts its prompt into the origin session as a turn. The task session spends no tokens on it. If the host
 * refuses or does not answer in time, the row is kept and the task runs here as it always did.
 */
import { findCliResponse, markCompleted } from '../db/messages-in.js';
import type { MessageInRow } from '../db/messages-in.js';
import { writeMessageOut } from '../db/messages-out.js';

export const FORWARD_DEADLINE_MS = 10_000;
const POLL_MS = 200;

export interface ForwardDeps {
  send: (id: string, content: string) => Promise<unknown> | unknown;
  find: (requestId: string) => { id: string; content: string } | undefined | null;
  complete: (ids: string[]) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: (msg: string) => void;
}

const real: ForwardDeps = {
  send: (id, content) => writeMessageOut({ id, kind: 'system', content }),
  find: (requestId) => findCliResponse(requestId) ?? undefined,
  complete: (ids) => markCompleted(ids),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
  log: (m) => console.error(`[task-forward] ${m}`),
};

interface TaskPayload {
  prompt?: unknown;
  script?: unknown;
  originSessionId?: unknown;
  isolated?: unknown;
  scriptOutput?: unknown;
}

/** The origin session to forward to, or null when this row runs here. */
export function forwardTarget(row: MessageInRow): { origin: string; prompt: string } | null {
  if (row.kind !== 'task') return null;
  let c: TaskPayload;
  try {
    c = JSON.parse(row.content) as TaskPayload;
  } catch {
    return null;
  }
  if (typeof c.originSessionId !== 'string' || !c.originSessionId) return null;
  if (typeof c.prompt !== 'string' || !c.prompt.trim()) return null;
  if (c.script || c.isolated === true || c.scriptOutput) return null; // a gated or isolated task runs here
  return { origin: c.originSessionId, prompt: c.prompt };
}

async function askHost(row: MessageInRow, t: { origin: string; prompt: string }, d: ForwardDeps): Promise<boolean> {
  const t0 = d.now();
  const requestId = `fwd-${row.id}-${t0.toString(36)}`.slice(0, 80);
  try {
    await d.send(
      requestId,
      JSON.stringify({
        action: 'task_forward',
        requestId,
        originSessionId: t.origin,
        rowId: row.id,
        seriesId: row.series_id ?? row.id,
        prompt: t.prompt,
      }),
    );
  } catch (e) {
    d.log(`could not send the request for ${row.id}: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
  while (d.now() < t0 + FORWARD_DEADLINE_MS) {
    const found = d.find(requestId);
    if (found) {
      d.complete([found.id]);
      try {
        const a = JSON.parse(found.content) as { ok?: boolean; error?: { code?: string } };
        if (a.ok) return true;
        d.log(`host refused ${row.id}: ${a.error?.code ?? 'unknown'}; running it here`);
      } catch {
        d.log(`unreadable answer for ${row.id}; running it here`);
      }
      return false;
    }
    await d.sleep(POLL_MS);
  }
  d.log(`no answer for ${row.id} within ${FORWARD_DEADLINE_MS}ms; running it here`);
  return false;
}

/** Split a batch: rows handed to the origin session (to be marked handled) and rows that stay. */
export async function forwardDueTasks(
  rows: MessageInRow[],
  deps: Partial<ForwardDeps> = {},
): Promise<{ keep: MessageInRow[]; forwarded: Array<{ id: string; reason: string }> }> {
  const d = { ...real, ...deps };
  const keep: MessageInRow[] = [];
  const forwarded: Array<{ id: string; reason: string }> = [];
  for (const row of rows) {
    const t = forwardTarget(row);
    if (t && (await askHost(row, t, d))) forwarded.push({ id: row.id, reason: 'forwarded to the origin conversation' });
    else keep.push(row);
  }
  return { keep, forwarded };
}
