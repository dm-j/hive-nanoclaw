import http from 'node:http';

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
    const names = (seen[0].body.tools ?? []).map((t: { name: string }) => t.name);
    expect(names).toContain('pi_test_echo');
    for (const builtin of ['bash', 'read', 'edit', 'write']) expect(names).not.toContain(builtin);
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
});
