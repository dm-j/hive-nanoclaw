/**
 * The literal tail of a projected session: the last N to 2N conversation turns, verbatim, anchored so that each render is
 * a strict superset of the previous one (the provider's prompt cache keeps hitting) until it is reset.
 *
 * Anchored growth: the window's first turn (the anchor) is held fixed across renders; the window grows N, N+, ... until it
 * reaches 2N turns, then resets forward to the last N. It also resets when the cache is cold (a cold fill pays for everything
 * sent, so send less) and when the anchor is gone. Only turns count toward N and 2N; briefing history entries ride along.
 */
import { localIsoOffset } from './time.js';

export interface Turn {
  id: string;
  /** ISO UTC. */
  ts: string;
  sender: string;
  text: string;
}

export interface BriefingEntry {
  id: string;
  ts: string;
  text: string;
}

/** What survives between renders. Persisted in the session's own state, never in the vault. */
export interface TailState {
  anchorId: string | null;
  /** Turns in the window the last time it was rendered. */
  count: number;
  /** ISO UTC of the last model call, for the cache guess when the router cannot answer. */
  lastCallAt: string | null;
}

export const EMPTY_STATE: TailState = { anchorId: null, count: 0, lastCallAt: null };

/** Hard bound on how much history one window will ever read, whatever N is. */
export const SAFETY_CAP = 500;

export const byTime = <T extends { ts: string; id: string }>(a: T, b: T): number =>
  a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

export type ResetReason = 'no-anchor' | 'cap' | 'cold';

export interface Selection {
  turns: Turn[];
  /** Why the window was reset, or null when it kept growing from its anchor. */
  reset: ResetReason | null;
}

export function selectTail(allTurns: Turn[], state: TailState, opts: { n: number; cache: 'live' | 'expired' }): Selection {
  const all = [...allTurns].sort(byTime).slice(-SAFETY_CAP);
  if (all.length === 0) return { turns: [], reset: state.anchorId === null ? null : 'no-anchor' };
  const anchor = state.anchorId === null ? -1 : all.findIndex((t) => t.id === state.anchorId);
  const reset: ResetReason | null = anchor < 0 ? 'no-anchor' : state.count >= 2 * opts.n ? 'cap' : opts.cache === 'expired' ? 'cold' : null;
  return { turns: reset ? all.slice(-opts.n) : all.slice(anchor), reset };
}

/** One turn as its own markdown blockquote: `> [local time] Sender:` then the text, every line quoted, blank lines a bare `>`. */
export function renderTurn(t: Turn, tz: string): string {
  return quote(`[${localIsoOffset(t.ts, tz)}] ${t.sender}:\n${t.text}`);
}

export function renderBriefingEntry(b: BriefingEntry, tz: string): string {
  return quote(`[${localIsoOffset(b.ts, tz)}] Briefing subagent:\n${b.text}`);
}

export const quote = (text: string): string =>
  text
    .split('\n')
    .map((l) => (l ? `> ${l}` : '>'))
    .join('\n');

/** Turns and briefing entries interleaved by time, as blockquotes separated by a blank line. */
export function renderTail(turns: Turn[], briefings: BriefingEntry[], tz: string): string {
  const entries = [
    ...turns.map((t) => ({ ts: t.ts, id: t.id, text: renderTurn(t, tz) })),
    ...briefings.map((b) => ({ ts: b.ts, id: b.id, text: renderBriefingEntry(b, tz) })),
  ].sort(byTime);
  return entries.map((e) => e.text).join('\n\n');
}

export interface Fit {
  turns: Turn[];
  briefings: BriefingEntry[];
  units: number;
  fits: boolean;
  droppedTurns: number;
  droppedBriefings: number;
}

/**
 * Cut until `measure(turns, briefings)` is within `maxUnits`: oldest turns first (never below `minTurns`), then the oldest
 * briefing history entries. The latest briefing (a separate block) and the new message are never touched here.
 */
export function fitToUnits(
  turns: Turn[],
  briefings: BriefingEntry[],
  maxUnits: number,
  measure: (turns: Turn[], briefings: BriefingEntry[]) => number,
  minTurns = 2,
): Fit {
  let t = [...turns].sort(byTime);
  let b = [...briefings].sort(byTime);
  let u = measure(t, b);
  let droppedTurns = 0;
  let droppedBriefings = 0;
  while (u > maxUnits && t.length > minTurns) {
    t = t.slice(1);
    droppedTurns++;
    u = measure(t, b);
  }
  while (u > maxUnits && b.length > 0) {
    b = b.slice(1);
    droppedBriefings++;
    u = measure(t, b);
  }
  return { turns: t, briefings: b, units: u, fits: u <= maxUnits, droppedTurns, droppedBriefings };
}
