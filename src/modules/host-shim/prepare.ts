// Spawn-time: write the group's shim manifest into the session directory (mounted at /workspace in the container).
import fs from 'node:fs';
import path from 'node:path';
import { log } from '../../log.js';
import { sessionDir } from '../../session-manager.js';
import type { SpawnPrepareInput } from '../../spawn-prepare.js';
import { buildManifest, canonicalJson, helpFor, type Manifest } from './manifest.js';
import { resolveForGroup } from './resolve.js';

export const MANIFEST_FILE = 'shim-manifest.json';

function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

export async function prepareShims({ agentGroup, session }: SpawnPrepareInput): Promise<Manifest> {
  const dir = sessionDir(agentGroup.id, session.id);
  const file = path.join(dir, MANIFEST_FILE);
  fs.mkdirSync(dir, { recursive: true });
  const empty: Manifest = buildManifest([]);
  try {
    const r = await resolveForGroup(agentGroup);
    if (r.ceiling.error) log.warn('shim ceiling is unreadable; no shims granted', { error: r.ceiling.error });
    const described = [];
    for (const shim of r.active) {
      const { help, usable } = await helpFor(shim, r.root, r.stateDir);
      if (!usable) log.warn('shim did not describe itself; using a generic schema', { shimId: shim.id });
      described.push({ shim, help });
    }
    const manifest = buildManifest(described);
    writeAtomic(file, canonicalJson(manifest));
    log.info('shim manifest written', {
      agentGroupId: agentGroup.id,
      sessionId: session.id,
      tools: manifest.tools.length,
      hash: manifest.hash.slice(0, 12),
      dropped: r.dropped.map((d) => `${d.shimId}:${d.reason}`),
    });
    return manifest;
  } catch (err) {
    // Fail closed: a manifest we could not build means no shims, never a stale list.
    log.warn('shim manifest failed; this session gets no shims', { agentGroupId: agentGroup.id, err });
    writeAtomic(file, canonicalJson(empty));
    return empty;
  }
}
