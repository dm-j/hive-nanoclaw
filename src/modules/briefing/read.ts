/**
 * Host side of `read_wiki_path`: an agent follows a citation from a briefing to its source. The container has no path to the vault,
 * so (as for briefings) it asks the host (`wiki_read`), the host asks the Seeker's deterministic read (`GET /v1/read?link=`, no model)
 * and answers with the structured result. The container formats it for the model.
 *
 * Same gate as briefings (only projected groups, because which groups may read the vault is an operator decision) plus a per-session
 * rate limit. Read-only; never throws: every failure is an outcome.
 */
import http from 'node:http';

import { log } from '../../log.js';
import { writeSessionMessage } from '../../session-manager.js';
import { getProjected } from '../projected/settings.js';
import type { Session } from '../../types.js';

export const READ_DEADLINE_MS = 10_000;
export const MAX_PATH_CHARS = 500; // the Seeker's own limit on a link
export const RATE = { perMinute: 30 };

export interface ReadOutcome {
  ok: boolean;
  ms: number;
  path?: string;
  kind?: string;
  blockKind?: string;
  status?: string;
  notes?: string[];
  truncated?: boolean;
  text?: string;
  startLine?: number;
  endLine?: number;
  error?: { code: string; message: string };
}

/** GET /v1/read on the Seeker socket. */
export async function callSeekerRead(
  socketPath: string | undefined,
  link: unknown,
  deadlineMs: number = READ_DEADLINE_MS,
): Promise<ReadOutcome> {
  const t0 = Date.now();
  const fail = (code: string, message: string): ReadOutcome => ({
    ok: false,
    ms: Date.now() - t0,
    error: { code, message },
  });
  if (!socketPath) return fail('not-configured', 'no Seeker socket is configured on this host (HIVE_SEEKER_SOCKET)');
  if (typeof link !== 'string' || !link.trim() || link.length > MAX_PATH_CHARS)
    return fail('invalid-args', `path must be a non-empty string of at most ${MAX_PATH_CHARS} characters`);
  return new Promise<ReadOutcome>((resolve) => {
    let settled = false;
    const done = (o: ReadOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(o);
    };
    const req = http.request(
      { socketPath, path: `/v1/read?link=${encodeURIComponent(link)}`, method: 'GET' },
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
          if (res.statusCode === 200 && j.ok === true && typeof j.text === 'string') {
            return done({
              ok: true,
              ms: Date.now() - t0,
              path: String(j.path ?? ''),
              kind: String(j.kind ?? ''),
              ...(typeof j.blockKind === 'string' ? { blockKind: j.blockKind } : {}),
              status: String(j.status ?? ''),
              notes: Array.isArray(j.notes)
                ? j.notes.filter((n): n is string => typeof n === 'string').slice(0, 10)
                : [],
              truncated: j.truncated === true,
              text: j.text,
              ...(Number.isInteger(j.startLine) ? { startLine: j.startLine as number } : {}),
              ...(Number.isInteger(j.endLine) ? { endLine: j.endLine as number } : {}),
            });
          }
          done(
            fail(
              res.statusCode === 404 ? 'not-found' : 'seeker-error',
              String(j.error ?? `Seeker answered ${res.statusCode}`).slice(0, 300),
            ),
          );
        });
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      done(fail('timeout', `no answer within ${Math.round(deadlineMs / 1000)}s`));
    }, deadlineMs);
    req.on('error', (e) => done(fail('unavailable', `Seeker unreachable: ${e.message}`)));
    req.end();
  });
}

const recent = new Map<string, number[]>();
/** A sliding one-minute window per session. */
export function allow(sessionId: string, now: number = Date.now()): boolean {
  const list = (recent.get(sessionId) ?? []).filter((t) => now - t < 60_000);
  if (list.length >= RATE.perMinute) {
    recent.set(sessionId, list);
    return false;
  }
  list.push(now);
  recent.set(sessionId, list);
  if (recent.size > 500) for (const [k, v] of recent) if (v.every((t) => now - t >= 60_000)) recent.delete(k);
  return true;
}

export async function handleWikiRead(content: Record<string, unknown>, session: Session): Promise<void> {
  const requestId = content.requestId;
  if (typeof requestId !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(requestId)) {
    log.warn('wiki_read without a usable requestId', { sessionId: session.id });
    return;
  }
  const projected = await getProjected(session.agent_group_id);
  const outcome: ReadOutcome = !projected?.enabled
    ? { ok: false, ms: 0, error: { code: 'forbidden', message: 'this agent group may not read the vault' } }
    : !allow(session.id)
      ? {
          ok: false,
          ms: 0,
          error: { code: 'rate-limited', message: `at most ${RATE.perMinute} reads a minute; wait a little` },
        }
      : await callSeekerRead(process.env.HIVE_SEEKER_SOCKET, content.path);
  // Metadata only: never the path asked for or the text read (names and content can be sensitive).
  log.info('wiki read', {
    agentGroupId: session.agent_group_id,
    sessionId: session.id,
    ok: outcome.ok,
    ms: outcome.ms,
    code: outcome.error?.code,
  });
  await writeSessionMessage(session.agent_group_id, session.id, {
    id: `wiki-resp-${requestId}`,
    kind: 'system',
    timestamp: new Date().toISOString(),
    content: JSON.stringify({ type: 'wiki_read_response', requestId, ...outcome }),
    trigger: false,
  });
}
