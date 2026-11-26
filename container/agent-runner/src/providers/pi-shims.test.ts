// The Pi provider offers the granted shims. Regression: for a long time `registeredToolsForPi()` returned only `ncl`, because nothing in the Pi
// path imported the module that registers shim tools (found 2026-11-26 with the inference capture of a real concierge).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let dir = '';
let tools: Array<{ name: string; description: string; parameters: unknown }> = [];

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-shims-'));
  const manifest = path.join(dir, 'shim-manifest.json');
  fs.writeFileSync(
    manifest,
    JSON.stringify({
      version: 1,
      tools: [
        {
          toolName: 'backup_now',
          shimId: 'backup/now',
          description: 'Use when the owner asks for a backup right now.',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          timeoutMs: 330000,
        },
        {
          toolName: 'notes_search',
          shimId: 'notes/search',
          description: 'Use when you need something the owner wrote down.',
          inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'What to look for.' } }, required: ['query'] },
          timeoutMs: 30000,
        },
      ],
    }),
  );
  process.env.NANOCLAW_SHIM_MANIFEST = manifest;
  const pi = await import('./pi.js');
  tools = pi.registeredToolsForPi() as typeof tools;
});

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('Pi tool list', () => {
  test('includes every granted shim, sorted by server then name, before ncl', () => {
    const names = tools.map((t) => t.name);
    expect(names).toEqual(['backup_now', 'notes_search', 'ncl']);
  });

  test('a shim tool carries its description and schema unchanged', () => {
    const t = tools.find((x) => x.name === 'backup_now');
    expect(t?.description).toBe('Use when the owner asks for a backup right now.');
    expect(t?.parameters).toEqual({ type: 'object', properties: {}, additionalProperties: false });
  });

  test('the core MCP tools are not added to Pi agents', () => {
    const names = tools.map((t) => t.name);
    for (const core of ['send_message', 'create_agent', 'install_packages', 'add_mcp_server']) expect(names).not.toContain(core);
  });
});
