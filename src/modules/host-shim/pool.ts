/**
 * The shim pool: executable scripts, one per tool, in any language (the shebang decides). Only files whose name ends in `_host`
 * (before any extension) are shims; every other file in a server folder is a library, a document or data and is unreachable.
 *
 *   <shims root>/pool/<server>/<name>_host[.ext] the script; id `<server>/<name>`, agent tool `<server>_<name>` (the `_host` marker is not advertised)
 *   <shims root>/ceiling.json                    optional, operator-owned: which pool shims may be granted at all
 *   <shims root>/state/<group folder>/           per-group scratch (HOME, caches, logs)
 *
 * Presence in the pool never grants anything. Grants live in the central DB (`shim_grants`) and the effective set is
 * grants ∩ ceiling ∩ pool (effective.ts). Files the agent can see are never involved: the root is outside every mount.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * The order tools are presented in, which is part of the prompt prefix and so must never vary: by server (the containing folder), then by
 * tool name, both in UTF-16 code-unit order. Not the same as sorting joined names: servers `a` and `a-b` give `a_z` before `a-b_y`.
 */
export function byServerThenName(idA: string, idB: string): number {
  const [sa, na] = idA.split('/');
  const [sb, nb] = idB.split('/');
  if (sa !== sb) return sa < sb ? -1 : 1;
  return na < nb ? -1 : na > nb ? 1 : 0;
}

/** The file-name marker that makes a pool file a shim. */
export const HOST_MARKER = '_host';
export const SHIM_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}\/[a-z0-9][a-z0-9_-]{0,31}$/;
export const MAX_TOOL_NAME = 48;

export function shimsRoot(): string {
  return path.resolve(process.env.NANOCLAW_SHIMS_DIR ?? path.join(process.cwd(), 'shims'));
}

export const toolNameFor = (shimId: string): string => shimId.replace('/', '_');

export interface PoolEntry {
  id: string;
  abs: string;
  sha256: string;
}

export interface Pool {
  entries: Map<string, PoolEntry>;
  /** Things in the pool that look like shims but were rejected, for `ncl shims list` and verification. */
  problems: string[];
}

/** Every executable `<server>/<name>_host[.ext]` under pool/, in a stable order. Symlinks that leave the pool are rejected. */
export function discoverPool(root: string = shimsRoot()): Pool {
  const poolDir = path.join(root, 'pool');
  const entries = new Map<string, PoolEntry>();
  const problems: string[] = [];
  let realPool: string;
  try {
    realPool = fs.realpathSync(poolDir);
  } catch {
    return { entries, problems };
  }
  const seen = new Map<string, string[]>();
  for (const server of fs.readdirSync(realPool).sort()) {
    if (server.startsWith('.') || server.startsWith('_')) continue;
    const dir = path.join(realPool, server);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const file of fs.readdirSync(dir).sort()) {
      if (file.startsWith('.') || file.startsWith('_')) continue;
      const lexical = path.join(dir, file);
      let real: string;
      try {
        real = fs.realpathSync(lexical);
      } catch {
        problems.push(`${server}/${file}: unreadable`);
        continue;
      }
      if (!real.startsWith(realPool + path.sep)) {
        problems.push(`${server}/${file}: resolves outside the pool`);
        continue;
      }
      const st = fs.statSync(real);
      if (!st.isFile()) continue;
      try {
        fs.accessSync(real, fs.constants.X_OK);
      } catch {
        continue; // helper files are not shims
      }
      // Only `<name>_host[.ext]` is a shim: renaming a file out of that pattern switches it off; anything else is not reachable.
      const stem = path.parse(file).name;
      if (!stem.endsWith(HOST_MARKER)) continue;
      const id = `${server}/${stem.slice(0, -HOST_MARKER.length)}`;
      if (!SHIM_ID_RE.test(id) || toolNameFor(id).length > MAX_TOOL_NAME) {
        problems.push(`${server}/${file}: "${id}" is not a valid shim id`);
        continue;
      }
      seen.set(id, [...(seen.get(id) ?? []), file]);
      entries.set(id, {
        id,
        abs: real,
        sha256: crypto.createHash('sha256').update(fs.readFileSync(real)).digest('hex'),
      });
    }
  }
  for (const [id, files] of seen) {
    if (files.length > 1) {
      entries.delete(id);
      problems.push(`${id}: ambiguous, defined by ${files.join(' and ')}`);
    }
  }
  return { entries, problems };
}

export interface Ceiling {
  /** null = no ceiling file: every pool shim may be granted (single-user installs). */
  ids: Set<string> | null;
  /** Shims the operator requires the owner's approval for, whatever their own --help says. */
  approval?: Set<string>;
  /** A ceiling file that cannot be read fails closed: nothing is allowed. */
  error?: string;
}

export function loadCeiling(root: string = shimsRoot()): Ceiling {
  const file = path.join(root, 'ceiling.json');
  if (!fs.existsSync(file)) return { ids: null };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { shims?: unknown; approval?: unknown };
    if (!Array.isArray(raw.shims) || !raw.shims.every((s) => typeof s === 'string' && SHIM_ID_RE.test(s)))
      throw new Error('"shims" must be an array of shim ids');
    // Optional: shims the OPERATOR requires approval for, whatever the script's own --help says (so a script whose --help fails or lies
    // is still held). Never loosens what a script declares for itself.
    let approval: Set<string> | undefined;
    if (raw.approval !== undefined) {
      if (!Array.isArray(raw.approval) || !raw.approval.every((s) => typeof s === 'string' && SHIM_ID_RE.test(s)))
        throw new Error('"approval" must be an array of shim ids');
      approval = new Set(raw.approval as string[]);
    }
    return { ids: new Set(raw.shims as string[]), approval };
  } catch (e) {
    return { ids: new Set(), error: `ceiling.json: ${e instanceof Error ? e.message : String(e)}` };
  }
}
