import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { registerTools } from '../mcp-tools/server.js';
import './pi.js';
import { createProvider } from './factory.js';
import { piEndpointFromEnv, registeredToolsForPi } from './pi.js';
import type { ProviderEvent } from './types.js';

type Scripted = { text: string } | { tool: string; input: Record<string, unknown> };
const script: Scripted[] = [];
const seen: { headers: http.IncomingHttpHeaders; body: any }[] = [];
let server: http.Server;
let baseUrl = '';
const toolCalls: Record<string, unknown>[] = [];

const sse = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

beforeAll(async () => {
  registerTools([
    {
      tool: { name: 'pi_test_echo', description: 'echo', inputSchema: { type: 'object', properties: { word: { type: 'string' } }, required: ['word'] } },
      handler: async (args) => {
        toolCalls.push(args);
        return { content: [{ type: 'text', text: `echo:${String(args.word)}` }] };
      },
    },
  ]);
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString() || '{}') });
      const next = script.shift() ?? { text: 'done' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sse('message_start', { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [], usage: { input_tokens: 5, output_tokens: 0 } } }));
      if ('text' in next) {
        res.write(sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
        res.write(sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: next.text } }));
      } else {
        res.write(sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu1', name: next.tool, input: {} } }));
        res.write(sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(next.input) } }));
      }
      res.write(sse('content_block_stop', { type: 'content_block_stop', index: 0 }));
      res.write(sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'text' in next ? 'end_turn' : 'tool_use' }, usage: { output_tokens: 1 } }));
      res.end(sse('message_stop', { type: 'message_stop' }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => server.close());

async function collect(q: ReturnType<ReturnType<typeof createProvider>['query']>, results: number): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  let n = 0;
  for await (const e of q.events) {
    out.push(e);
    if (e.type === 'result' && ++n >= results) q.end();
  }
  return out;
}

describe('pi provider', () => {
  const env = () => ({ NANOCLAW_PI_BASE_URL: baseUrl, NANOCLAW_SESSION_ID: 'sess-1', NANOCLAW_AGENT_GROUP_ID: 'grp-1' });

  test('sends the composed project document first in the system prompt', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-cwd-'));
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# Persona\nPERSONA-MARK\n');
    seen.length = 0;
    script.push({ text: 'ok' });
    await collect(createProvider('pi', { model: 'role/test', env: env() }).query({ prompt: 'hi', cwd: dir, systemContext: { instructions: 'RUNTIME-CTX' } }), 1);
    const sys = JSON.stringify(seen[0].body.system);
    expect(sys).toContain('PERSONA-MARK');
    expect(sys.indexOf('PERSONA-MARK')).toBeLessThan(sys.indexOf('RUNTIME-CTX'));
  });

  test('endpoint comes from the environment, with identity headers; no endpoint is an error', () => {
    expect(piEndpointFromEnv(env()).headers).toEqual({ 'x-session-id': 'sess-1', 'x-agent-group': 'grp-1' });
    expect(() => piEndpointFromEnv({})).toThrow(/NANOCLAW_PI_BASE_URL/);
  });

  test('registered tools are exposed with their schema and run through their own handler', async () => {
    const t = registeredToolsForPi().find((x: any) => x.name === 'pi_test_echo') as any;
    expect(t.parameters.properties.word.type).toBe('string');
    const r = await t.execute('id', { word: 'hi' });
    expect(r.content[0].text).toBe('echo:hi');
  });

  test('a turn: tool call, then text; the router sees identity headers, the system prompt and only registered tools', async () => {
    seen.length = 0;
    toolCalls.length = 0;
    script.push({ tool: 'pi_test_echo', input: { word: 'ping' } }, { text: 'all done' });
    const p = createProvider('pi', { model: 'role/test', env: env() });
    const events = await collect(p.query({ prompt: 'say hi', cwd: '/tmp', systemContext: { instructions: 'You are a test agent.' } }), 1);
    expect(toolCalls).toEqual([{ word: 'ping' }]);
    expect(events.find((e) => e.type === 'init')).toBeTruthy();
    expect(events.filter((e) => e.type === 'result')).toEqual([{ type: 'result', text: 'all done' }]);
    expect(events.some((e) => e.type === 'text' && e.text === 'all done')).toBe(true);
    expect(seen.length).toBe(2);
    expect(seen[0].headers['x-session-id']).toBe('sess-1');
    expect(seen[0].headers['x-agent-group']).toBe('grp-1');
    expect(JSON.stringify(seen[0].body.system)).toContain('You are a test agent.');
    expect(JSON.stringify(seen[0].body.system)).not.toContain('Projected session contract'); // only projected groups get it
    const names = (seen[0].body.tools ?? []).map((t: { name: string }) => t.name);
    expect(names).toContain('pi_test_echo');
    for (const builtin of ['bash', 'read', 'edit', 'write']) expect(names).not.toContain(builtin);
  });

  // A real 1x1 PNG: Pi decodes and re-encodes images before sending, so a fake body would be (rightly) dropped.
  const PNG_BYTES = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64');
  const imageBlocks = (body: any) => JSON.stringify(body.messages).match(/"type":"image"/g)?.length ?? 0;

  test('images: an image attachment reaches the model only when the model is declared to take images', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ws-'));
    fs.mkdirSync(path.join(ws, 'inbox'));
    fs.writeFileSync(path.join(ws, 'inbox', 'desk.png'), PNG_BYTES);
    const rows = [{ content: JSON.stringify({ text: 'look', attachments: [{ localPath: 'inbox/desk.png' }] }) }] as any;
    for (const [input, expected] of [[undefined, 0], ['text', 0], ['text,image', 1]] as const) {
      seen.length = 0;
      script.push({ text: 'ok' });
      const e = { ...env(), NANOCLAW_WORKSPACE_ROOT: ws, ...(input ? { NANOCLAW_PI_INPUT: input } : {}) };
      await collect(createProvider('pi', { model: 'role/test', env: e }).query({ prompt: '<message>look</message>', messages: rows, cwd: '/tmp' }), 1);
      expect(imageBlocks(seen[0].body)).toBe(expected);
    }
  });

  test('images: a large picture is scaled to fit 640 px (or the declared size) before the model sees it', async () => {
    const zlib = await import('node:zlib');
    const crc = (b: Buffer) => { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
    const chunk = (t: string, d: Buffer) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
    const W = 1600, H = 900;
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 2;
    const raw = Buffer.alloc((W * 3 + 1) * H, 0x80);
    for (let y = 0; y < H; y++) raw[y * (W * 3 + 1)] = 0;
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ws-'));
    fs.mkdirSync(path.join(ws, 'inbox'));
    fs.writeFileSync(path.join(ws, 'inbox', 'big.png'), png);
    const rows = [{ content: JSON.stringify({ text: 'look', attachments: [{ localPath: 'inbox/big.png' }] }) }] as any;
    for (const [maxPx, expected] of [[undefined, 640], ['320', 320]] as const) {
      seen.length = 0;
      script.push({ text: 'ok' });
      const e = { ...env(), NANOCLAW_WORKSPACE_ROOT: ws, NANOCLAW_PI_INPUT: 'text,image', ...(maxPx ? { NANOCLAW_PI_IMAGE_MAX_PX: maxPx } : {}) };
      await collect(createProvider('pi', { model: 'role/test', env: e }).query({ prompt: 'x', messages: rows, cwd: '/tmp' }), 1);
      const img = JSON.stringify(seen[0].body.messages).match(/"data":"([A-Za-z0-9+/=]+)"/)![1];
      const buf = Buffer.from(img, 'base64');
      const isJpeg = buf[0] === 0xff;
      let w = 0, h = 0;
      if (isJpeg) { for (let i = 2; i < buf.length; ) { if (buf[i] !== 0xff) { i++; continue; } const m = buf[i + 1]; if (m >= 0xc0 && m <= 0xc3) { h = buf.readUInt16BE(i + 5); w = buf.readUInt16BE(i + 7); break; } i += 2 + buf.readUInt16BE(i + 2); } }
      else { w = buf.readUInt32BE(16); h = buf.readUInt32BE(20); }
      expect(Math.max(w, h)).toBe(expected);
      expect(Math.round((w / h) * 100)).toBe(Math.round((1600 / 900) * 100)); // aspect ratio kept
    }
  });

  test('vision: an arriving picture is saved with a sidecar, described in the prompt, and look_at zooms into it', async () => {
    const { PhotonImage } = (await import('../vision/image-ops.js')).photon();
    const raw = new Uint8Array(300 * 200 * 4).fill(128);
    for (let i = 3; i < raw.length; i += 4) raw[i] = 255;
    const pi = new PhotonImage(raw, 300, 200);
    const png = Buffer.from(pi.get_bytes());
    pi.free();
    const detector = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => res.end(JSON.stringify({ detections: [{ label: 'Dog', conf: 0.9, box: [50, 40, 200, 160] }] })));
    });
    await new Promise<void>((r) => detector.listen(0, '127.0.0.1', r));
    const durl = `http://127.0.0.1:${(detector.address() as { port: number }).port}`;
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ws-'));
    fs.mkdirSync(path.join(ws, 'inbox'));
    fs.writeFileSync(path.join(ws, 'inbox', 'dog.png'), png);
    const store = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-store-'));
    const rows = [{ content: JSON.stringify({ text: 'look', attachments: [{ localPath: 'inbox/dog.png' }] }) }] as any;
    const e = { ...env(), NANOCLAW_WORKSPACE_ROOT: ws, NANOCLAW_PI_INPUT: 'text,image', NANOCLAW_VISION_DIR: store, NANOCLAW_VISION_DETECTOR_URL: durl };
    seen.length = 0;
    script.push({ text: 'ok' });
    await collect(createProvider('pi', { model: 'role/test', env: e }).query({ prompt: '<message>look</message>', messages: rows, cwd: '/tmp' }), 1);
    detector.close();
    const body = JSON.stringify(seen[0].body);
    const id = body.match(/\[image (img_[0-9a-f]{6}): 300x200/)![1];
    expect(body).toContain('dog1 (dog, 0.9) box 0.167,0.200,0.667,0.800');
    expect((seen[0].body.tools ?? []).map((t: { name: string }) => t.name)).toContain('look_at');
    expect(fs.readdirSync(store).sort()).toEqual([`${id}.json`, `${id}.png`]);
    const { visionFromEnv } = await import('../vision/pi-vision.js');
    const tool = registeredToolsForPi({ images: true, vision: visionFromEnv({ NANOCLAW_VISION_DIR: store }) }).find((t: any) => t.name === 'look_at') as any;
    const r = await tool.execute('x', { image: id, box: 'dog1' });
    expect(r.content[0].text).toContain(`${id}.dog1`);
    expect(r.content[1].type).toBe('image');
    await expect(tool.execute('x', { image: id, box: 'cat1' })).rejects.toThrow(/no detection cat1/);
    // images off, or no store: no look_at, nothing saved
    seen.length = 0;
    script.push({ text: 'ok' });
    await collect(createProvider('pi', { model: 'role/test', env: { ...e, NANOCLAW_VISION_DIR: '' } }).query({ prompt: 'x', messages: rows, cwd: '/tmp' }), 1);
    expect((seen[0].body.tools ?? []).map((t: { name: string }) => t.name)).not.toContain('look_at');
    expect(JSON.stringify(seen[0].body)).not.toContain('[image img_');
  });

  test('images: a tool result image goes back to the model on the next request (and is only named when images are off)', async () => {
    const { registerTools } = await import('../mcp-tools/server.js');
    registerTools([
      {
        tool: { name: 'pi_test_look', description: 'look', inputSchema: { type: 'object', properties: {} } },
        handler: async () => ({ content: [{ type: 'text', text: 'a frame' }, { type: 'image', data: PNG_BYTES.toString('base64'), mimeType: 'image/png' }] }),
      },
    ]);
    for (const [input, expected] of [[undefined, 0], ['text,image', 1]] as const) {
      seen.length = 0;
      script.push({ tool: 'pi_test_look', input: {} }, { text: 'I see it' });
      const e = { ...env(), ...(input ? { NANOCLAW_PI_INPUT: input } : {}) };
      await collect(createProvider('pi', { model: 'role/test', env: e }).query({ prompt: 'look', cwd: '/tmp' }), 1);
      expect(seen.length).toBe(2);
      expect(imageBlocks(seen[1].body)).toBe(expected);
      if (!expected) expect(JSON.stringify(seen[1].body.messages)).toContain('not configured for images');
    }
  });

  test('vision: when the granted shim vision/look_at is present it is the only look tool', async () => {
    const { visionFromEnv } = await import('../vision/pi-vision.js');
    const vision = visionFromEnv({ NANOCLAW_VISION_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'pi-store-')) });
    const names = (t: unknown[]) => t.map((x: any) => x.name);
    expect(names(registeredToolsForPi({ images: true, vision }))).toContain('look_at');
    registerTools([{ tool: { name: 'vision_look_at', description: 'shim', inputSchema: { type: 'object', properties: {} } }, handler: async () => ({ content: [] }) }]);
    const after = names(registeredToolsForPi({ images: true, vision }));
    expect(after).toContain('vision_look_at');
    expect(after).not.toContain('look_at');
  });

  test('a pushed follow-up becomes a second result in the same query', async () => {
    script.push({ text: 'one' }, { text: 'two' });
    const p = createProvider('pi', { model: 'role/test', env: env() });
    const q = p.query({ prompt: 'first', cwd: '/tmp' });
    const out: ProviderEvent[] = [];
    let pushed = false;
    for await (const e of q.events) {
      out.push(e);
      if (e.type === 'result' && !pushed) {
        pushed = true;
        q.push('second');
      } else if (e.type === 'result') q.end();
    }
    expect(out.filter((e) => e.type === 'result').map((e: any) => e.text)).toEqual(['one', 'two']);
  });

  test('a model error is reported as a failed turn, not a hang', async () => {
    const p = createProvider('pi', { model: 'role/test', env: { ...env(), NANOCLAW_PI_BASE_URL: 'http://127.0.0.1:1' } });
    const q = p.query({ prompt: 'x', cwd: '/tmp' });
    const out: ProviderEvent[] = [];
    for await (const e of q.events) {
      out.push(e);
      if (e.type === 'result') q.end();
    }
    expect(out.some((e) => e.type === 'result' && e.isError)).toBe(true);
  });

  test('debug capture is off by default and, when on, records exactly what the model was sent and what it said', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-tap-'));
    // off: nothing written
    script.push({ text: 'quiet' });
    await collect(createProvider('pi', { model: 'role/test', env: env() }).query({ prompt: 'p0', cwd: '/tmp' }), 1);
    expect(fs.readdirSync(dir)).toEqual([]);
    // on
    seen.length = 0;
    script.push({ text: 'recorded' });
    await collect(createProvider('pi', { model: 'role/test', env: { ...env(), NANOCLAW_DEBUG_INFERENCE_DIR: dir } }).query({ prompt: 'secret-prompt-text', cwd: '/tmp', systemContext: { instructions: 'SYS' } }), 1);
    const files = fs.readdirSync(dir).sort();
    expect(files).toEqual(['000001-request.json', '000001-response.json']);
    const req = JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8'));
    const res = JSON.parse(fs.readFileSync(path.join(dir, files[1]), 'utf8'));
    expect(req.payload).toEqual(seen[0].body); // byte-for-byte what the router received
    expect(JSON.stringify(req.payload)).toContain('secret-prompt-text');
    expect(JSON.stringify(res.message)).toContain('recorded');
    // Windows has no POSIX file modes (it reports 0o666 or 0o444), so the mode is only asserted elsewhere.
    if (process.platform !== 'win32') expect(fs.statSync(path.join(dir, files[0])).mode & 0o777).toBe(0o600);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('Pi never sends its own cache-warming requests', async () => {
    const { SettingsManager } = await import('@earendil-works/pi-coding-agent');
    expect(SettingsManager.inMemory({}).getCacheWarmingMode()).not.toBe('off'); // the default we are overriding
    // and the provider passes 'off' (guarded by this source assertion, since the session's manager is internal)
    expect(fs.readFileSync(path.join(import.meta.dir, 'pi.ts'), 'utf8')).toContain("cacheWarming: 'off'");
  });

  test('projected: every turn is a fresh Pi session whose one user message is tail + briefing + the new message', async () => {
    const { PiProvider } = await import('./pi.js');
    const cfgFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pi-proj-')), 'projected.json');
    fs.writeFileSync(cfgFile, JSON.stringify({ version: 1, timezone: 'UTC', assistantName: 'Lumen', settings: { n: 12, cueTurns: 5, keep: 3, retention: 'window', ttlMs: 180000, briefDeadlineMs: 5000 } }));
    process.env.NANOCLAW_PROJECTED_CONFIG = cfgFile;
    let store: any = null;
    const briefs = ['BRIEFING-ONE'];
    const p = new PiProvider(
      { model: 'role/test', env: env() },
      {
        load: () => (store ? JSON.parse(JSON.stringify(store)) : null),
        save: (x) => void (store = JSON.parse(JSON.stringify(x))),
        brief: async () => (briefs.length ? { ok: true as const, text: briefs.shift()!, ms: 1 } : { ok: false as const, reason: 'none', ms: 1 }),
        ask: async () => null,
      },
    );
    delete process.env.NANOCLAW_PROJECTED_CONFIG;
    const row = (id: string, ts: string, text: string) => ({ id, seq: 1, kind: 'chat', timestamp: ts, status: 'pending', process_after: null, recurrence: null, series_id: null, tries: 0, trigger: 1, platform_id: 'p', channel_type: 'c', thread_id: null, content: JSON.stringify({ sender: 'David', text }), source_session_id: null, on_wake: 0 }) as any;
    seen.length = 0;
    script.push({ text: 'ANSWER-ONE' }, { text: 'ANSWER-TWO' });
    const q = p.query({ prompt: '<message>formatted one</message>', messages: [row('m1', '2026-11-18T10:00:00Z', 'QUESTION-ONE')], cwd: '/tmp', systemContext: { instructions: 'SYS' } });
    let results = 0;
    for await (const e of q.events) {
      if (e.type !== 'result') continue;
      if (++results === 1) {
        (p as any).projected.noteOutbound({ id: 'o1', ts: new Date().toISOString(), sender: 'Lumen → David', text: 'ANSWER-ONE' });
        q.noteMessages!([row('m2', new Date(Date.now() + 1000).toISOString(), 'QUESTION-TWO')]);
        q.push('<message>formatted two</message>');
      } else q.end();
    }
    expect(seen).toHaveLength(2);
    const userText = (b: any) => JSON.stringify(b.messages);
    expect(seen[0].body.messages).toHaveLength(1);
    expect(userText(seen[0].body)).toContain('QUESTION-ONE');
    expect(userText(seen[0].body)).not.toContain('formatted one'); // the rows, not the poll loop's XML, are the message
    // second request: a fresh session (one user message, no Pi history), carrying turn one, its answer, the briefing, and the new message in order
    expect(seen[1].body.messages).toHaveLength(1);
    const t2 = userText(seen[1].body);
    for (const part of ['QUESTION-ONE', 'BRIEFING-ONE', 'ANSWER-ONE', 'QUESTION-TWO']) expect(t2).toContain(part);
    expect(t2.indexOf('QUESTION-ONE')).toBeLessThan(t2.indexOf('BRIEFING-ONE'));
    expect(t2.indexOf('BRIEFING-ONE')).toBeLessThan(t2.indexOf('ANSWER-ONE'));
    expect(t2.indexOf('ANSWER-ONE')).toBeLessThan(t2.indexOf('QUESTION-TWO'));
    expect(JSON.stringify(seen[1].body.system)).toContain('SYS');
    expect(JSON.stringify(seen[1].body.system)).toContain('Projected session contract');
  });
});
