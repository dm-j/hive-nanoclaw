/**
 * Pi provider: runs the agent loop with the Pi SDK against an Anthropic-messages-compatible endpoint (PrefixRouter).
 *
 * Why it exists: narrow agents and the projected session type do better on a small, cheap model with a prompt we assemble
 * ourselves than on a coding harness. Pi is used as a loop, not as a coding agent: its built-in tools (read/bash/edit/write)
 * are off, and the only tools are the ones NanoClaw registered (core tools, shims), run in-process.
 *
 * The provider is stateless between queries. Pi's session is in memory; the context a turn sees is whatever the caller
 * puts in the prompt (projected sessions assemble it per turn, see ../projected). There is therefore no continuation to
 * resume, and `isSessionInvalid` is never true.
 *
 * Identity for the router: every request carries `x-session-id` and `x-agent-group`, which PrefixRouter logs next to its
 * cache statistics and `/cache-status` answers by session.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';

import { listRegisteredTools } from '../mcp-tools/server.js';
import { createInferenceTap } from './debug-tap.js';
import type { MemorySessionHookRegistration } from '../memory/session-hook.js';
import { registerProvider } from './provider-registry.js';
import type { AgentProvider, AgentQuery, ProviderEvent, ProviderOptions, QueryInput } from './types.js';

function log(msg: string): void {
  console.error(`[pi-provider] ${msg}`);
}

const PROVIDER_ID = 'router';

export interface PiEndpoint {
  baseUrl: string;
  api: string;
  apiKey: string;
  headers: Record<string, string>;
}

/** The endpoint and identity headers from the container environment. Throws if there is no endpoint: no silent default. */
export function piEndpointFromEnv(env: Record<string, string | undefined>): PiEndpoint {
  const baseUrl = env.NANOCLAW_PI_BASE_URL || env.ANTHROPIC_BASE_URL;
  if (!baseUrl) throw new Error('pi provider: NANOCLAW_PI_BASE_URL is not set');
  const headers: Record<string, string> = {};
  if (env.NANOCLAW_SESSION_ID) headers['x-session-id'] = env.NANOCLAW_SESSION_ID;
  if (env.NANOCLAW_AGENT_GROUP_ID) headers['x-agent-group'] = env.NANOCLAW_AGENT_GROUP_ID;
  return { baseUrl, api: env.NANOCLAW_PI_API || 'anthropic-messages', apiKey: env.NANOCLAW_PI_API_KEY || 'unused', headers };
}

/** Result text of an MCP tool call, as Pi wants it. Images and other blocks are named, not passed through. */
function toPiContent(result: { content?: unknown; isError?: boolean }): { text: string; isError: boolean } {
  const parts = Array.isArray(result.content) ? result.content : [];
  const text = parts
    .map((c: { type?: string; text?: string }) => (c?.type === 'text' && typeof c.text === 'string' ? c.text : `[${c?.type ?? 'unknown'} content]`))
    .join('\n');
  return { text, isError: result.isError === true };
}

/** The registered NanoClaw tools as Pi custom tools. The JSON Schema goes to the model unchanged. */
export function registeredToolsForPi(): unknown[] {
  return listRegisteredTools().map((def) => ({
    name: def.tool.name,
    label: def.tool.name,
    description: def.tool.description ?? '',
    // A JSON Schema object is a valid TypeBox schema as far as Pi is concerned (it validates arguments with it).
    parameters: def.tool.inputSchema,
    async execute(_id: string, params: Record<string, unknown>, signal?: AbortSignal) {
      // In-flight tracking (for the host's stuck-container sweep) is each tool's own business, as under MCP.
      const r = toPiContent(await def.handler(params ?? {}, signal ? { signal } : undefined));
      if (r.isError) throw new Error(r.text || 'tool failed');
      return { content: [{ type: 'text', text: r.text }], details: {} };
    },
  }));
}

function assistantText(message: { role?: string; content?: unknown } | undefined): string {
  if (!message || message.role !== 'assistant' || !Array.isArray(message.content)) return '';
  return message.content
    .filter((c: { type?: string }) => c?.type === 'text')
    .map((c: { text?: string }) => c.text ?? '')
    .join('');
}

export class PiProvider implements AgentProvider {
  constructor(private readonly options: ProviderOptions = {}) {}

  registerMemorySessionHook(_hook: MemorySessionHookRegistration): void {
    // Pi has no native session-start hook; memory reaches the model through the assembled prompt.
  }

  isSessionInvalid(_err: unknown): boolean {
    return false;
  }

  query(input: QueryInput): AgentQuery {
    const options = this.options;
    const pending: string[] = [input.prompt];
    let wake: (() => void) | null = null;
    let ended = false;
    let aborted = false;
    let abortSession: (() => Promise<void>) | null = null;

    const poke = () => wake?.();

    const events: AsyncIterable<ProviderEvent> = {
      async *[Symbol.asyncIterator]() {
        yield { type: 'activity' };
        const endpoint = piEndpointFromEnv(options.env ?? process.env);
        const modelId = options.model;
        if (!modelId) throw new Error('pi provider: no model configured');

        const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-agent-'));
        try {
          fs.writeFileSync(
            path.join(agentDir, 'models.json'),
            JSON.stringify({
              providers: { [PROVIDER_ID]: { baseUrl: endpoint.baseUrl, api: endpoint.api, apiKey: endpoint.apiKey, models: [{ id: modelId }], headers: endpoint.headers } },
            }),
          );
          const modelRuntime = await ModelRuntime.create({ authPath: path.join(agentDir, 'auth.json'), modelsPath: path.join(agentDir, 'models.json') });
          await modelRuntime.setRuntimeApiKey(PROVIDER_ID, endpoint.apiKey);
          const model = modelRuntime.getModel(PROVIDER_ID, modelId);
          if (!model) throw new Error(`pi provider: model ${modelId} is not configured`);

          const system = input.systemContext?.instructions ?? '';
          const loader = new DefaultResourceLoader({
            cwd: input.cwd,
            agentDir,
            noContextFiles: true,
            systemPromptOverride: () => system,
            appendSystemPromptOverride: () => [],
          });
          await loader.reload();

          const customTools = registeredToolsForPi();
          const { session } = await createAgentSession({
            cwd: input.cwd,
            agentDir,
            model,
            thinkingLevel: 'off',
            modelRuntime,
            resourceLoader: loader,
            noTools: 'builtin',
            // @ts-expect-error: tool definitions are built structurally from the registry
            customTools,
            sessionManager: SessionManager.inMemory(input.cwd),
            // cacheWarming defaults to "idle" in Pi: it sends extra requests to keep a provider's cache warm. We decide
            // when a request is worth sending (projected sessions ask the router first), so Pi must never send its own.
            settingsManager: SettingsManager.inMemory({ cacheWarming: 'off', compaction: { enabled: false }, retry: { enabled: true, maxRetries: 1 } }),
          });
          abortSession = () => session.abort();

          // Debug only (off unless the host sets NANOCLAW_DEBUG_INFERENCE_DIR): keep a copy of what is sent and what comes back.
          const tap = createInferenceTap((options.env ?? process.env).NANOCLAW_DEBUG_INFERENCE_DIR, `pi:${modelId}`);
          const prevPayload = session.agent.onPayload;
          session.agent.onPayload = async (payload, m) => {
            const final = (await prevPayload?.(payload, m)) ?? payload;
            tap.request(final, m);
            return final;
          };

          const out: ProviderEvent[] = [];
          let lastText = '';
          let lastError: string | undefined;
          session.subscribe((e: { type: string; message?: { role?: string; content?: unknown; stopReason?: string; errorMessage?: string } }) => {
            out.push({ type: 'activity' });
            if (e.type === 'message_end' && e.message?.role === 'assistant') {
              tap.response(e.message);
              const t = assistantText(e.message);
              if (t) {
                lastText = t;
                out.push({ type: 'text', text: t });
              }
              if (e.message.stopReason === 'error') lastError = e.message.errorMessage ?? 'model error';
            }
          });

          yield { type: 'init', continuation: `pi-${Date.now().toString(36)}` };
          try {
            while (!aborted) {
              if (pending.length === 0) {
                if (ended) break;
                await new Promise<void>((r) => {
                  wake = r;
                });
                wake = null;
                continue;
              }
              const prompt = pending.shift()!;
              lastText = '';
              lastError = undefined;
              const run = session.prompt(prompt).then(
                () => null,
                (err: unknown) => err,
              );
              // Drain subscriber output while the prompt runs, so liveness and mid-turn text are not held to the end.
              let done = false;
              const finished = run.then((e) => {
                done = true;
                return e;
              });
              while (!done) {
                await Promise.race([finished, new Promise((r) => setTimeout(r, 200))]);
                while (out.length) yield out.shift()!;
              }
              const err = await finished;
              while (out.length) yield out.shift()!;
              if (aborted) break;
              if (err || lastError) {
                const message = err instanceof Error ? err.message : String(err ?? lastError);
                yield { type: 'error', message, retryable: false };
                yield { type: 'result', text: null, isError: true, error: message };
              } else {
                yield { type: 'result', text: lastText || null };
              }
            }
          } finally {
            session.dispose();
          }
        } finally {
          fs.rmSync(agentDir, { recursive: true, force: true });
        }
      },
    };

    return {
      push(message: string) {
        pending.push(message);
        poke();
      },
      end() {
        ended = true;
        poke();
      },
      events,
      abort() {
        aborted = true;
        void abortSession?.().catch((e) => log(`abort failed: ${e}`));
        poke();
      },
    };
  }
}

registerProvider('pi', (opts) => new PiProvider(opts));
