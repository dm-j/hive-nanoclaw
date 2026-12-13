/**
 * The manifest: what the agent is told about its shims, written at spawn and read by the container.
 *
 * Determinism is the point. A model's tool list is part of its prompt prefix, so a tool that moves, or a schema whose key
 * order or wording drifts between spawns, breaks the provider's prompt cache for nothing. Therefore:
 *   - tools are sorted by server (the containing folder), then tool name (UTF-16 code unit order, locale independent);
 *   - every schema is canonicalised (object keys sorted recursively, descriptions normalised to one line);
 *   - a script's self-description (`--help`) is cached by the script's content hash and the grant's env, so the text the
 *     model sees is a function of the script's bytes, not of how the script felt on the day it was last started;
 *   - the manifest carries a hash of its tools, logged at spawn, so an unexpected change is visible.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ActiveShim } from './effective.js';
import { byServerThenName } from './pool.js';
import { runScript, shimEnv, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS } from './run.js';

export interface ManifestTool {
  toolName: string;
  shimId: string;
  description: string;
  inputSchema: Record<string, unknown>;
  timeoutMs: number;
}

export interface Manifest {
  version: 1;
  hash: string;
  tools: ManifestTool[];
}

export function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as object).sort()) out[k] = canonicalize((value as Record<string, unknown>)[k]);
    return out;
  }
  return value;
}

export const canonicalJson = (value: unknown): string => JSON.stringify(canonicalize(value));
const sha256 = (s: string): string => crypto.createHash('sha256').update(s).digest('hex');
const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

export interface Help {
  description: string;
  inputSchema: Record<string, unknown>;
  timeoutMs: number;
  /**
   * Set when the shim declares that every use needs the owner's approval (a card the human answers) before it runs:
   * `"approval": true` or `"approval": {"summary": "what this will do, in plain words"}` in its `--help` JSON. The model never sees it
   * (it is not part of the manifest); the host raises the card at call time. Null = no approval needed.
   */
  approval: { summary: string } | null;
}

/** What `--help` may say about approval. Anything present but not clearly "no" counts as a requirement (fail closed). */
function parseApproval(raw: unknown): { summary: string } | null {
  if (raw === undefined || raw === null || raw === false) return null;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const s = (raw as { summary?: unknown }).summary;
    return { summary: typeof s === 'string' ? oneLine(s).slice(0, 300) : '' };
  }
  return { summary: '' };
}

/** A shim's `--help` JSON, validated and canonicalised, or null if it is not usable. */
export function parseHelp(stdout: string): Help | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return null;
  }
  const h = raw as { description?: unknown; inputSchema?: unknown; timeoutMs?: unknown; approval?: unknown };
  if (typeof h?.description !== 'string' || !oneLine(h.description)) return null;
  const schema = h.inputSchema as Record<string, unknown> | undefined;
  if (!schema || typeof schema !== 'object' || schema.type !== 'object') return null;
  const t = typeof h.timeoutMs === 'number' && Number.isFinite(h.timeoutMs) ? h.timeoutMs : DEFAULT_TIMEOUT_MS;
  return {
    description: oneLine(h.description).slice(0, 600),
    inputSchema: canonicalize(schema) as Record<string, unknown>,
    timeoutMs: Math.min(Math.max(Math.trunc(t), 1000), MAX_TIMEOUT_MS),
    approval: parseApproval(h.approval),
  };
}

export const genericHelp = (shimId: string): Help => ({
  description: `Shim ${shimId} (it did not describe itself).`,
  inputSchema: { type: 'object', properties: { args: { type: 'array', items: { type: 'string' } } } },
  timeoutMs: DEFAULT_TIMEOUT_MS,
  // A shim that cannot describe itself is not trusted to decide that it needs no approval: every use is held for the owner.
  approval: { summary: 'This tool did not describe itself, so every use needs your approval.' },
});

/** The cached self-description for this exact script and env, or run `--help` once and cache it. */
export async function helpFor(
  shim: ActiveShim,
  root: string,
  stateDir: string,
): Promise<{ help: Help; fromCache: boolean; usable: boolean }> {
  const key = sha256(`${shim.sha256}\n${canonicalJson(shim.env)}`);
  const cacheFile = path.join(root, 'state', '_help-cache', `${key}.json`);
  try {
    const cached = parseHelp(fs.readFileSync(cacheFile, 'utf8'));
    if (cached) return { help: cached, fromCache: true, usable: true };
  } catch {
    /* no cache yet */
  }
  const res = await runScript(shim.abs, ['--help'], {
    env: shimEnv(stateDir, shim.env),
    cwd: stateDir,
    timeoutMs: 3000,
  });
  const help = res.ok ? parseHelp(res.stdout) : null;
  if (!help) return { help: genericHelp(shim.id), fromCache: false, usable: false };
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  const tmp = `${cacheFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, canonicalJson(help));
  fs.renameSync(tmp, cacheFile);
  return { help, fromCache: false, usable: true };
}

/** Pure: the manifest for a set of already-described shims. Input order does not matter. */
export function buildManifest(described: Array<{ shim: ActiveShim; help: Help }>): Manifest {
  const tools: ManifestTool[] = described
    .map(({ shim, help }) => ({
      toolName: shim.toolName,
      shimId: shim.id,
      description: help.description,
      inputSchema: help.inputSchema,
      timeoutMs: help.timeoutMs,
    }))
    .sort((a, b) => byServerThenName(a.shimId, b.shimId));
  return { version: 1, hash: sha256(canonicalJson(tools)), tools };
}
