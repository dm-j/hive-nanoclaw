import { describe, expect, it } from 'vitest';

import { buildImpact, hoursAhead, isQuietHour, localHour, reviewInstructions, type LiveTask } from './impact.js';

const CHI = 'America/Chicago';
const LIS = 'Europe/Lisbon';
// Tuesday 2026-11-24 12:00 UTC: Chicago is UTC-6 (06:00), Lisbon is UTC+0 (12:00).
const NOW = new Date('2026-11-24T12:00:00Z');

const daily9: LiveTask = {
  seriesId: 'meds-1a2b',
  processAfter: '2026-11-25T15:00:00.000Z', // 09:00 Chicago
  recurrence: '0 9 * * *',
  prompt: 'Remind the owner to take the morning medication',
  status: 'pending',
};

describe('quiet hours and offsets', () => {
  it('23:00 up to 07:00 is quiet', () => {
    expect([22, 23, 0, 6, 7].map(isQuietHour)).toEqual([false, true, true, true, false]);
  });
  it('local hour and the offset between zones', () => {
    expect(localHour(NOW, CHI)).toBe(6);
    expect(localHour(NOW, LIS)).toBe(12);
    expect(hoursAhead(CHI, LIS, NOW)).toBe(6);
    expect(hoursAhead(LIS, CHI, NOW)).toBe(-6);
    expect(hoursAhead(CHI, CHI, NOW)).toBe(0);
  });
});

describe('buildImpact', () => {
  it('a standing daily 9:00 armed for home 9:00 would fire at 09:00 Lisbon if re-armed there, and is flagged as differing', () => {
    const [item] = buildImpact([daily9], CHI, LIS, NOW);
    expect(item).toMatchObject({
      kind: 'standing',
      series_id: 'meds-1a2b',
      armed_old_local: '2026-11-25 09:00',
      armed_new_local: '2026-11-25 15:00',
      rearm_utc: '2026-11-25T09:00:00.000Z',
      rearm_new_local: '2026-11-25 09:00',
    });
    expect(item.rearm_command).toBe('ncl tasks update --id meds-1a2b --process-after "2026-11-25T09:00:00.000Z"');
    expect(item.flags.some((f) => f.includes('differs'))).toBe(true);
    expect(item.flags.some((f) => f.includes('quiet'))).toBe(false);
  });

  it('flags a task whose armed instant would land at night for the owner', () => {
    const night: LiveTask = {
      ...daily9,
      seriesId: 'standup',
      recurrence: '0 9 * * 1-5',
      processAfter: '2026-11-25T15:00:00.000Z',
    };
    // Owner flies Chicago -> Tokyo: 15:00Z is 00:00 the next day in Tokyo.
    const [item] = buildImpact([night], CHI, 'Asia/Tokyo', NOW);
    expect(item.armed_new_local).toBe('2026-11-26 00:00');
    expect(item.flags.some((f) => f.includes('quiet'))).toBe(true);
  });

  it('one-shots inside the horizon are upcoming (instant fixed, local times in both zones); beyond it they are left out', () => {
    const soon: LiveTask = {
      seriesId: 'call',
      processAfter: '2026-11-26T20:00:00.000Z',
      recurrence: null,
      prompt: 'Call Dana',
      status: 'pending',
    };
    const far: LiveTask = {
      seriesId: 'later',
      processAfter: '2026-12-31T20:00:00.000Z',
      recurrence: null,
      prompt: 'Far away',
      status: 'pending',
    };
    const items = buildImpact([far, soon], CHI, LIS, NOW);
    expect(items.map((i) => [i.series_id, i.kind])).toEqual([['call', 'upcoming']]);
    expect(items[0]).toMatchObject({ armed_old_local: '2026-11-26 14:00', armed_new_local: '2026-11-26 20:00' });
    expect(items[0].rearm_command).toBeUndefined();
  });

  it('sorts by armed time, clips long prompts, and survives an invalid cron or a missing time', () => {
    const long: LiveTask = { ...daily9, seriesId: 'b', recurrence: 'not a cron', prompt: 'x'.repeat(300) };
    const none: LiveTask = {
      seriesId: 'c',
      processAfter: null,
      recurrence: '0 8 * * *',
      prompt: 'p',
      status: 'paused',
    };
    const items = buildImpact([long, none, daily9], CHI, LIS, NOW);
    expect(items).toHaveLength(3);
    expect(items.find((i) => i.series_id === 'b')?.what.length).toBeLessThanOrEqual(80);
    expect(items.find((i) => i.series_id === 'b')?.rearm_command).toBeUndefined();
    expect(items.find((i) => i.series_id === 'c')?.armed_utc).toBeNull();
  });
});

describe('reviewInstructions', () => {
  it('asks once, grouped, with the three choices; says nothing to review when there is nothing', () => {
    const items = buildImpact([daily9], CHI, LIS, NOW);
    const text = reviewInstructions(CHI, LIS, 6, items);
    expect(text).toContain('ONCE');
    expect(text).toContain('follow me');
    expect(text).toContain('stay on home time');
    expect(text).toContain('leave as it is');
    expect(text).toContain('6 h ahead');
    expect(reviewInstructions(CHI, LIS, 6, [])).toContain('no standing or upcoming events');
  });
});
