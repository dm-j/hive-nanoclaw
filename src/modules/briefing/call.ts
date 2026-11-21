/**
 * Host side of a briefing request. A projected session asks "what should the responder know that it has not been shown?";
 * the Seeker (the vault service, reached over its unix socket) answers with a cited briefing. The host is the only party
 * with access to the socket: the agent's container has no network path to the vault service.
 *
 * Failure is normal and quiet: a slow or unavailable Seeker yields an answer with `ok: false`, and the session carries on
 * with the briefings it already has (stale-while-revalidate). Nothing here blocks a turn.
 */
import http from 'node:http';

import { log } from '../../log.js';
import { writeSessionMessage } from '../../session-manager.js';
import { getProjected } from '../projected/settings.js';
import type { Session } from '../../types.js';

export const DEFAULT_DEADLINE_MS = 25_000;
export const MAX_CONTEXT_CHARS = 120_000; // the Seeker's own limit (LIMITS.contextChars)

export interface BriefOutcome {
  ok: boolean;
  markdown?: string;
  ms: number;
  error?: { code: string; message: string };
}

export interface BriefInput {
  turns: unknown;
  briefings?: unknown;
  hint?: unknown;
}

/** POST /v1/brief on the Seeker socket. Never throws: every failure is an outcome. */
export async function callSeeker(
  socketPath: string | undefined,
  input: BriefInput,
  deadlineMs: number = DEFAULT_DEADLINE_MS,
): Promise<BriefOutcome> {
  const t0 = Date.now();
  const fail = (code: string, message: string): BriefOutcome => ({
    ok: false,
    ms: Date.now() - t0,
    error: { code, message },
  });
  if (!socketPath) return fail('not-configured', 'no Seeker socket is configured on this host (HIVE_SEEKER_SOCKET)');
  if (typeof input.turns !== 'string' || input.turns.trim() === '')
    return fail('invalid-args', 'turns must be a non-empty string');
  if (input.briefings !== undefined && typeof input.briefings !== 'string')
    return fail('invalid-args', 'briefings must be a string');
  if (input.hint !== undefined && typeof input.hint !== 'string') return fail('invalid-args', 'hint must be a string');
  if (
    input.turns.length +
      ((input.briefings as string | undefined) ?? '').length +
      ((input.hint as string | undefined) ?? '').length >
    MAX_CONTEXT_CHARS
  )
    return fail('too-large', `context exceeds ${MAX_CONTEXT_CHARS} characters`);
  const body = JSON.stringify({ turns: input.turns, briefings: input.briefings ?? '', hint: input.hint });

  return new Promise<BriefOutcome>((resolve) => {
    let settled = false;
    const done = (o: BriefOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(o);
    };
    const req = http.request(
      {
        socketPath,
        path: '/v1/brief',
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > 1_000_000) {
            req.destroy();
            done(fail('too-large', 'Seeker response too large'));
          } else chunks.push(c);
        });
        res.on('end', () => {
          let json: { ok?: boolean; markdown?: string; error?: string } = {};
          try {
            json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            return done(fail('bad-response', `Seeker answered ${res.statusCode} with something that is not JSON`));
          }
          if (res.statusCode === 200 && json.ok && typeof json.markdown === 'string' && json.markdown.trim())
            return done({ ok: true, markdown: json.markdown, ms: Date.now() - t0 });
          const code = res.statusCode === 429 ? 'busy' : res.statusCode === 422 ? 'no-briefing' : 'seeker-error';
          done(fail(code, String(json.error ?? `Seeker answered ${res.statusCode}`).slice(0, 300)));
        });
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      done(fail('timeout', `no briefing within ${Math.round(deadlineMs / 1000)}s`));
    }, deadlineMs);
    req.on('error', (e) => done(fail('unavailable', `Seeker unreachable: ${e.message}`)));
    req.end(body);
  });
}

export async function handleBriefRequest(content: Record<string, unknown>, session: Session): Promise<void> {
  const requestId = content.requestId;
  if (typeof requestId !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(requestId)) {
    log.warn('brief_request without a usable requestId', { sessionId: session.id });
    return;
  }
  // Only projected sessions may ask: the briefer reads the vault, so which groups may use it is an operator decision.
  const projected = await getProjected(session.agent_group_id);
  const outcome: BriefOutcome = !projected?.enabled
    ? { ok: false, ms: 0, error: { code: 'forbidden', message: 'this agent group is not a projected session' } }
    : await callSeeker(
        process.env.HIVE_SEEKER_SOCKET,
        { turns: content.turns, briefings: content.briefings, hint: content.hint },
        projected.settings.briefDeadlineMs,
      );
  // Metadata only: never the conversation or the briefing.
  log.info('briefing', {
    agentGroupId: session.agent_group_id,
    sessionId: session.id,
    ok: outcome.ok,
    ms: outcome.ms,
    code: outcome.error?.code,
  });
  await writeSessionMessage(session.agent_group_id, session.id, {
    id: `brief-resp-${requestId}`,
    kind: 'system',
    timestamp: new Date().toISOString(),
    content: JSON.stringify({ type: 'brief_response', requestId, ...outcome }),
    trigger: false,
  });
}
