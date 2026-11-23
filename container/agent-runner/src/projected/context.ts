/**
 * Build the context of one projected-session turn: `<briefing>`, `<recent-turns>`, then the new message(s).
 * Decides how much tail to send from the cache state and the router's advice on the planned size. Deterministic for
 * identical inputs (nothing here reads the clock except through `now`).
 */
import { askCacheStatus, guessCache, type RouterAnswer } from './router.js';
import { zoneNote } from './time.js';
import {
  briefCue,
  coversCue,
  fitToUnits,
  renderTail,
  selectBriefings,
  selectTail,
  type BriefingEntry,
  type BriefingRetention,
  type ResetReason,
  type TailState,
  type Turn,
} from './tail.js';
import { units as unitsOf } from './units.js';

export interface ContextInput {
  /** The system prompt and the JSON of the tools, as they will be sent (their units count toward the plan). */
  systemUnits: number;
  toolsUnits: number;
  /** The new message(s), already formatted for the model. */
  prompt: string;
  /** Completed turns of this conversation (not the pending batch). */
  turns: Turn[];
  /** Stored briefings from earlier turns, oldest first. Not including this turn's. */
  briefings: BriefingEntry[];
  /** This turn's briefing, or null if the briefer produced nothing usable (the stored ones are still shown). */
  newBriefing: BriefingEntry | null;
  retention: BriefingRetention;
  state: TailState;
  /** Responder tail size: grows to 2n, resets to n. Must be at least `cueTurns`. */
  n: number;
  /** How many recent turns the briefer was handed as its cue (configurable, default 5). */
  cueTurns: number;
  tz: string;
  /** The zone the host runs in; when it differs from `tz` the prompt says so (see zoneNote). */
  homeTz?: string;
  now: Date;
  /** Ask the router about the planned size. Injected so tests need no network. */
  ask: (units: number) => Promise<RouterAnswer | null>;
  /** The provider's cache lifetime, for when the router cannot answer. */
  fallbackTtlMs: number;
  /** Never cut the tail below this many turns. Defaults to the cue size, so the responder always sees the briefer's cue. */
  minTurns?: number;
  /** How many of the newest briefings a size cut may never drop. Defaults to all of them. */
  protectedBriefings?: number;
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
  briefingsShown: number;
  /** The responder sees everything in the briefer's cue (turns and briefings). */
  coversCue: boolean;
  fits: boolean;
  tailTurns: number;
  units: number;
}

export interface ContextResult {
  text: string;
  state: TailState;
  decision: Decision;
}

export const compose = (tail: string, prompt: string, zone = ''): string =>
  [tail ? `<recent-turns>\n${tail}\n</recent-turns>` : '', zone, prompt].filter(Boolean).join('\n');

export async function buildContext(i: ContextInput): Promise<ContextResult> {
  if (i.n < i.cueTurns) throw new Error(`tail size ${i.n} is smaller than the briefer's cue (${i.cueTurns} turns): the responder would not see what the briefer did`);
  const fixed = i.systemUnits + i.toolsUnits;
  const minTurns = Math.max(i.minTurns ?? i.cueTurns, 2);
  const shownFor = (turns: Turn[]) => selectBriefings(i.briefings, i.newBriefing, turns, i.retention);
  const zone = zoneNote(i.tz, i.homeTz, i.now);
  const measure = (turns: Turn[], briefings: BriefingEntry[]): number => fixed + unitsOf(compose(renderTail(turns, briefings, i.tz), i.prompt, zone));

  // 1. Plan the request assuming a warm cache (the tail keeps growing from its anchor), and ask the router about it.
  let sel = selectTail(i.turns, i.state, { n: i.n, cache: 'live' });
  const planned = measure(sel.turns, shownFor(sel.turns));
  const answer = await i.ask(planned);
  const cache = answer?.cache ?? guessCache(i.state.lastCallAt, i.fallbackTtlMs, i.now);

  // 2. Cold: a cold fill pays for everything, so send the smaller window.
  if (cache === 'expired' && sel.reset === null) sel = selectTail(i.turns, i.state, { n: i.n, cache: 'expired' });

  // 3. The router says the plan is too big (price cliff, cold-cut size): cut the oldest turns, never below the cue.
  let turns = sel.turns;
  let briefings = shownFor(turns);
  let droppedTurns = 0;
  let droppedBriefings = 0;
  let fits = true;
  if (answer?.advice === 'cut' && answer.maxUnits !== undefined) {
    const f = fitToUnits(turns, briefings, answer.maxUnits, measure, minTurns, i.protectedBriefings);
    turns = f.turns;
    briefings = f.briefings;
    droppedTurns = f.droppedTurns;
    droppedBriefings = f.droppedBriefings;
    fits = f.fits;
  }

  const text = compose(renderTail(turns, briefings, i.tz), i.prompt, zone);
  const cue = briefCue(i.turns, i.briefings, { cueTurns: i.cueTurns, keep: i.retention.keep });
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
      briefingsShown: briefings.length,
      coversCue: coversCue(turns, briefings, cue),
      fits,
      tailTurns: turns.length,
      units: measure(turns, briefings),
    },
  };
}

/** What to send the Seeker as its cue for this turn's briefing: the interleaved recent timeline, and the new message last. */
export function briefRequest(i: {
  turns: Turn[];
  briefings: BriefingEntry[];
  newMessage: string;
  cueTurns: number;
  keep: number;
  tz: string;
}): { turns: string; briefings: string } {
  const cue = briefCue(i.turns, i.briefings, { cueTurns: i.cueTurns, keep: i.keep });
  const timeline = renderTail(cue.turns, cue.briefings, i.tz);
  return { turns: [timeline, i.newMessage].filter(Boolean).join('\n\n'), briefings: '' };
}

/** The injected `ask` for production: the router at `baseUrl`, this session, this model. */
export const routerAsk =
  (o: { baseUrl: string | undefined; sessionId: string | null | undefined; model: string | undefined }) =>
  (units: number): Promise<RouterAnswer | null> =>
    askCacheStatus({ ...o, units });
