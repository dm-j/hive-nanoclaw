/**
 * Run one shim script. No shell, its own process group (so a timeout kills the interpreter's children too), a small
 * explicit environment (the host's own environment, which may hold tokens, never reaches a shim), output capped.
 * The script's shebang chooses the language: sh, python3, node, `pnpm exec tsx`, bun. The toolchain is found through
 * PATH, set from NANOCLAW_SHIM_PATH when given (a pinned toolchain), else the host's PATH.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_TIMEOUT_MS = 30_000;
export const MAX_TIMEOUT_MS = 600_000;
export const MAX_OUTPUT_BYTES = 1024 * 1024;
export const MAX_ARGS_BYTES = 100_000; // one argv element; Linux caps a single argument at 128 KiB

export interface RunResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}

/** The environment a shim gets. `stateDir` is created; HOME and caches live in it so package managers can write there. */
export function shimEnv(stateDir: string, extra: Record<string, string> = {}): Record<string, string> {
  for (const d of ['home', 'cache', 'tmp']) fs.mkdirSync(path.join(stateDir, d), { recursive: true });
  const env: Record<string, string> = {
    PATH: process.env.NANOCLAW_SHIM_PATH ?? process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: path.join(stateDir, 'home'),
    XDG_CACHE_HOME: path.join(stateDir, 'cache'),
    TMPDIR: path.join(stateDir, 'tmp'),
    LANG: process.env.LANG ?? 'C.UTF-8',
    NANOCLAW_SHIM_STATE_DIR: stateDir,
  };
  if (process.env.TZ) env.TZ = process.env.TZ;
  return { ...env, ...extra };
}

export function runScript(
  abs: string,
  args: string[],
  opts: { env: Record<string, string>; cwd: string; timeoutMs?: number; stdin?: string },
): Promise<RunResult> {
  const timeoutMs = Math.min(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
  return new Promise((resolve) => {
    const child = spawn(abs, args, { env: opts.env, cwd: opts.cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let size = 0;
    let timedOut = false;
    let truncated = false;
    let settled = false;
    const killGroup = () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, timeoutMs);
    const take = (which: 'out' | 'err') => (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) {
        if (!truncated) {
          truncated = true;
          killGroup();
        }
        return;
      }
      if (which === 'out') stdout += chunk.toString('utf8');
      else stderr += chunk.toString('utf8');
    };
    child.stdout.on('data', take('out'));
    child.stderr.on('data', take('err'));
    const done = (exitCode: number | null, spawnError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killGroup(); // leave nothing behind
      if (spawnError) stderr += (stderr ? '\n' : '') + spawnError;
      resolve({ ok: exitCode === 0 && !timedOut && !truncated, exitCode, stdout, stderr, timedOut, truncated });
    };
    child.on('error', (e) => done(null, e.message));
    child.on('close', (code) => done(code));
    child.stdin.on('error', () => {});
    child.stdin.end(opts.stdin ?? '');
  });
}
