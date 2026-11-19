/**
 * Container side of the briefing path: ask the host for a briefing, wait up to a deadline, never block a turn on failure.
 *
 * The request goes out as a `brief_request` system message; the host calls the Seeker and answers with a system message
 * carrying the same request id, which the existing response lookup (the one the `ncl` client and shims use) finds.
 */
import { findCliResponse, markCompleted } from '../db/messages-in.js';
import { writeMessageOut } from '../db/messages-out.js';

export const BRIEF_DEADLINE_MS = 25_000;
const POLL_MS = 250;

export type BriefResult = { ok: true; text: string; ms: number } | { ok: false; reason: string; ms: number };

interface BriefAnswer {
  ok: boolean;
  markdown?: string;
  error?: { code: string; message: string };
}

export interface BriefClientDeps {
  send: (id: string, content: string) => Promise<unknown> | unknown;
  find: (requestId: string) => { id: string; content: string } | undefined | null;
  complete: (ids: string[]) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

const real: BriefClientDeps = {
  send: (id, content) => writeMessageOut({ id, kind: 'system', content }),
  find: (requestId) => findCliResponse(requestId) ?? undefined,
  complete: (ids) => markCompleted(ids),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
};

/** `turns` is the cue as the briefer should read it (see briefRequest in context.ts); `hint` is optional guidance. */
export async function requestBriefing(
  req: { turns: string; briefings?: string; hint?: string },
  opts: { deadlineMs?: number; signal?: AbortSignal; deps?: Partial<BriefClientDeps> } = {},
): Promise<BriefResult> {
  const d = { ...real, ...opts.deps };
  const t0 = d.now();
  const deadline = t0 + (opts.deadlineMs ?? BRIEF_DEADLINE_MS);
  const requestId = `brief-${t0}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await d.send(requestId, JSON.stringify({ action: 'brief_request', requestId, turns: req.turns, briefings: req.briefings ?? '', hint: req.hint }));
  } catch (err) {
    return { ok: false, reason: `could not send the request: ${err instanceof Error ? err.message : String(err)}`, ms: d.now() - t0 };
  }
  while (d.now() < deadline && !opts.signal?.aborted) {
    const row = d.find(requestId);
    if (row) {
      d.complete([row.id]);
      let a: BriefAnswer;
      try {
        a = JSON.parse(row.content) as BriefAnswer;
      } catch {
        return { ok: false, reason: 'unreadable answer from the host', ms: d.now() - t0 };
      }
      if (a.ok && typeof a.markdown === 'string' && a.markdown.trim()) return { ok: true, text: a.markdown, ms: d.now() - t0 };
      return { ok: false, reason: a.error ? `${a.error.code}: ${a.error.message}` : 'no briefing', ms: d.now() - t0 };
    }
    await d.sleep(POLL_MS);
  }
  return { ok: false, reason: opts.signal?.aborted ? 'aborted' : `no answer within ${Math.round((opts.deadlineMs ?? BRIEF_DEADLINE_MS) / 1000)}s`, ms: d.now() - t0 };
}
