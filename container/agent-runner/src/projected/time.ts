/** `2026-11-16T07:15:00-06:00`: local time in `tz` with its numeric UTC offset (UTC is `+00:00`). Deterministic and DST-correct. */
export function localIsoOffset(utcIso: string, tz: string): string {
  const d = new Date(utcIso);
  if (Number.isNaN(d.getTime())) throw new Error(`invalid timestamp: ${utcIso}`);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'longOffset',
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const off = get('timeZoneName').replace('GMT', '');
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}:${get('second')}${off === '' ? '+00:00' : off}`;
}

/** Hours the zone `tz` is ahead of `homeTz` at `at` (negative = behind), DST-correct; half-hour zones give .5. */
export function hoursAheadOfHome(tz: string, homeTz: string, at: Date): number {
  const wall = (z: string): number => {
    const t = localIsoOffset(at.toISOString(), z).slice(0, 16);
    return Date.UTC(+t.slice(0, 4), +t.slice(5, 7) - 1, +t.slice(8, 10), +t.slice(11, 13), +t.slice(14, 16));
  };
  return (wall(tz) - wall(homeTz)) / 3_600_000;
}

/**
 * One line that tells the agent the owner is away from the zone the server runs in, or '' when they are not (the prompt is then byte-identical to
 * what it always was, which keeps the prompt cache warm for everyone who is not travelling).
 */
export function zoneNote(tz: string, homeTz: string | undefined, at: Date): string {
  if (!homeTz || homeTz === tz) return '';
  const h = hoursAheadOfHome(tz, homeTz, at);
  return `<time-zone current="${tz}" home="${homeTz}" ahead-of-home-hours="${h > 0 ? '+' : ''}${h}" />`;
}
