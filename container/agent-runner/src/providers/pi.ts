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

import type { MessageInRow } from '../db/messages-in.js';
import { getAgentMailbox } from '../mailbox/index.js';
import { onMessageOut } from '../db/messages-out.js';
import { findByRouting } from '../destinations.js';
import { listRegisteredTools } from '../mcp-tools/server.js';
// Granted shims register themselves when this module loads. The Pi provider runs tools in-process, so the MCP server entry that normally
// imports them (mcp-tools/index.ts) never runs; without this line a Pi agent is offered `ncl` and nothing else. Only shims are imported: the
// core MCP tools are deliberately not added to Pi agents.
import '../mcp-tools/shims.js';
import { requestBriefing } from '../projected/brief-client.js';
import { loadProjectedConfig } from '../projected/config.js';
import { PROJECTED_CONTRACT } from '../projected/contract.js';
import { routerAsk } from '../projected/context.js';
import { ProjectedSession, type Persisted, type SessionDeps } from '../projected/session.js';
import { units as unitsOf } from '../projected/units.js';
import { createInferenceTap } from './debug-tap.js';
import { withRobotEyes } from '../robot/look.js';
import { robotPiTools } from '../robot/pi-robot.js';
import { ingestArrivals, lookAtPiTool, sendPicturePiTool, visionFromEnv, type Vision } from '../vision/pi-vision.js';
import { acceptToolImage, DEFAULT_IMAGE_LIMITS, imagesFromRows, type PiImage } from './pi-images.js';
import { nclPiTool } from './pi-ncl.js';
import { askPiTool } from './pi-ask.js';
import { wikiPiTool } from './pi-wiki.js';
import { loadProjectedConfig as projectedConfigNow } from '../projected/config.js';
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

/**
 * Whether the configured model takes images (`NANOCLAW_PI_INPUT` is a comma list, e.g. `text,image`). Off by default: an image sent
 * to a model that cannot read it is at best wasted and at worst an error, so the operator declares it per deployment. Whether the
 * router forwards image blocks and the model accepts them is checked by the live test, not assumed.
 */
/** Longest side, in pixels, images are scaled to fit before the model sees them (`NANOCLAW_PI_IMAGE_MAX_PX`, default 640, 64 to 4096). */
export function piImageMaxPx(env: Record<string, string | undefined>): number {
  const n = Number((env.NANOCLAW_PI_IMAGE_MAX_PX ?? '').trim());
  return Number.isInteger(n) && n >= 64 && n <= 4096 ? n : 640;
}

export function piAcceptsImages(env: Record<string, string | undefined>): boolean {
  return (env.NANOCLAW_PI_INPUT ?? '')
    .split(',')
    .map((x) => x.trim())
    .includes('image');
}

/**
 * Result of an MCP tool call, as Pi wants it. Image blocks are passed through (validated) when the model takes images; otherwise,
 * and for any block that fails validation, they are named in the text, so the model knows something was there.
 */
export function toPiContent(
  result: { content?: unknown; isError?: boolean },
  opts: { images?: boolean } = {},
): { text: string; images: PiImage[]; isError: boolean } {
  const parts = Array.isArray(result.content) ? result.content : [];
  const images: PiImage[] = [];
  const text = parts
    .map((c: { type?: string; text?: string; data?: unknown; mimeType?: unknown }) => {
      if (c?.type === 'text' && typeof c.text === 'string') return c.text;
      if (c?.type === 'image') {
        if (!opts.images) return '[image content omitted: this model is not configured for images]';
        if (images.length >= DEFAULT_IMAGE_LIMITS.maxImages) return '[image content omitted: too many images]';
        const ok = acceptToolImage(c);
        if (typeof ok === 'string') return `[image content omitted: ${ok}]`;
        images.push(ok);
        return '[image]';
      }
      return `[${c?.type ?? 'unknown'} content]`;
    })
    .join('\n');
  return { text, images, isError: result.isError === true };
}

/** The registered NanoClaw tools as Pi custom tools. The JSON Schema goes to the model unchanged. */
export function registeredToolsForPi(opts: { images?: boolean; vision?: Vision | null } = {}): unknown[] {
  const tools: unknown[] = listRegisteredTools().map((def) => ({
    name: def.tool.name,
    label: def.tool.name,
    description: def.tool.description ?? '',
    // A JSON Schema object is a valid TypeBox schema as far as Pi is concerned (it validates arguments with it).
    parameters: def.tool.inputSchema,
    async execute(_id: string, params: Record<string, unknown>, signal?: AbortSignal) {
      // In-flight tracking (for the host's stuck-container sweep) is each tool's own business, as under MCP.
      const r = toPiContent(await def.handler(params ?? {}, signal ? { signal } : undefined), opts);
      if (r.isError) throw new Error(r.text || 'tool failed');
      return { content: [{ type: 'text', text: r.text }, ...r.images], details: {} };
    },
  }));
  // `ncl` is a command-line tool for other providers; Pi has no shell, so it is offered as a tool (see pi-ncl.ts).
  tools.push(nclPiTool());
  // Zooming into pictures that were shown: only for a model that takes images and a deployment with an image store.
  // When the granted shim vision/look_at is present it is the one tool (grants, approval, host-side detector); the built-in one yields to it.
  if (opts.images && opts.vision && !tools.some((t: any) => t.name === 'vision_look_at')) tools.push(lookAtPiTool(opts.vision));
  if (opts.vision) tools.push(sendPicturePiTool(opts.vision));
  tools.push(...robotPiTools()); // none unless a robot is a destination
  const seeing = withRobotEyes(tools, (opts.images && opts.vision) || null); // the image tool also looks through it
  tools.splice(0, tools.length, ...seeing);
  // Following a briefing's citation to its source: for projected sessions only (the host refuses any other; see pi-wiki.ts).
  if (projectedConfigNow()) tools.push(wikiPiTool(), askPiTool());
  return tools;
}

function assistantText(message: { role?: string; content?: unknown } | undefined): string {
  if (!message || message.role !== 'assistant' || !Array.isArray(message.content)) return '';
  return message.content
    .filter((c: { type?: string }) => c?.type === 'text')
    .map((c: { text?: string }) => c.text ?? '')
    .join('');
}

/** A running Pi session plus what it has reported so far. */
interface OpenPi {
  session: Awaited<ReturnType<typeof createAgentSession>>['session'];
  out: ProviderEvent[];
  turn: { lastText: string; lastError: string | undefined };
  dispose(): void;
}

const PROJECT_DOC = 'CLAUDE.md';
const PROJECT_DOC_MAX_BYTES = 200_000;

/** The group's composed project document, or '' when there is none (a missing file is normal, an oversized one is refused). */
export function readProjectDocument(cwd: string): string {
  const file = path.join(cwd, PROJECT_DOC);
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return '';
    if (st.size > PROJECT_DOC_MAX_BYTES) {
      console.error(`[pi] ${file} is ${st.size} bytes, over the ${PROJECT_DOC_MAX_BYTES} limit; not sent`);
      return '';
    }
    return fs.readFileSync(file, 'utf-8').trim();
  } catch {
    return '';
  }
}

const STATE_KEY = 'projected:v1';

export class PiProvider implements AgentProvider {
  private readonly projected: ProjectedSession | null;

  /** `testDeps` replaces the real briefing, router, clock and storage; production passes none. */
  constructor(
    private readonly options: ProviderOptions = {},
    testDeps?: Partial<SessionDeps>,
  ) {
    const cfg = loadProjectedConfig();
    if (!cfg) {
      this.projected = null;
      return;
    }
    const env = options.env ?? process.env;
    const ops = () => getAgentMailbox().operations;
    this.projected = new ProjectedSession(cfg, {
      load: () => {
        const v = ops().getState(STATE_KEY)?.value;
        try {
          return v ? (JSON.parse(v) as Persisted) : null;
        } catch {
          return null; // a corrupt state is an empty conversation, not a crash
        }
      },
      save: (p) => ops().setState(STATE_KEY, JSON.stringify(p)),
      brief: (req, o) => requestBriefing(req, { deadlineMs: o.deadlineMs }),
      ask: routerAsk({ baseUrl: env.NANOCLAW_PI_BASE_URL || env.ANTHROPIC_BASE_URL, sessionId: env.NANOCLAW_SESSION_ID, model: options.model }),
      now: () => new Date(),
      log,
      ...testDeps,
    });
    const session = this.projected;
    // What the agent says becomes part of the conversation as it is queued for delivery.
    onMessageOut((msg) => {
      if (msg.kind !== 'chat') return;
      let text = '';
      try {
        text = String((JSON.parse(msg.content) as { text?: unknown }).text ?? '');
      } catch {
        return;
      }
      if (!text.trim()) return;
      const dest = findByRouting(msg.channel_type, msg.platform_id);
      session.noteOutbound({ id: msg.id, ts: new Date().toISOString(), sender: `${cfg.assistantName}${dest ? ` → ${dest.displayName}` : ''}`, text });
    });
  }

  registerMemorySessionHook(_hook: MemorySessionHookRegistration): void {
    // Pi has no native session-start hook; memory reaches the model through the assembled prompt.
  }

  isSessionInvalid(_err: unknown): boolean {
    return false;
  }

  query(input: QueryInput): AgentQuery {
    const options = this.options;
    const projected = this.projected;
    // Each prompt travels with the structured rows behind it (none for a retry nudge from the poll loop).
    const pending: Array<{ prompt: string; rows: MessageInRow[] }> = [{ prompt: input.prompt, rows: input.messages ?? [] }];
    let staged: MessageInRow[] = [];
    let wake: (() => void) | null = null;
    let ended = false;
    let aborted = false;
    let abortSession: (() => Promise<void>) | null = null;
    let lastReply = '';

    const poke = () => wake?.();

    const events: AsyncIterable<ProviderEvent> = {
      async *[Symbol.asyncIterator]() {
        yield { type: 'activity' };
        const endpoint = piEndpointFromEnv(options.env ?? process.env);
        const modelId = options.model;
        const images = piAcceptsImages(options.env ?? process.env);
        const maxPx = piImageMaxPx(options.env ?? process.env);
        const vision = images ? visionFromEnv(options.env ?? process.env) : null;
        const workspaceRoot = (options.env ?? process.env).NANOCLAW_WORKSPACE_ROOT || '/workspace';
        if (!modelId) throw new Error('pi provider: no model configured');
        // Claude Code loads the group's composed project document (persona first, then the runtime contract) from its working
        // directory on its own; Pi has no such feature, so the provider puts the same document first in the system prompt.
        const system = [readProjectDocument(input.cwd), input.systemContext?.instructions ?? '', projected ? PROJECTED_CONTRACT : '']
          .filter(Boolean)
          .join('\n\n');
        const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-agent-'));
        const tap = createInferenceTap((options.env ?? process.env).NANOCLAW_DEBUG_INFERENCE_DIR, `pi:${modelId}`);
        let open: OpenPi | null = null;
        const toolsUnits = () => unitsOf(JSON.stringify(registeredToolsForPi({ images, vision }).map((t: any) => ({ name: t.name, description: t.description, parameters: t.parameters }))));

        const openSession = async (): Promise<OpenPi> => {
          fs.writeFileSync(
            path.join(agentDir, 'models.json'),
            JSON.stringify({
              providers: { [PROVIDER_ID]: { baseUrl: endpoint.baseUrl, api: endpoint.api, apiKey: endpoint.apiKey, models: [{ id: modelId, ...(images ? { input: ['text', 'image'], inputLimits: { images: { resize: { maxWidth: maxPx, maxHeight: maxPx } } } } : {}) }], headers: endpoint.headers } },
            }),
          );
          const modelRuntime = await ModelRuntime.create({ authPath: path.join(agentDir, 'auth.json'), modelsPath: path.join(agentDir, 'models.json') });
          await modelRuntime.setRuntimeApiKey(PROVIDER_ID, endpoint.apiKey);
          const model = modelRuntime.getModel(PROVIDER_ID, modelId);
          if (!model) throw new Error(`pi provider: model ${modelId} is not configured`);
          const loader = new DefaultResourceLoader({
            cwd: input.cwd,
            agentDir,
            noContextFiles: true,
            systemPromptOverride: () => system,
            appendSystemPromptOverride: () => [],
          });
          await loader.reload();
          const { session } = await createAgentSession({
            cwd: input.cwd,
            agentDir,
            model,
            thinkingLevel: 'off',
            modelRuntime,
            resourceLoader: loader,
            noTools: 'builtin',
            // @ts-expect-error: tool definitions are built structurally from the registry
            customTools: registeredToolsForPi({ images, vision }),
            sessionManager: SessionManager.inMemory(input.cwd),
            // cacheWarming defaults to "idle" in Pi: it sends extra requests to keep a provider's cache warm. We decide
            // when a request is worth sending (projected sessions ask the router first), so Pi must never send its own.
            settingsManager: SettingsManager.inMemory({ cacheWarming: 'off', compaction: { enabled: false }, retry: { enabled: true, maxRetries: 1 } }),
          });
          abortSession = () => session.abort();
          // Debug only (off unless the host sets NANOCLAW_DEBUG_INFERENCE_DIR): keep a copy of what is sent and what comes back.
          const prevPayload = session.agent.onPayload;
          session.agent.onPayload = async (payload, m) => {
            const final = (await prevPayload?.(payload, m)) ?? payload;
            tap.request(final, m);
            return final;
          };
          const o: OpenPi = { session, out: [], turn: { lastText: '', lastError: undefined }, dispose: () => session.dispose() };
          session.subscribe((e: { type: string; message?: { role?: string; content?: unknown; stopReason?: string; errorMessage?: string } }) => {
            o.out.push({ type: 'activity' });
            if (e.type === 'message_end' && e.message?.role === 'assistant') {
              tap.response(e.message);
              const t = assistantText(e.message);
              if (t) {
                o.turn.lastText = t;
                o.out.push({ type: 'text', text: t });
              }
              if (e.message.stopReason === 'error') o.turn.lastError = e.message.errorMessage ?? 'model error';
            }
          });
          return o;
        };

        try {
          // A plain session keeps one Pi session for the whole query. A projected one builds a fresh session for every turn:
          // its context is assembled from the tail, the briefings and the new message, and there is nothing to resume.
          if (!projected) open = await openSession();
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
              const item = pending.shift()!;
              let prompt = item.prompt;
              if (projected) {
                // Rows noted for this prompt are the new message. With none (a retry nudge from the poll loop), the previous
                // reply is shown first, since this session does not remember it.
                projected.noteInbound(item.rows);
                const fallbackText = projected.hasPending() ? undefined : lastReply ? `[Your previous reply was not delivered:]\n${lastReply}\n\n${prompt}` : prompt;
                const prepared = await projected.prepare({ systemUnits: unitsOf(system), toolsUnits: toolsUnits(), fallbackText });
                prompt = prepared.text;
                open?.dispose();
                open = await openSession();
                yield { type: 'activity' };
              }
              const cur = open!;
              cur.turn.lastText = '';
              cur.turn.lastError = undefined;
              // Image attachments on this turn's rows go with the prompt, only for a model declared to take them. They are not kept:
              // a projected session rebuilds its prompt every turn from text, so the pixels are seen on the turn they arrive (the id stays, below).
              const sent = images ? imagesFromRows(item.rows, workspaceRoot) : { images: [], dropped: [] };
              if (sent.dropped.length) log(`images not sent: ${sent.dropped.join(',')}`);
              // With an image store, each arrival is saved with an id, run through the detector, and described in the prompt for this turn.
              if (vision && sent.images.length) {
                const { notes, recall } = await ingestArrivals(vision, sent.images, 'chat');
                if (notes.length) prompt = `${prompt}\n\n${notes.join('\n')}`;
                projected?.annotate(recall.join('\n'));
              }
              const run = cur.session.prompt(prompt, sent.images.length ? { images: sent.images } : undefined).then(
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
                while (cur.out.length) yield cur.out.shift()!;
              }
              const err = await finished;
              while (cur.out.length) yield cur.out.shift()!;
              if (aborted) break;
              lastReply = cur.turn.lastText;
              if (err || cur.turn.lastError) {
                const message = err instanceof Error ? err.message : String(err ?? cur.turn.lastError);
                yield { type: 'error', message, retryable: false };
                yield { type: 'result', text: null, isError: true, error: message };
              } else {
                yield { type: 'result', text: cur.turn.lastText || null };
              }
            }
          } finally {
            open?.dispose();
          }
        } finally {
          fs.rmSync(agentDir, { recursive: true, force: true });
        }
      },
    };

    return {
      push(message: string) {
        pending.push({ prompt: message, rows: staged });
        staged = [];
        poke();
      },
      noteMessages(rows) {
        staged = rows;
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
