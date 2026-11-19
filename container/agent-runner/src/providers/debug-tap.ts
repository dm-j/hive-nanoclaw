/**
 * Debug capture of inference traffic. OFF unless a directory is given. When on, the full request body sent to the model
 * and the model's reply are written as files, one pair per call, so a person can read what the agent actually saw.
 *
 * This writes conversation content to disk, which nothing else in the system does, so it is deliberately a debugging
 * tool: never default, never on in production (the host warns on every spawn that has it on, and `hive verify` asserts it
 * is off where it should be). Files are mode 0600 and only the newest `keep` are retained.
 */
import fs from 'node:fs';
import path from 'node:path';

export interface InferenceTap {
  request(payload: unknown, model?: { id?: string }): void;
  response(message: unknown): void;
}

export const noTap: InferenceTap = { request() {}, response() {} };

export function createInferenceTap(dir: string | undefined, who: string, keep = 200, now: () => Date = () => new Date()): InferenceTap {
  if (!dir) return noTap;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let seq = 0;
  for (const f of fs.readdirSync(dir)) {
    const n = Number(/^(\d+)-/.exec(f)?.[1]);
    if (Number.isFinite(n) && n > seq) seq = n;
  }
  console.error(`[debug-tap] ${who}: inference requests and replies are being written to ${dir} (debug only; contains conversation content)`);

  const write = (kind: string, body: unknown): void => {
    try {
      const name = `${String(seq).padStart(6, '0')}-${kind}.json`;
      fs.writeFileSync(path.join(dir, name), JSON.stringify({ t: now().toISOString(), who, ...((body as object) ?? {}) }, null, 2), { mode: 0o600 });
    } catch (err) {
      console.error(`[debug-tap] write failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const prune = (): void => {
    try {
      const files = fs.readdirSync(dir).sort();
      for (const f of files.slice(0, Math.max(0, files.length - keep))) fs.rmSync(path.join(dir, f), { force: true });
    } catch {
      /* best effort */
    }
  };
  return {
    request(payload, model) {
      seq++;
      write('request', { model: model?.id, payload });
      prune();
    },
    response(message) {
      write('response', { message });
      prune();
    },
  };
}
