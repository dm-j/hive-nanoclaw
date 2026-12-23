/**
 * Shim tools: one MCP tool per granted shim, from the manifest the host wrote at spawn (shim-manifest.json in the session
 * directory, mounted at /workspace). The tool contains no logic of its own: it sends a `shim_exec` request and returns
 * what the host's script printed. Which shims exist, what they are called and how they are described is the host's
 * decision (src/modules/host-shim); a call the host does not recognise as granted is refused there.
 *
 * Order is part of the prompt. Tools are registered sorted by server (the folder) and then by name, after the core tools, so the tool list a model sees is
 * identical from one spawn to the next and the provider's prompt cache is not broken by reordering.
 */
import fs from 'node:fs';

import { clearContainerToolInFlight, setContainerToolInFlight } from '../db/container-state.js';
import { findCliResponse, markCompleted } from '../db/messages-in.js';
import { writeMessageOut } from '../db/messages-out.js';
import { shimContent } from '../vision/shim-content.js';
import { storeFromEnv } from '../vision/store.js';
import { registerTools } from './server.js';
import type { McpToolDefinition } from './types.js';

export const MANIFEST_PATH = process.env.NANOCLAW_SHIM_MANIFEST ?? '/workspace/shim-manifest.json';
const POLL_MS = 300;
const SLACK_MS = 15_000;
const TOOL_NAME_RE = /^[a-z0-9][a-z0-9_]{0,47}$/;
const SHIM_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}\/[a-z0-9][a-z0-9_-]{0,31}$/;

export interface ManifestTool {
  toolName: string;
  shimId: string;
  description: string;
  inputSchema: Record<string, unknown>;
  timeoutMs: number;
}

/** Server (containing folder) first, then tool name, in code-unit order; the host sorts the same way (the order is part of the prompt prefix). */
function byServerThenName(idA: string, idB: string): number {
  const [sa, na] = idA.split('/');
  const [sb, nb] = idB.split('/');
  if (sa !== sb) return sa < sb ? -1 : 1;
  return na < nb ? -1 : na > nb ? 1 : 0;
}

/** The tools in a manifest, validated and sorted by server, then tool name. A manifest that cannot be used yields no tools. */
export function loadManifestTools(path: string = MANIFEST_PATH): ManifestTool[] {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(path, 'utf8'));
  } catch {
    return [];
  }
  const tools = (raw as { version?: unknown; tools?: unknown })?.tools;
  if ((raw as { version?: unknown })?.version !== 1 || !Array.isArray(tools)) return [];
  const seen = new Set<string>();
  const out: ManifestTool[] = [];
  for (const t of tools as ManifestTool[]) {
    if (
      !t || typeof t.toolName !== 'string' || !TOOL_NAME_RE.test(t.toolName) || seen.has(t.toolName) ||
      typeof t.shimId !== 'string' || !SHIM_ID_RE.test(t.shimId) ||
      typeof t.description !== 'string' || !t.inputSchema || typeof t.inputSchema !== 'object' ||
      (t.inputSchema as { type?: unknown }).type !== 'object' ||
      typeof t.timeoutMs !== 'number'
    )
      continue;
    seen.add(t.toolName);
    out.push(t);
  }
  return out.sort((a, b) => byServerThenName(a.shimId, b.shimId));
}

function generateId(): string {
  return `shim-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

const text = (t: string, isError = false) => ({ content: [{ type: 'text' as const, text: t }], ...(isError ? { isError: true } : {}) });

interface HostAnswer {
  ok: boolean;
  data?: { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; truncated: boolean };
  error?: { code: string; message: string };
}

async function waitForAnswer(requestId: string, timeoutMs: number, signal?: AbortSignal): Promise<HostAnswer | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !signal?.aborted) {
    const row = findCliResponse(requestId);
    if (row) {
      markCompleted([row.id]);
      return JSON.parse(row.content) as HostAnswer;
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  return null;
}

export function shimTool(t: ManifestTool): McpToolDefinition {
  return {
    tool: { name: t.toolName, description: t.description, inputSchema: t.inputSchema as McpToolDefinition['tool']['inputSchema'] },
    async handler(args, context) {
      const requestId = generateId();
      const waitMs = t.timeoutMs + SLACK_MS;
      try {
        setContainerToolInFlight(t.toolName, waitMs); // a long shim is not a stuck container
      } catch {
        /* best effort */
      }
      try {
        await writeMessageOut({
          id: requestId,
          kind: 'system',
          content: JSON.stringify({ action: 'shim_exec', requestId, shimId: t.shimId, args: JSON.stringify(args ?? {}) }),
        });
        const answer = await waitForAnswer(requestId, waitMs, context?.signal);
        if (!answer) return text(`${t.toolName}: no answer from the host within ${Math.round(waitMs / 1000)}s`, true);
        if (!answer.ok || !answer.data) return text(`${t.toolName}: ${answer.error?.message ?? 'refused'}`, true);
        const d = answer.data;
        if (d.timedOut) return text(`${t.toolName}: timed out after ${Math.round(t.timeoutMs / 1000)}s`, true);
        if (d.truncated) return text(`${t.toolName}: output too large and was cut off`, true);
        if (d.exitCode !== 0) return text(`${t.toolName}: failed (exit ${d.exitCode})${d.stderr ? `\n${d.stderr.slice(-2000)}` : ''}`, true);
        // A shim may return pictures from the image store (see vision/shim-content.ts); anything else is text, as before.
        return { content: shimContent(d.stdout, storeFromEnv(process.env)) };
      } finally {
        try {
          clearContainerToolInFlight();
        } catch {
          /* best effort */
        }
      }
    },
  };
}

registerTools(loadManifestTools().map(shimTool));

/** Call a granted shim from inside the container (the agent's own host-side helper, e.g. `vision/detect`). Its text output, or null if it is not granted or it failed. */
export async function callShim(shimId: string, args: Record<string, unknown>): Promise<string | null> {
  const t = loadManifestTools().find((x) => x.shimId === shimId);
  if (!t) return null;
  const r = (await shimTool(t).handler(args, undefined)) as { content?: Array<{ type?: string; text?: string }>; isError?: boolean };
  if (r.isError) return null;
  return (r.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n');
}
