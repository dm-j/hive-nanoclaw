import { describe, expect, test } from 'bun:test';

import { briefRequest, buildContext, compose, type ContextInput } from './context.js';
import { askCacheStatus, guessCache, type RouterAnswer } from './router.js';
import { briefCue, coversCue, EMPTY_STATE, fitToUnits, quote, renderTail, renderTurn, selectBriefings, selectTail, type BriefingEntry, type TailState, type Turn } from './tail.js';
import { localIsoOffset } from './time.js';
import { units } from './units.js';

const T0 = Date.parse('2026-11-16T13:00:00Z');
const turn = (i: number, extra: Partial<Turn> = {}): Turn => ({
  id: `t${String(i).padStart(3, '0')}`,
  ts: new Date(T0 + i * 60_000).toISOString(),
  sender: i % 2 ? 'Lumen' : 'David',
  text: `message number ${i}`,
  ...extra,
});
const turns = (n: number): Turn[] => Array.from({ length: n }, (_, i) => turn(i + 1));
const briefing = (i: number): BriefingEntry => ({ id: `b${i}`, ts: new Date(T0 + i * 60_000 + 1000).toISOString(), text: `briefing ${i}` });

describe('time', () => {
  test('local time with its numeric offset, DST-correct', () => {
    expect(localIsoOffset('2026-11-16T13:15:00Z', 'America/Chicago')).toBe('2026-11-16T07:15:00-06:00');
    expect(localIsoOffset('2026-07-16T13:15:00Z', 'America/Chicago')).toBe('2026-07-16T08:15:00-05:00');
    expect(localIsoOffset('2026-11-16T13:15:00Z', 'Europe/Berlin')).toBe('2026-11-16T14:15:00+01:00');
    expect(localIsoOffset('2026-11-16T13:15:00Z', 'UTC')).toBe('2026-11-16T13:15:00+00:00');
    expect(() => localIsoOffset('nope', 'UTC')).toThrow();
  });
});

describe('rendering', () => {
  test('a turn is one blockquote with quoted lines and bare > for blank lines', () => {
    expect(quote('a\n\nb')).toBe('> a\n>\n> b');
    expect(renderTurn(turn(1, { text: 'line one\n\nline two' }), 'America/Chicago')).toBe(
      '> [2026-11-16T07:01:00-06:00] Lumen:\n> line one\n>\n> line two',
    );
  });
  test('turns and briefing history interleave by time', () => {
    const out = renderTail([turn(1), turn(3)], [briefing(2)], 'UTC');
    expect(out.split('\n\n').map((b) => b.split('\n')[0])).toEqual([
      '> [2026-11-16T13:01:00+00:00] Lumen:',
      '> [2026-11-16T13:02:01+00:00] Briefing subagent:',
      '> [2026-11-16T13:03:00+00:00] Lumen:',
    ]);
  });
});

describe('anchored tail', () => {
  const N = 4;
  test('first render takes the last N and anchors there', () => {
    const s = selectTail(turns(10), EMPTY_STATE, { n: N, cache: 'live' });
    expect(s.turns.map((t) => t.id)).toEqual(['t007', 't008', 't009', 't010']);
    expect(s.reset).toBe('no-anchor');
  });

  test('it grows from a fixed anchor: each render extends the previous one until 2N, then resets to the last N', () => {
    let state: TailState = EMPTY_STATE;
    let prev = '';
    const seen: Array<{ n: number; reset: string | null; extends: boolean }> = [];
    for (let have = 4; have <= 16; have += 2) {
      const sel = selectTail(turns(have), state, { n: N, cache: 'live' });
      const text = renderTail(sel.turns, [], 'UTC');
      seen.push({ n: sel.turns.length, reset: sel.reset, extends: text.startsWith(prev) });
      state = { anchorId: sel.turns[0].id, count: sel.turns.length, lastCallAt: null };
      prev = text;
    }
    // grows 4, 6, 8; at count 8 (= 2N) the next render resets to the last 4; then grows again
    expect(seen.map((s) => s.n)).toEqual([4, 6, 8, 4, 6, 8, 4]);
    expect(seen.map((s) => s.reset)).toEqual(['no-anchor', null, null, 'cap', null, null, 'cap']);
    // between resets every render is a strict extension of the previous (byte-stable prefix)
    expect(seen.map((s) => s.extends)).toEqual([true, true, true, false, true, true, false]);
  });

  test('a cold cache resets to the last N even mid-growth', () => {
    const state: TailState = { anchorId: 't001', count: 6, lastCallAt: null };
    expect(selectTail(turns(8), state, { n: N, cache: 'live' }).turns.length).toBe(8);
    const cold = selectTail(turns(8), state, { n: N, cache: 'expired' });
    expect(cold.turns.length).toBe(N);
    expect(cold.reset).toBe('cold');
  });

  test('an anchor that is gone resets; no turns gives an empty window', () => {
    expect(selectTail(turns(6), { anchorId: 'zzz', count: 3, lastCallAt: null }, { n: N, cache: 'live' }).reset).toBe('no-anchor');
    expect(selectTail([], EMPTY_STATE, { n: N, cache: 'live' })).toEqual({ turns: [], reset: null });
  });

  test('input order does not matter', () => {
    const a = selectTail(turns(9), EMPTY_STATE, { n: N, cache: 'live' });
    const b = selectTail([...turns(9)].reverse(), EMPTY_STATE, { n: N, cache: 'live' });
    expect(a).toEqual(b);
  });
});

describe('fit to the planned size', () => {
  const measure = (t: Turn[], b: BriefingEntry[]) => units(renderTail(t, b, 'UTC'));
  test('drops the oldest turns first and never below the minimum; briefings are protected by default', () => {
    const ts = turns(8);
    const bs = [briefing(1), briefing(2)];
    const full = measure(ts, bs);
    const f = fitToUnits(ts, bs, full - 5, measure, 2);
    expect(f.fits).toBe(true);
    expect(f.turns[0].id).toBe('t002');
    expect(f.droppedTurns).toBe(1);
    expect(f.droppedBriefings).toBe(0);
    const tight = fitToUnits(ts, bs, measure(ts.slice(-2), bs), measure, 2);
    expect(tight.turns.map((t) => t.id)).toEqual(['t007', 't008']);
    expect(tight.briefings).toHaveLength(2);
    expect(tight.fits).toBe(true);
  });
  test('when only briefings could be dropped, it reports not fitting instead of removing them', () => {
    const bs = [briefing(1), briefing(2)];
    const f = fitToUnits(turns(4), bs, 1, measure, 4);
    expect(f.fits).toBe(false);
    expect(f.briefings).toHaveLength(2);
  });
  test('briefings can be dropped on request, oldest first, keeping the protected newest', () => {
    const bs = [briefing(1), briefing(2), briefing(3)];
    const f = fitToUnits(turns(4), bs, measure(turns(4), [briefing(3)]), measure, 4, 1);
    expect(f.briefings.map((b) => b.id)).toEqual(['b3']);
    expect(f.fits).toBe(true);
  });
});

describe('what the responder must see (the briefer assumes it)', () => {
  const stored = [briefing(1), briefing(2), briefing(3), briefing(4), briefing(5)];
  const fresh = briefing(9);
  test('count mode shows the last keep stored briefings PLUS the new one: keep + 1, not keep', () => {
    const shown = selectBriefings(stored, fresh, turns(8), { mode: 'count', keep: 3 });
    expect(shown.map((b) => b.id)).toEqual(['b3', 'b4', 'b5', 'b9']);
  });
  test('with no new briefing it still shows everything the briefer was shown', () => {
    expect(selectBriefings(stored, null, turns(8), { mode: 'count', keep: 3 }).map((b) => b.id)).toEqual(['b3', 'b4', 'b5']);
  });
  test('the briefer cue is the last 5 turns and the last 3 stored briefings', () => {
    const cue = briefCue(turns(12), stored, { cueTurns: 5, keep: 3 });
    expect(cue.turns.map((t) => t.id)).toEqual(['t008', 't009', 't010', 't011', 't012']);
    expect(cue.briefings.map((b) => b.id)).toEqual(['b3', 'b4', 'b5']);
  });
  test('coversCue is true for the responder as built, false if the oldest briefing (or an old turn) is missing', () => {
    const cue = briefCue(turns(12), stored, { cueTurns: 5, keep: 3 });
    const shown = selectBriefings(stored, fresh, turns(12).slice(-12), { mode: 'count', keep: 3 });
    expect(coversCue(turns(12).slice(-12), shown, cue)).toBe(true);
    expect(coversCue(turns(12).slice(-12), shown.slice(1), cue)).toBe(false);
    expect(coversCue(turns(12).slice(-4), shown, cue)).toBe(false);
  });
  test('window mode keeps everything since the window start, and never fewer than keep', () => {
    const many = Array.from({ length: 8 }, (_, i) => briefing(i + 1));
    const shown = selectBriefings(many, null, turns(12).slice(-6), { mode: 'window', keep: 3 });
    expect(shown.map((b) => b.id)).toEqual(['b6', 'b7', 'b8']); // window starts at t007 (b6's time or later); the last 3 are always kept
    const wide = selectBriefings(many, null, turns(12), { mode: 'window', keep: 3 });
    expect(wide.length).toBeGreaterThanOrEqual(3);
  });
});

const answer = (a: Partial<RouterAnswer>): RouterAnswer => ({ cache: 'live', ...a });
const RETENTION = { mode: 'count', keep: 3 } as const;
function input(over: Partial<ContextInput> = {}): ContextInput {
  return {
    systemUnits: 100,
    toolsUnits: 50,
    prompt: '<message from="David">hello</message>',
    turns: turns(14),
    briefings: [briefing(10), briefing(11), briefing(12)],
    newBriefing: { id: 'bnew', ts: new Date(T0 + 15 * 60_000).toISOString(), text: 'Ginny: pathology check due [[Notes/Ginny]]' },
    retention: RETENTION,
    state: { anchorId: 't001', count: 8, lastCallAt: new Date(T0).toISOString() },
    n: 12,
    cueTurns: 5,
    tz: 'America/Chicago',
    now: new Date(T0 + 16 * 60_000),
    ask: async () => answer({ cache: 'live', advice: 'ok' }),
    fallbackTtlMs: 180_000,
    ...over,
  };
}

describe('buildContext', () => {
  test('warm and ok: keeps growing from the anchor; the new briefing is the last entry before the message, not a leading block', async () => {
    const r = await buildContext(input());
    expect(r.decision).toMatchObject({ mode: 'grow', cache: 'live', cacheSource: 'router', advice: 'ok', tailTurns: 14, briefingsShown: 4, coversCue: true, fits: true });
    expect(r.text.startsWith('<recent-turns>\n')).toBe(true);
    const newestAt = r.text.indexOf('pathology check due');
    expect(newestAt).toBeGreaterThan(r.text.indexOf('message number 14'));
    expect(newestAt).toBeLessThan(r.text.indexOf('<message from="David">'));
    expect(r.text.endsWith('<message from="David">hello</message>')).toBe(true);
    expect(r.state).toEqual({ anchorId: 't001', count: 14, lastCallAt: new Date(T0 + 16 * 60_000).toISOString() });
  });

  test('the responder shows the last 3 stored briefings plus the new one: 4', async () => {
    const r = await buildContext(input());
    expect((r.text.match(/Briefing subagent:/g) ?? []).length).toBe(4);
  });

  test('cold: resets to the last N, which still covers the briefer cue', async () => {
    const r = await buildContext(input({ ask: async () => answer({ cache: 'expired' }) }));
    expect(r.decision).toMatchObject({ mode: 'reset', resetReason: 'cold', cache: 'expired', tailTurns: 12, coversCue: true });
    expect(r.state.anchorId).toBe('t003');
  });

  test('over the size limit: cuts the oldest turns to fit, never below the briefer cue, never a briefing', async () => {
    const full = await buildContext(input());
    const r = await buildContext(input({ ask: async () => answer({ cache: 'live', advice: 'cut', reason: 'over-cliff', maxUnits: full.decision.units - 60 }) }));
    expect(r.decision.advice).toBe('cut');
    expect(r.decision.droppedTurns).toBeGreaterThan(0);
    expect(r.decision.droppedBriefings).toBe(0);
    expect(r.decision.briefingsShown).toBe(4);
    expect(r.decision.coversCue).toBe(true);
    expect(r.decision.tailTurns).toBeGreaterThanOrEqual(5);
    expect(r.state.anchorId).not.toBe('t001');
  });

  test('a cut that cannot fit without breaking the cue says so and keeps the cue', async () => {
    const r = await buildContext(input({ ask: async () => answer({ cache: 'live', advice: 'cut', maxUnits: 10 }) }));
    expect(r.decision.fits).toBe(false);
    expect(r.decision.tailTurns).toBe(5);
    expect(r.decision.coversCue).toBe(true);
  });

  test('a tail smaller than the briefer cue is a configuration error', async () => {
    await expect(buildContext(input({ n: 4, cueTurns: 5 }))).rejects.toThrow(/cue/);
  });

  test('the router cannot answer: a time guess decides, and it says so', async () => {
    const stale = await buildContext(input({ ask: async () => null }));
    expect(stale.decision).toMatchObject({ cache: 'expired', cacheSource: 'guess', mode: 'reset' });
    const fresh = await buildContext(input({ ask: async () => null, now: new Date(T0 + 60_000) }));
    expect(fresh.decision).toMatchObject({ cache: 'live', cacheSource: 'guess', mode: 'grow' });
    const never = await buildContext(input({ ask: async () => null, state: EMPTY_STATE }));
    expect(never.decision.cache).toBe('expired');
  });

  test('the plan sent to the router is the size of the request as assembled warm', async () => {
    let asked = 0;
    const r = await buildContext(input({ ask: async (u) => ((asked = u), answer({})) }));
    expect(asked).toBe(r.decision.units);
  });

  test('no history and no briefing: just the message; identical inputs give identical bytes', async () => {
    const bare = input({ turns: [], briefings: [], newBriefing: null, state: EMPTY_STATE });
    const a = await buildContext(bare);
    expect(a.text).toBe(bare.prompt);
    expect(a.decision.mode).toBe('empty');
    expect((await buildContext(input())).text).toBe((await buildContext(input())).text);
  });

  test('compose omits an empty tail', () => {
    expect(compose('', 'p')).toBe('p');
    expect(compose('t', 'p')).toBe('<recent-turns>\nt\n</recent-turns>\np');
  });
});

describe('what the briefer is handed', () => {
  test('the last 5 turns and last 3 briefings interleaved, then the new message', () => {
    const r = briefRequest({ turns: turns(12), briefings: [briefing(8), briefing(9), briefing(10), briefing(11)], newMessage: '> new message', cueTurns: 5, keep: 3, tz: 'UTC' });
    expect(r.briefings).toBe('');
    const heads = r.turns.split('\n\n').map((b) => b.split('\n')[0]);
    expect(heads.filter((h) => h.includes('Briefing subagent')).length).toBe(3);
    expect(heads.filter((h) => !h.includes('Briefing subagent') && h.startsWith('> [')).length).toBe(5);
    expect(r.turns.endsWith('> new message')).toBe(true);
    expect(r.turns.includes('message number 7\n')).toBe(false);
  });
});

describe('prompt-cache reuse between consecutive turns', () => {
  // Simulates a conversation: each turn the user and the agent add a turn, and the briefer adds a briefing before the user's turn
  // is answered. Measures how much of the previous request's text the next one starts with.
  async function simulate(mode: 'count' | 'window', exchanges: number) {
    const all: Turn[] = [];
    const stored: BriefingEntry[] = [];
    let state: TailState = EMPTY_STATE;
    let prev = '';
    const shared: number[] = [];
    for (let e = 1; e <= exchanges; e++) {
      const fresh: BriefingEntry = { id: `b${e}`, ts: new Date(T0 + e * 120_000 + 30_000).toISOString(), text: `briefing ${e}` };
      const r = await buildContext(input({ turns: all, briefings: stored, newBriefing: fresh, retention: { mode, keep: 3 }, state, now: new Date(T0 + e * 120_000 + 60_000), ask: async () => answer({}), prompt: `<message>user ${e}</message>` }));
      let k = 0;
      while (k < prev.length && k < r.text.length && prev[k] === r.text[k]) k++;
      if (e > 1) shared.push(prev.length ? k / prev.length : 0);
      prev = r.text;
      state = r.state;
      stored.push(fresh);
      all.push(turn(e * 2 - 1, { ts: new Date(T0 + e * 120_000).toISOString(), sender: 'David', text: `user ${e}` }), turn(e * 2, { ts: new Date(T0 + e * 120_000 + 90_000).toISOString(), sender: 'Lumen', text: `reply ${e}` }));
    }
    return shared;
  }

  test('with the window kept byte-stable, a growing window reuses its whole previous request; the count rule loses the part after the oldest briefing', async () => {
    const win = await simulate('window', 9);
    const cnt = await simulate('count', 9);
    const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
    // Not a pass/fail on exact numbers: the point is the ordering, which is what the choice between the modes costs.
    expect(mean(win)).toBeGreaterThanOrEqual(mean(cnt));
    expect(Math.min(...win)).toBeGreaterThan(0);
  });
});

describe('router client', () => {
  const fake = (body: unknown, status = 200): typeof fetch =>
    (async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
  const base = { baseUrl: 'http://prefixrouter:8787/', sessionId: 's1', model: 'role/conversational-agent', units: 1234 };

  test('reads the cache state and the plan advice', async () => {
    const a = await askCacheStatus({ ...base, fetchImpl: fake({ cache: 'live', probe: 'ttl', ageMs: 5, ttlMs: 180000, plan: { advice: 'cut', reason: 'over-cliff', maxUnits: 900, ratioSource: 'measured' } }) });
    expect(a).toMatchObject({ cache: 'live', advice: 'cut', reason: 'over-cliff', maxUnits: 900, ratioSource: 'measured', ttlMs: 180000 });
  });
  test('an older router with no plan still answers the cache state', async () => {
    expect(await askCacheStatus({ ...base, fetchImpl: fake({ cache: 'expired', probe: 'ttl' }) })).toMatchObject({ cache: 'expired', advice: undefined });
  });
  test('sends the session header and the planned units', async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const f = (async (url: string, init: RequestInit) => ((seen = { url, init }), new Response(JSON.stringify({ cache: 'live' })))) as unknown as typeof fetch;
    await askCacheStatus({ ...base, fetchImpl: f });
    expect(seen!.url).toBe('http://prefixrouter:8787/cache-status');
    expect((seen!.init.headers as Record<string, string>)['x-session-id']).toBe('s1');
    expect(JSON.parse(String(seen!.init.body))).toEqual({ model: 'role/conversational-agent', plan: { units: 1234 } });
  });
  test('any failure is unknown (null), never a guess', async () => {
    expect(await askCacheStatus({ ...base, fetchImpl: fake({}, 503) })).toBeNull();
    expect(await askCacheStatus({ ...base, fetchImpl: fake({ cache: 'maybe' }) })).toBeNull();
    expect(await askCacheStatus({ ...base, fetchImpl: (async () => { throw new Error('down'); }) as unknown as typeof fetch })).toBeNull();
    expect(await askCacheStatus({ ...base, sessionId: null })).toBeNull();
    expect(await askCacheStatus({ ...base, baseUrl: undefined })).toBeNull();
  });
  test('guessCache', () => {
    const now = new Date('2026-11-16T13:10:00Z');
    expect(guessCache(null, 180000, now)).toBe('expired');
    expect(guessCache('2026-11-16T13:06:00Z', 180000, now)).toBe('expired');
    expect(guessCache('2026-11-16T13:08:30Z', 180000, now)).toBe('live');
  });
});

describe('requestBriefing', () => {
  const mk = (answer: unknown | null, delayPolls = 0) => {
    const sent: any[] = [];
    let polls = 0;
    let t = 1000;
    const completed: string[][] = [];
    const deps = {
      send: (_id: string, c: string) => void sent.push(JSON.parse(c)),
      find: (rid: string) => (answer !== null && polls++ >= delayPolls ? { id: 'row1', content: JSON.stringify({ type: 'brief_response', requestId: rid, ...(answer as object) }) } : undefined),
      complete: (ids: string[]) => void completed.push(ids),
      sleep: async (ms: number) => void (t += ms),
      now: () => t,
    };
    return { deps, sent, completed };
  };
  test('sends one brief_request and returns the briefing text once the answer arrives', async () => {
    const { requestBriefing } = await import('./brief-client.js');
    const m = mk({ ok: true, markdown: 'B1' }, 3);
    const r = await requestBriefing({ turns: 'cue' }, { deps: m.deps });
    expect(r).toMatchObject({ ok: true, text: 'B1' });
    expect(m.sent).toHaveLength(1);
    expect(m.sent[0]).toMatchObject({ action: 'brief_request', turns: 'cue', briefings: '' });
    expect(m.completed).toEqual([['row1']]);
  });
  test('a host-side failure and a missing answer are results, not exceptions; the deadline is honoured', async () => {
    const { requestBriefing } = await import('./brief-client.js');
    const f = await requestBriefing({ turns: 'c' }, { deps: mk({ ok: false, error: { code: 'busy', message: 'too many' } }).deps });
    expect(f).toMatchObject({ ok: false, reason: 'busy: too many' });
    const m = mk(null);
    const none = await requestBriefing({ turns: 'c' }, { deadlineMs: 2000, deps: m.deps });
    expect(none.ok).toBe(false);
    expect(none.ms).toBeGreaterThanOrEqual(2000);
    expect(none.ms).toBeLessThan(2600);
  });
});

describe('ProjectedSession', () => {
  const settings = { n: 12, cueTurns: 5, keep: 3, retention: 'window' as const, ttlMs: 180000, briefDeadlineMs: 25000 };
  const row = (id: string, ts: string, text: string, sender = 'David') =>
    ({ id, seq: 1, kind: 'chat', timestamp: ts, status: 'pending', process_after: null, recurrence: null, series_id: null, tries: 0, trigger: 1, platform_id: 'p', channel_type: 'c', thread_id: null, content: JSON.stringify({ sender, text }), source_session_id: null, on_wake: 0 }) as any;
  const mk = (briefs: Array<string | null>) => {
    let store: any = null;
    const requests: any[] = [];
    const logs: string[] = [];
    let t = Date.parse('2026-11-18T10:00:00Z');
    const deps = {
      load: () => (store ? JSON.parse(JSON.stringify(store)) : null),
      save: (p: any) => void (store = JSON.parse(JSON.stringify(p))),
      brief: async (req: any) => {
        requests.push(req);
        const b = briefs.shift();
        return b ? { ok: true as const, text: b, ms: 5 } : { ok: false as const, reason: 'timeout: no briefing within 25s', ms: 25000 };
      },
      ask: async () => null,
      now: () => new Date((t += 60000)),
      log: (m: string) => void logs.push(m),
    };
    return { deps, requests, logs, store: () => store };
  };

  test('turn 1 has no tail; the briefer is asked with the new message; the turn is remembered', async () => {
    const { ProjectedSession } = await import('./session.js');
    const m = mk(['Chen: scan booked 3 Dec. [[Chen#^a1]]']);
    const s = new ProjectedSession({ settings, timezone: 'UTC', assistantName: 'Lumen' }, m.deps);
    s.noteInbound([row('m1', '2026-11-18T10:00:30Z', 'when is the scan?')]);
    const r = await s.prepare({ systemUnits: 100, toolsUnits: 50 });
    expect(m.requests[0].turns).toContain('when is the scan?');
    expect(r.text).toContain('when is the scan?');
    expect(r.decision.tailTurns).toBe(0);
    expect(m.store().turns.map((t: any) => t.id)).toEqual(['m1']);
    expect(m.store().briefings).toHaveLength(1);
    expect(m.logs[0]).toContain('projected turn:');
    expect(m.logs[0]).not.toContain('when is the scan'); // metadata only
  });

  test('turn 2: the tail holds turn 1 and the agent reply, oldest first, with the briefing interleaved; a failed briefing keeps the old ones', async () => {
    const { ProjectedSession } = await import('./session.js');
    const m = mk(['B1 text', null]);
    const s = new ProjectedSession({ settings, timezone: 'UTC', assistantName: 'Lumen' }, m.deps);
    s.noteInbound([row('m1', '2026-11-18T10:00:30Z', 'first question')]);
    await s.prepare({ systemUnits: 100, toolsUnits: 50 });
    s.noteOutbound({ id: 'o1', ts: '2026-11-18T10:01:30Z', sender: 'Lumen → David', text: 'first answer' });
    s.noteInbound([row('m2', '2026-11-18T10:05:00Z', 'second question')]);
    const r = await s.prepare({ systemUnits: 100, toolsUnits: 50 });
    const t = r.text;
    expect(t.indexOf('first question')).toBeLessThan(t.indexOf('B1 text'));
    expect(t.indexOf('B1 text')).toBeLessThan(t.indexOf('first answer'));
    expect(t.indexOf('first answer')).toBeLessThan(t.indexOf('second question'));
    expect(r.briefed?.ok).toBe(false);
    expect(m.store().briefings).toHaveLength(1);
    expect(r.decision.briefingsShown).toBe(1); // the stored one still shows
  });

  test('what is learnt after the context was built is kept on that turn and shown on later ones', async () => {
    const { ProjectedSession } = await import('./session.js');
    const m = mk(['B1', 'B2']);
    const s = new ProjectedSession({ settings, timezone: 'UTC', assistantName: 'Lumen' }, m.deps);
    s.annotate('[too early]'); // nothing prepared yet: nothing happens
    s.noteInbound([row('m1', '2026-11-18T10:00:30Z', 'look at this')]);
    const first = await s.prepare({ systemUnits: 100, toolsUnits: 50 });
    s.annotate('[picture img_a1b2c3 (8x8) came with this message.]');
    expect(first.text).not.toContain('img_a1b2c3'); // the arrival turn gets the full note from the provider instead
    s.noteOutbound({ id: 'o1', ts: '2026-11-18T10:01:30Z', sender: 'Lumen → David', text: 'nice' });
    s.noteInbound([row('m2', '2026-11-18T10:05:00Z', 'zoom in on the mug')]);
    const r = await s.prepare({ systemUnits: 100, toolsUnits: 50 });
    expect(r.text).toContain('img_a1b2c3');
    expect(m.store().turns.find((t: any) => t.id === 'm1').text).toContain('look at this');
    expect(m.store().turns.find((t: any) => t.id === 'm2').text).not.toContain('img_a1b2c3');
  });

  test('a prompt with no rows (a retry nudge) becomes a System turn; echo rows are not turns', async () => {
    const { ProjectedSession, turnFromRow } = await import('./session.js');
    const m = mk([null]);
    const s = new ProjectedSession({ settings, timezone: 'UTC', assistantName: 'Lumen' }, m.deps);
    const r = await s.prepare({ systemUnits: 1, toolsUnits: 1, fallbackText: 'please wrap your reply' });
    expect(r.text).toContain('System:');
    expect(r.text).toContain('please wrap your reply');
    expect(turnFromRow({ ...row('e1', '2026-11-18T10:00:00Z', 'x'), channel_type: 'session-echo' })).toBeNull();
    expect(turnFromRow(row('c1', '2026-11-18T10:00:00Z', 'hello'))).toMatchObject({ id: 'c1', sender: 'David', text: 'hello' });
  });
});
