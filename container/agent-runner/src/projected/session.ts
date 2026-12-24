/**
 * One projected session's per-turn logic: turn the rows that arrived into turns, ask for a briefing (with a deadline),
 * build the context (tail + briefings + new message) with the assembler, and remember what the next turn needs.
 * Everything outside the process (the briefing request, the router, the clock, storage) is injected.
 *
 * State lives in the session's own key-value state (the mailbox), so it survives restarts and belongs to this
 * conversation alone. Briefings are derived: they are kept here and never written to the vault or a transcript.
 */
import type { MessageInRow } from '../db/messages-in.js';
import { isSessionEcho } from '../formatter.js';
import type { BriefResult } from './brief-client.js';
import { buildContext, briefRequest, type Decision } from './context.js';
import type { RouterAnswer } from './router.js';
import { EMPTY_STATE, renderTurn, SAFETY_CAP, byTime, type BriefingEntry, type TailState, type Turn } from './tail.js';

export interface ProjectedSettings {
  n: number;
  cueTurns: number;
  keep: number;
  retention: 'count' | 'window';
  ttlMs: number;
  briefDeadlineMs: number;
}

export interface Persisted {
  turns: Turn[];
  briefings: BriefingEntry[];
  tail: TailState;
}

export const BRIEFING_STORE_CAP = 24;
const MAX_TURN_CHARS = 20_000;

export interface SessionDeps {
  load(): Persisted | null;
  save(p: Persisted): void;
  brief(req: { turns: string; briefings: string }, opts: { deadlineMs: number }): Promise<BriefResult>;
  ask(units: number): Promise<RouterAnswer | null>;
  now(): Date;
  log(msg: string): void;
}

const clip = (s: string): string => (s.length > MAX_TURN_CHARS ? `${s.slice(0, MAX_TURN_CHARS)}\n[cut: ${s.length - MAX_TURN_CHARS} more characters]` : s);

/** A row the agent was sent, as a turn. Cross-session echoes are ambient context, not conversation: they are not turns. */
export function turnFromRow(row: MessageInRow): Turn | null {
  if (isSessionEcho(row)) return null;
  let c: any = {};
  try {
    c = JSON.parse(row.content);
  } catch {
    /* plain text content */
  }
  const chat = row.kind === 'chat' || row.kind === 'chat-sdk';
  const sender = chat ? String(c.sender || c.author?.fullName || c.author?.userName || 'Unknown') : 'System';
  const text = String(c.text ?? c.prompt ?? c.message ?? (typeof c === 'object' ? '' : row.content));
  if (!text.trim()) return null;
  return { id: row.id, ts: row.timestamp, sender, text: clip(text) };
}

export class ProjectedSession {
  private pending: Turn[] = [];
  private lastPrepared: string | null = null;

  constructor(
    private readonly cfg: { settings: ProjectedSettings; timezone: string; homeTimezone?: string; assistantName: string },
    private readonly deps: SessionDeps,
  ) {}

  noteInbound(rows: MessageInRow[]): void {
    for (const r of rows) {
      const t = turnFromRow(r);
      if (t && !this.pending.some((p) => p.id === t.id)) this.pending.push(t);
    }
  }

  /** What the agent said (called as it is queued for delivery). Goes into the stored turns at once. */
  noteOutbound(turn: Turn): void {
    const p = this.deps.load() ?? { turns: [], briefings: [], tail: EMPTY_STATE };
    if (p.turns.some((t) => t.id === turn.id)) return;
    p.turns = [...p.turns, { ...turn, text: clip(turn.text) }].sort(byTime).slice(-SAFETY_CAP);
    this.deps.save(p);
  }

  /**
   * Add text to the newest turn of the context just prepared: something learnt after `prepare` that later turns must still know, such as
   * the ids of pictures that came with the message. The prompt already built is unaffected.
   */
  annotate(text: string): void {
    const p = this.deps.load();
    const turn = p?.turns.find((t) => t.id === this.lastPrepared);
    if (!p || !turn || !text) return;
    turn.text = clip(`${turn.text}\n${text}`);
    this.deps.save(p);
  }

  hasPending(): boolean {
    return this.pending.length > 0;
  }

  /** Build this turn's context. `fallbackText` stands in when nothing structured was noted (a retry nudge, say). */
  async prepare(o: { systemUnits: number; toolsUnits: number; fallbackText?: string }): Promise<{ text: string; decision: Decision; briefed: BriefResult | null }> {
    const { settings: s, timezone: tz } = this.cfg;
    const now = this.deps.now();
    let pending = this.pending;
    this.pending = [];
    if (pending.length === 0 && o.fallbackText) pending = [{ id: `system-${now.getTime()}`, ts: now.toISOString(), sender: 'System', text: clip(o.fallbackText) }];
    const stored = this.deps.load() ?? { turns: [], briefings: [], tail: EMPTY_STATE };
    const newMessage = pending.map((t) => renderTurn(t, tz)).join('\n\n');

    // Briefing with a deadline: a slow, failed or empty briefing never blocks the turn; the stored briefings still show.
    const req = briefRequest({ turns: stored.turns, briefings: stored.briefings, newMessage, cueTurns: s.cueTurns, keep: s.keep, tz });
    const briefed = await this.deps.brief(req, { deadlineMs: s.briefDeadlineMs });
    const newBriefing: BriefingEntry | null = briefed.ok ? { id: `briefing-${now.getTime()}`, ts: now.toISOString(), text: briefed.text } : null;

    const ctx = await buildContext({
      systemUnits: o.systemUnits,
      toolsUnits: o.toolsUnits,
      prompt: newMessage,
      homeTz: this.cfg.homeTimezone,
      turns: stored.turns,
      briefings: stored.briefings,
      newBriefing,
      retention: { mode: s.retention, keep: s.keep },
      state: stored.tail,
      n: s.n,
      cueTurns: s.cueTurns,
      tz,
      now,
      ask: this.deps.ask,
      fallbackTtlMs: s.ttlMs,
    });

    this.lastPrepared = pending.at(-1)?.id ?? null;
    this.deps.save({
      turns: [...stored.turns, ...pending].sort(byTime).slice(-SAFETY_CAP),
      briefings: newBriefing ? [...stored.briefings, newBriefing].slice(-BRIEFING_STORE_CAP) : stored.briefings,
      tail: ctx.state,
    });
    const d = ctx.decision;
    // Metadata only: never the conversation or the briefing.
    this.deps.log(
      `projected turn: mode=${d.mode} reset=${d.resetReason ?? '-'} cache=${d.cache}(${d.cacheSource}) advice=${d.advice} tail=${d.tailTurns} briefings=${d.briefingsShown} ` +
        `dropped=${d.droppedTurns}/${d.droppedBriefings} coversCue=${d.coversCue} fits=${d.fits} units=${d.units} brief=${briefed.ok ? `ok ${briefed.ms}ms` : `none (${briefed.reason})`}`,
    );
    return { text: ctx.text, decision: d, briefed };
  }
}
