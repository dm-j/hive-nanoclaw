import { describe, expect, test } from 'bun:test';

import { buildContext, compose, type ContextInput } from './context.js';
import { askCacheStatus, guessCache, type RouterAnswer } from './router.js';
import { EMPTY_STATE, fitToUnits, quote, renderTail, renderTurn, selectTail, type BriefingEntry, type TailState, type Turn } from './tail.js';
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
  test('drops the oldest turns first, never below the minimum, then old briefings', () => {
    const ts = turns(8);
    const bs = [briefing(1), briefing(2)];
    const full = measure(ts, bs);
    const f = fitToUnits(ts, bs, full - 5, measure, 2);
    expect(f.fits).toBe(true);
    expect(f.turns[0].id).toBe('t002');
    expect(f.droppedTurns).toBe(1);
    expect(f.droppedBriefings).toBe(0);
    const tight = fitToUnits(ts, bs, measure(ts.slice(-2), []), measure, 2);
    expect(tight.turns.map((t) => t.id)).toEqual(['t007', 't008']);
    expect(tight.briefings).toEqual([]);
    expect(tight.fits).toBe(true);
  });
  test('reports when it cannot fit', () => {
    expect(fitToUnits(turns(4), [], 1, measure, 2).fits).toBe(false);
  });
});

const answer = (a: Partial<RouterAnswer>): RouterAnswer => ({ cache: 'live', ...a });
function input(over: Partial<ContextInput> = {}): ContextInput {
  return {
    systemUnits: 100,
    toolsUnits: 50,
    prompt: '<message from="David">hello</message>',
    turns: turns(8),
    briefings: [briefing(3)],
    latestBriefing: 'Ginny: pathology check due [[Notes/Ginny]]',
    state: { anchorId: 't001', count: 6, lastCallAt: new Date(T0).toISOString() },
    n: 4,
    tz: 'America/Chicago',
    now: new Date(T0 + 10 * 60_000),
    ask: async () => answer({ cache: 'live', advice: 'ok' }),
    fallbackTtlMs: 180_000,
    ...over,
  };
}

describe('buildContext', () => {
  test('warm and ok: keeps growing from the anchor; the text is briefing, recent turns, then the message', async () => {
    const r = await buildContext(input());
    expect(r.decision).toMatchObject({ mode: 'grow', cache: 'live', cacheSource: 'router', advice: 'ok', tailTurns: 8, fits: true });
    expect(r.text.startsWith('<briefing>\nGinny')).toBe(true);
    expect(r.text.indexOf('<recent-turns>')).toBeGreaterThan(r.text.indexOf('</briefing>'));
    expect(r.text.endsWith('<message from="David">hello</message>')).toBe(true);
    expect(r.state).toEqual({ anchorId: 't001', count: 8, lastCallAt: new Date(T0 + 10 * 60_000).toISOString() });
  });

  test('cold: resets to the last N', async () => {
    const r = await buildContext(input({ ask: async () => answer({ cache: 'expired' }) }));
    expect(r.decision).toMatchObject({ mode: 'reset', resetReason: 'cold', cache: 'expired', tailTurns: 4 });
    expect(r.state.anchorId).toBe('t005');
  });

  test('warm but over the size limit: cut the oldest turns to fit maxUnits, and the anchor moves with them', async () => {
    const full = await buildContext(input());
    const limit = full.decision.units - 20;
    const r = await buildContext(input({ ask: async () => answer({ cache: 'live', advice: 'cut', reason: 'over-cliff', maxUnits: limit }) }));
    expect(r.decision.advice).toBe('cut');
    expect(r.decision.adviceReason).toBe('over-cliff');
    expect(r.decision.droppedTurns).toBeGreaterThan(0);
    expect(r.decision.units).toBeLessThanOrEqual(limit);
    expect(r.decision.fits).toBe(true);
    expect(r.state.anchorId).not.toBe('t001');
    expect(r.text.includes('message number 1\n')).toBe(false);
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

  test('no briefing and no history: just the message; identical inputs give identical bytes', async () => {
    const bare = input({ turns: [], briefings: [], latestBriefing: '', state: EMPTY_STATE });
    const a = await buildContext(bare);
    expect(a.text).toBe(bare.prompt);
    expect(a.decision.mode).toBe('empty');
    expect((await buildContext(input())).text).toBe((await buildContext(input())).text);
  });

  test('compose omits empty parts', () => {
    expect(compose('', '', 'p')).toBe('p');
    expect(compose('b', '', 'p')).toBe('<briefing>\nb\n</briefing>\np');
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
