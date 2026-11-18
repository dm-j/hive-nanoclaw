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
