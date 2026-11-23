/**
 * The impact of changing the owner's current time zone on the group's scheduled tasks (docs/time-zones.md in hive-infra). Pure: no database, no clock
 * but the one passed in. The report is what a good human assistant would work from before asking the boss how to handle things around a trip:
 *   standing events  (recurring tasks): when each is armed to fire next, when it WOULD fire if re-armed in the new zone, and whether either lands
 *                    in quiet hours for the owner
 *   upcoming events  (one-shot tasks in the next days): the instant stays; its local time in both zones, flagged when it lands in quiet hours
 */
import { CronExpressionParser } from 'cron-parser';

import { formatLocalStamp } from '../../timezone.js';

export const QUIET_START_HOUR = 23; // local hour from which the owner is not to be pinged
export const QUIET_END_HOUR = 7; // up to (not including) this local hour
export const HORIZON_DAYS = 14;

export interface LiveTask {
  seriesId: string;
  processAfter: string | null;
  recurrence: string | null;
  prompt: string;
  status: string;
}

export interface ImpactItem {
  series_id: string;
  kind: 'standing' | 'upcoming';
  status: string;
  schedule: string;
  what: string;
  armed_utc: string | null;
  armed_old_local: string | null;
  armed_new_local: string | null;
  /** Standing only: the next occurrence if the series were re-armed in the new zone. */
  rearm_utc?: string;
  rearm_new_local?: string;
  flags: string[];
  /** Standing only: a ready-to-run command that re-arms the series in the new zone (the owner chose "follow me"). */
  rearm_command?: string;
}

export const isQuietHour = (hour: number): boolean => hour >= QUIET_START_HOUR || hour < QUIET_END_HOUR;

/** Local hour (0-23) of an instant in a zone. */
export function localHour(date: Date, tz: string): number {
  return Number(formatLocalStamp(date, tz).slice(11, 13));
}

const clip = (s: string, n = 80): string => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

function nextOccurrence(recurrence: string, tz: string, from: Date): Date | null {
  try {
    return CronExpressionParser.parse(recurrence, { tz, currentDate: from }).next().toDate();
  } catch {
    return null;
  }
}

export function buildImpact(
  tasks: readonly LiveTask[],
  oldTz: string,
  newTz: string,
  now: Date,
  horizonDays: number = HORIZON_DAYS,
): ImpactItem[] {
  const horizon = now.getTime() + horizonDays * 24 * 3600 * 1000;
  const items: ImpactItem[] = [];
  for (const t of tasks) {
    const armed = t.processAfter ? new Date(t.processAfter) : null;
    const flags: string[] = [];
    const base = {
      series_id: t.seriesId,
      status: t.status,
      what: clip(t.prompt),
      armed_utc: armed ? armed.toISOString() : null,
      armed_old_local: armed ? formatLocalStamp(armed, oldTz) : null,
      armed_new_local: armed ? formatLocalStamp(armed, newTz) : null,
    };
    if (armed && isQuietHour(localHour(armed, newTz)))
      flags.push('armed time is in quiet hours (23:00-07:00) in the new zone');
    if (t.recurrence) {
      const rearm = nextOccurrence(t.recurrence, newTz, now);
      const item: ImpactItem = {
        ...base,
        kind: 'standing',
        schedule: `${t.recurrence} (cron, follows the owner's zone)`,
        flags,
      };
      if (rearm) {
        item.rearm_utc = rearm.toISOString();
        item.rearm_new_local = formatLocalStamp(rearm, newTz);
        item.rearm_command = `ncl tasks update --id ${t.seriesId} --process-after "${rearm.toISOString()}"`;
        if (armed && armed.getTime() !== rearm.getTime())
          flags.push('armed instant differs from the next occurrence in the new zone (re-arm to follow the owner)');
      }
      items.push(item);
    } else if (armed && armed.getTime() <= horizon) {
      items.push({ ...base, kind: 'upcoming', schedule: 'once (a fixed instant)', flags });
    }
  }
  return items.sort((a, b) => (a.armed_utc ?? '').localeCompare(b.armed_utc ?? ''));
}

/** Whole-hour difference of the new zone from the old one at `at` (positive = the new zone is ahead). */
export function hoursAhead(oldTz: string, newTz: string, at: Date): number {
  const wall = (tz: string): number => {
    const s = formatLocalStamp(at, tz);
    return Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10), +s.slice(11, 13), +s.slice(14, 16));
  };
  return (wall(newTz) - wall(oldTz)) / 3600000;
}

export function reviewInstructions(oldTz: string, newTz: string, ahead: number, items: readonly ImpactItem[]): string {
  const dir =
    ahead === 0
      ? 'the same offset as before'
      : `${Math.abs(ahead)} h ${ahead > 0 ? 'ahead of' : 'behind'} the previous zone`;
  const lines = [
    `The owner's current time zone is now ${newTz} (was ${oldTz}; ${dir}). Scheduled tasks use it from now on; your clock and the times you are shown follow it from your next wake.`,
  ];
  if (items.length === 0) {
    lines.push('There are no standing or upcoming events to review.');
    return lines.join(' ');
  }
  lines.push(
    'REVIEW BEFORE YOU CHANGE ANYTHING: ask the owner ONCE, in ONE grouped message, how to handle the standing events (recurring tasks) and upcoming events (one-shots) listed in `impact`. ' +
      'For each, offer: follow me (keep the same local time wherever I am), stay on home time, or leave as it is; offer shortcuts such as "all follow me" or "same as last trip". ' +
      'Ask about medication and similar routines the first time, always. Put the local times in the new zone and flag anything in quiet hours. ' +
      'Do not change a task until the owner answers. To make a recurring task follow the new zone now, run its `rearm_command`. ' +
      'If the owner has already told you how they want trips handled (check your memory), apply it, say what you did, and ask only about new or unclear items.',
  );
  return lines.join(' ');
}
