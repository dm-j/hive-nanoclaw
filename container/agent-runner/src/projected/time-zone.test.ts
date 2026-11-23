import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadProjectedConfig } from './config.js';
import { buildContext, compose, type ContextInput } from './context.js';
import { hoursAheadOfHome, zoneNote } from './time.js';

const WINTER = new Date('2026-11-24T12:00:00Z');
const SUMMER = new Date('2026-07-01T12:00:00Z');

describe('zoneNote', () => {
  test('is empty at home and when the home zone is unknown, so the prompt stays byte-identical for everyone who is not travelling', () => {
    expect(zoneNote('America/Chicago', 'America/Chicago', WINTER)).toBe('');
    expect(zoneNote('America/Chicago', undefined, WINTER)).toBe('');
  });
  test('says current, home and the offset when away; DST-correct; half-hour zones', () => {
    expect(zoneNote('Europe/Lisbon', 'America/Chicago', WINTER)).toBe('<time-zone current="Europe/Lisbon" home="America/Chicago" ahead-of-home-hours="+6" />');
    expect(hoursAheadOfHome('Europe/Lisbon', 'America/Chicago', SUMMER)).toBe(6); // Lisbon is UTC+1 in summer, Chicago UTC-5
    expect(hoursAheadOfHome('America/Los_Angeles', 'America/Chicago', WINTER)).toBe(-2);
    expect(hoursAheadOfHome('Asia/Kolkata', 'America/Chicago', WINTER)).toBe(11.5);
  });
});

describe('compose', () => {
  test('puts the zone line between the recent turns and the new message, and changes nothing without one', () => {
    expect(compose('T', 'M')).toBe('<recent-turns>\nT\n</recent-turns>\nM');
    expect(compose('T', 'M', '<z/>')).toBe('<recent-turns>\nT\n</recent-turns>\n<z/>\nM');
    expect(compose('', 'M', '')).toBe('M');
  });
});

const base = (over: Partial<ContextInput> = {}): ContextInput => ({
  systemUnits: 10,
  toolsUnits: 5,
  prompt: '<message from="David">hello</message>',
  turns: [],
  briefings: [],
  newBriefing: null,
  retention: { mode: 'count', keep: 3 },
  state: { anchorId: null, count: 0, lastCallAt: null },
  n: 12,
  cueTurns: 5,
  tz: 'America/Chicago',
  now: WINTER,
  ask: async () => null,
  fallbackTtlMs: 180_000,
  ...over,
});

describe('buildContext with a home zone', () => {
  test('at home the text is exactly what it was without the feature', async () => {
    const without = await buildContext(base());
    const home = await buildContext(base({ homeTz: 'America/Chicago' }));
    expect(home.text).toBe(without.text);
  });
  test('away from home the prompt carries the zone line just before the new message', async () => {
    const away = await buildContext(base({ tz: 'Europe/Lisbon', homeTz: 'America/Chicago' }));
    expect(away.text).toContain('<time-zone current="Europe/Lisbon" home="America/Chicago" ahead-of-home-hours="+6" />\n<message from="David">hello</message>');
  });
});

describe('projected.json', () => {
  test('homeTimezone is read when present and absent in files from older hosts', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pj-'));
    const settings = { n: 12, cueTurns: 5, keep: 3, retention: 'window', ttlMs: 180000, briefDeadlineMs: 120000 };
    const write = (o: object) => {
      const f = path.join(dir, 'projected.json');
      fs.writeFileSync(f, JSON.stringify({ version: 1, settings, timezone: 'Europe/Lisbon', assistantName: 'Lumen', ...o }));
      return f;
    };
    expect(loadProjectedConfig(write({ homeTimezone: 'America/Chicago' }))?.homeTimezone).toBe('America/Chicago');
    expect(loadProjectedConfig(write({}))?.homeTimezone).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
