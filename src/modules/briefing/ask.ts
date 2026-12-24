/**
 * Host side of `ask_vault`: an agent puts a question to the vault. The container asks the host (`vault_ask`), the host asks the
 * Seeker (`POST /v1/ask`: a cheap model searches and returns a cited answer, or says it found nothing) and passes the result back.
 *
 * Same gate as briefings and reads (projected groups only) plus a per-session rate limit. Read-only; never throws.
 */
import http from 'node:http';

import { log } from '../../log.js';
import { writeSessionMessage } from '../../session-manager.js';
import { getProjected } from '../projected/settings.js';
import type { Session } from '../../types.js';

export const ASK_DEADLINE_MS = 60_000;
export const MAX_QUESTION_CHARS = 4_000;
export const MAX_ASK_AS_CHARS = 200; // the Seeker's own limit
export const RATE = { perMinute: 10 };
const DETAILS = ['bullets', 'medium', 'high'];

export interface AskOutcome {
  ok: boolean;
  ms: number;
  found?: boolean;
  markdown?: string;
  error?: { code: string; message: string };
}

export interface AskInput {
  question: unknown;
  askAs?: unknown;
  detail?: unknown;
}

/** POST /v1/ask on the Seeker socket. `ask_as` is free text, passed on as given; left out, the Seeker uses the tenant owner. */
export async function callSeekerAsk(
  socketPath: string | undefined,
  input: AskInput,
  deadlineMs: number = ASK_DEADLINE_MS,
): Promise<AskOutcome> {
  const t0 = Date.now();
  const fail = (code: string, message: string): AskOutcome => ({
    ok: false,
    ms: Date.now() - t0,
    error: { code, message },
  });
  if (!socketPath) return fail('not-configured', 'no Seeker socket is configured on this host (HIVE_SEEKER_SOCKET)');
  const { question, askAs, detail } = input;
  if (typeof question !== 'string' || !question.trim() || question.length > MAX_QUESTION_CHARS)
    return fail('invalid-args', `question must be a non-empty string of at most ${MAX_QUESTION_CHARS} characters`);
  if (askAs !== undefined && (typeof askAs !== 'string' || askAs.length > MAX_ASK_AS_CHARS || /[\r\n]/.test(askAs)))
    return fail('invalid-args', `ask_as must be one line of at most ${MAX_ASK_AS_CHARS} characters`);
  if (detail !== undefined && !DETAILS.includes(detail as string))
    return fail('invalid-args', `detail must be one of ${DETAILS.join(', ')}`);
  const body = JSON.stringify({ question, ask_as: askAs, detail: detail ?? 'bullets' });

  return new Promise<AskOutcome>((resolve) => {
    let settled = false;
    const done = (o: AskOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(o);
    };
    const req = http.request(
      {
        socketPath,
        path: '/v1/ask',
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > 200_000) {
            req.destroy();
            done(fail('too-large', 'Seeker response too large'));
          } else chunks.push(c);
        });
        res.on('end', () => {
          let j: Record<string, unknown> = {};
          try {
            j = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            return done(fail('bad-response', `Seeker answered ${res.statusCode} with something that is not JSON`));
          }
          if (res.statusCode === 200 && j.ok === true && typeof j.found === 'boolean')
            return done({
              ok: true,
              ms: Date.now() - t0,
              found: j.found,
              markdown: typeof j.markdown === 'string' ? j.markdown : '',
            });
          const code = res.statusCode === 429 ? 'busy' : res.statusCode === 422 ? 'no-answer' : 'seeker-error';
          done(fail(code, String(j.error ?? `Seeker answered ${res.statusCode}`).slice(0, 300)));
        });
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      done(fail('timeout', `no answer within ${Math.round(deadlineMs / 1000)}s`));
    }, deadlineMs);
    req.on('error', (e) => done(fail('unavailable', `Seeker unreachable: ${e.message}`)));
    req.end(body);
  });
}

const recent = new Map<string, number[]>();
/** A sliding one-minute window per session. */
export function allowAsk(sessionId: string, now: number = Date.now()): boolean {
  const list = (recent.get(sessionId) ?? []).filter((t) => now - t < 60_000);
  const ok = list.length < RATE.perMinute;
  if (ok) list.push(now);
  recent.set(sessionId, list);
  if (recent.size > 500) for (const [k, v] of recent) if (v.every((t) => now - t >= 60_000)) recent.delete(k);
  return ok;
}

export async function handleVaultAsk(content: Record<string, unknown>, session: Session): Promise<void> {
  const requestId = content.requestId;
  if (typeof requestId !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(requestId)) {
    log.warn('vault_ask without a usable requestId', { sessionId: session.id });
    return;
  }
  const refuse = (code: string, message: string): AskOutcome => ({ ok: false, ms: 0, error: { code, message } });
  const projected = await getProjected(session.agent_group_id);
  const outcome: AskOutcome = !projected?.enabled
    ? refuse('forbidden', 'this agent group may not read the vault')
    : !allowAsk(session.id)
      ? refuse('rate-limited', `at most ${RATE.perMinute} questions a minute; wait a little`)
      : await callSeekerAsk(process.env.HIVE_SEEKER_SOCKET, {
          question: content.question,
          askAs: content.askAs,
          detail: content.detail,
        });
  // Metadata only: never the question, the asker or the answer.
  log.info('vault ask', {
    agentGroupId: session.agent_group_id,
    sessionId: session.id,
    ok: outcome.ok,
    found: outcome.found,
    ms: outcome.ms,
    code: outcome.error?.code,
  });
  await writeSessionMessage(session.agent_group_id, session.id, {
    id: `ask-resp-${requestId}`,
    kind: 'system',
    timestamp: new Date().toISOString(),
    content: JSON.stringify({ type: 'vault_ask_response', requestId, ...outcome }),
    trigger: false,
  });
}
