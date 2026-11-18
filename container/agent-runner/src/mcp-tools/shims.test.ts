import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadManifestTools } from './shims.js';

const tool = (toolName: string, extra: Record<string, unknown> = {}) => ({
  toolName,
  shimId: toolName.replace('_', '/'),
  description: `does ${toolName}`,
  inputSchema: { type: 'object', properties: {} },
  timeoutMs: 30000,
  ...extra,
});

function manifest(tools: unknown[], version: number = 1): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shim-manifest-'));
  const file = path.join(dir, 'shim-manifest.json');
  fs.writeFileSync(file, JSON.stringify({ version, hash: 'x', tools }));
  return file;
}

describe('loadManifestTools', () => {
  test('returns tools sorted by name whatever order the file has', () => {
    const file = manifest([tool('weather_current'), tool('calendar_add'), tool('notes_read')]);
    expect(loadManifestTools(file).map((t) => t.toolName)).toEqual(['calendar_add', 'notes_read', 'weather_current']);
  });

  test('the same manifest gives the same list every time', () => {
    const file = manifest([tool('b_x'), tool('a_y')]);
    expect(JSON.stringify(loadManifestTools(file))).toBe(JSON.stringify(loadManifestTools(file)));
  });

  test('skips malformed, duplicate and badly named entries, keeps the rest', () => {
    const file = manifest([
      tool('ok_one'),
      tool('ok_one'),
      tool('Bad_Name'),
      tool('no_schema', { inputSchema: undefined }),
      tool('array_schema', { inputSchema: { type: 'array' } }),
      tool('bad_id', { shimId: '../x' }),
      tool('no_timeout', { timeoutMs: 'soon' }),
      null,
    ]);
    expect(loadManifestTools(file).map((t) => t.toolName)).toEqual(['ok_one']);
  });

  test('a missing, unreadable or wrong-version manifest means no tools', () => {
    expect(loadManifestTools('/nonexistent/shim-manifest.json')).toEqual([]);
    const bad = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'shim-manifest-')), 'm.json');
    fs.writeFileSync(bad, '{ nope');
    expect(loadManifestTools(bad)).toEqual([]);
    expect(loadManifestTools(manifest([tool('a_b')], 2))).toEqual([]);
  });
});
