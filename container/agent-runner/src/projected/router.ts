/**
 * Ask PrefixRouter what to do about the request we plan to send (docs/nanoclaw-integration.md 3d in the vault tools repo).
 * `POST /cache-status` with the session header and `plan: {units}`. Any failure is "unknown" (null): a router that cannot be
 * reached is not a cache signal, and the caller falls back to a time guess.
 */
export interface RouterAnswer {
  cache: 'live' | 'expired';
  probe?: string;
  ageMs?: number | null;
  ttlMs?: number;
  advice?: 'ok' | 'cut';
  reason?: string | null;
  maxUnits?: number;
  headroomUnits?: number;
  ratioSource?: string;
}

export interface AskOptions {
  baseUrl: string | undefined;
  sessionId: string | null | undefined;
  model: string | undefined;
  units: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export async function askCacheStatus(o: AskOptions): Promise<RouterAnswer | null> {
  if (!o.baseUrl || !o.sessionId || !o.model) return null;
  try {
    const res = await (o.fetchImpl ?? fetch)(`${o.baseUrl.replace(/\/$/, '')}/cache-status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-id': o.sessionId },
      body: JSON.stringify({ model: o.model, plan: { units: o.units } }),
      signal: AbortSignal.timeout(o.timeoutMs ?? 2000),
    });
    if (!res.ok) return null;
    const j = (await res.json()) as { cache?: string; probe?: string; ageMs?: number | null; ttlMs?: number; plan?: Record<string, unknown> };
    if (j.cache !== 'live' && j.cache !== 'expired') return null;
    const p = j.plan ?? {};
    return {
      cache: j.cache,
      probe: j.probe,
      ageMs: j.ageMs,
      ttlMs: j.ttlMs,
      advice: p.advice === 'ok' || p.advice === 'cut' ? p.advice : undefined,
      reason: typeof p.reason === 'string' ? p.reason : null,
      maxUnits: typeof p.maxUnits === 'number' ? p.maxUnits : undefined,
      headroomUnits: typeof p.headroomUnits === 'number' ? p.headroomUnits : undefined,
      ratioSource: typeof p.ratioSource === 'string' ? p.ratioSource : undefined,
    };
  } catch {
    return null;
  }
}

/** Time guess for when the router cannot say: nothing sent yet, or older than the provider's cache lifetime, is cold. */
export function guessCache(lastCallAt: string | null, ttlMs: number, now: Date): 'live' | 'expired' {
  if (!lastCallAt) return 'expired';
  return now.getTime() - Date.parse(lastCallAt) > ttlMs ? 'expired' : 'live';
}
