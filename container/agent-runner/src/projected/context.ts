/**
 * Build the context of one projected-session turn: `<briefing>`, `<recent-turns>`, then the new message(s).
 * Decides how much tail to send from the cache state and the router's advice on the planned size. Deterministic for
 * identical inputs (nothing here reads the clock except through `now`).
 */
import { askCacheStatus, guessCache, type RouterAnswer } from './router.js';
import { fitToUnits, renderTail, selectTail, type BriefingEntry, type ResetReason, type TailState, type Turn } from './tail.js';
import { units as unitsOf } from './units.js';

export interface ContextInput {
  /** The system prompt and the JSON of the tools, as they will be sent (their units count toward the plan). */
  systemUnits: number;
  toolsUnits: number;
  /** The new message(s), already formatted for the model. */
  prompt: string;
  /** Completed turns of this conversation (not the pending batch). */
  turns: Turn[];
  /** Past briefings, oldest first, capped by the caller. */
  briefings: BriefingEntry[];
  /** The current briefing text, or ''. */
  latestBriefing: string;
  state: TailState;
  n: number;
  tz: string;
  now: Date;
  /** Ask the router about the planned size. Injected so tests need no network. */
  ask: (units: number) => Promise<RouterAnswer | null>;
  /** The provider's cache lifetime, for when the router cannot answer. */
  fallbackTtlMs: number;
  minTurns?: number;
}

export interface Decision {
  mode: 'reset' | 'grow' | 'empty';
  resetReason: ResetReason | null;
  cache: 'live' | 'expired';
  cacheSource: 'router' | 'guess';
  advice: 'ok' | 'cut' | 'none';
  adviceReason: string | null;
  droppedTurns: number;
  droppedBriefings: number;
  fits: boolean;
  tailTurns: number;
  units: number;
}

export interface ContextResult {
  text: string;
  state: TailState;
  decision: Decision;
}

export const compose = (latestBriefing: string, tail: string, prompt: string): string =>
  [latestBriefing ? `<briefing>\n${latestBriefing}\n</briefing>` : '', tail ? `<recent-turns>\n${tail}\n</recent-turns>` : '', prompt]
    .filter(Boolean)
    .join('\n');

export async function buildContext(i: ContextInput): Promise<ContextResult> {
  const fixed = i.systemUnits + i.toolsUnits;
  const measure = (turns: Turn[], briefings: BriefingEntry[]): number =>
    fixed + unitsOf(compose(i.latestBriefing, renderTail(turns, briefings, i.tz), i.prompt));

  // 1. Plan the request assuming a warm cache (the tail keeps growing from its anchor), and ask the router about it.
  let sel = selectTail(i.turns, i.state, { n: i.n, cache: 'live' });
  const planned = measure(sel.turns, i.briefings);
  const answer = await i.ask(planned);
  const cache = answer?.cache ?? guessCache(i.state.lastCallAt, i.fallbackTtlMs, i.now);

  // 2. Cold: a cold fill pays for everything, so send the smaller window.
  if (cache === 'expired' && sel.reset === null) sel = selectTail(i.turns, i.state, { n: i.n, cache: 'expired' });

  // 3. The router says the plan is too big (price cliff, cold-cut size): cut oldest turns, then older briefings.
  let turns = sel.turns;
  let briefings = i.briefings;
  let droppedTurns = 0;
  let droppedBriefings = 0;
  let fits = true;
  if (answer?.advice === 'cut' && answer.maxUnits !== undefined) {
    const f = fitToUnits(turns, briefings, answer.maxUnits, measure, i.minTurns ?? 2);
    turns = f.turns;
    briefings = f.briefings;
    droppedTurns = f.droppedTurns;
    droppedBriefings = f.droppedBriefings;
    fits = f.fits;
  }

  const tail = renderTail(turns, briefings, i.tz);
  const text = compose(i.latestBriefing, tail, i.prompt);
  return {
    text,
    state: { anchorId: turns[0]?.id ?? null, count: turns.length, lastCallAt: i.now.toISOString() },
    decision: {
      mode: turns.length === 0 ? 'empty' : sel.reset ? 'reset' : 'grow',
      resetReason: sel.reset,
      cache,
      cacheSource: answer ? 'router' : 'guess',
      advice: answer?.advice ?? 'none',
      adviceReason: answer?.reason ?? null,
      droppedTurns,
      droppedBriefings,
      fits,
      tailTurns: turns.length,
      units: measure(turns, briefings),
    },
  };
}

/** The injected `ask` for production: the router at `baseUrl`, this session, this model. */
export const routerAsk =
  (o: { baseUrl: string | undefined; sessionId: string | null | undefined; model: string | undefined }) =>
  (units: number): Promise<RouterAnswer | null> =>
    askCacheStatus({ ...o, units });
