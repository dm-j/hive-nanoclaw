/**
 * Hive: the persona (`instructions.prepend.md`) is composed into the system prompt at the next spawn, so it is mounted read-only over the writable
 * group folder: the agent cannot rewrite who it is and asks the owner for a change. Same fixture style as mount-composition.test.ts (real group
 * filesystem, real buildMounts, real policy), kept in its own file so the upstream test stays untouched.
 */
import fs from 'fs';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('./project-doc-compose.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./project-doc-compose.js')>()),
  composeGroupProjectDoc: vi.fn(),
}));
vi.mock('./log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

import { DATA_DIR, GROUPS_DIR, INSTALL_SLUG } from './config.js';
import type { ContainerConfig } from './container-config.js';
import { buildMounts, toMountSpecs } from './container-runner.js';
import { mountPolicy } from './drivers/index.js';
import { GROUP_FOLDER_LABEL, validateSpec, type SessionSpec } from './drivers/types.js';
import type { AgentGroup, Session } from './types.js';

const GROUP_ID = 'ag-persona-mount';
const FOLDER = 'persona-mount';
const SESSION_ID = 'sess-persona-mount';
const PERSONA = '/workspace/agent/instructions.prepend.md';

const agentGroup = { id: GROUP_ID, name: 'Persona Mount', folder: FOLDER } as AgentGroup;
const session = { id: SESSION_ID, agent_group_id: GROUP_ID, agent_provider: null } as Session;
const containerConfig = {
  mcpServers: {},
  packages: { apt: [], npm: [] },
  additionalMounts: [],
  skills: [],
} as unknown as ContainerConfig;

const groupDir = path.resolve(GROUPS_DIR, FOLDER);
const personaFile = path.join(groupDir, 'instructions.prepend.md');
const sessionDir = path.join(DATA_DIR, 'v2-sessions', GROUP_ID, SESSION_ID);

beforeAll(() => {
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.mkdirSync(path.join(DATA_DIR, 'v2-sessions', GROUP_ID, '.claude-shared'), { recursive: true });
  fs.mkdirSync(path.join(groupDir, 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(groupDir, 'container.json'), '{}');
  fs.writeFileSync(path.join(groupDir, 'CLAUDE.md'), '# composed\n');
  fs.writeFileSync(personaFile, 'You are a test persona.\n');
});

afterAll(() => {
  fs.rmSync(groupDir, { recursive: true, force: true });
  fs.rmSync(path.join(DATA_DIR, 'v2-sessions', GROUP_ID), { recursive: true, force: true });
});

const mounts = () => buildMounts(agentGroup, session, containerConfig, 'claude', {});

describe('the persona is read-only to the agent', () => {
  it('is mounted read-only on top of the writable group folder', async () => {
    expect((await mounts()).find((m) => m.containerPath === PERSONA)).toMatchObject({
      readonly: true,
      hostPath: personaFile,
    });
  });

  it('survives the mount policy the drivers enforce', async () => {
    const spec: SessionSpec = {
      key: { installSlug: INSTALL_SLUG, agentGroupId: GROUP_ID, sessionId: SESSION_ID },
      labels: { [GROUP_FOLDER_LABEL]: FOLDER },
      containers: [
        { role: 'agent', image: 'nanoclaw-agent:test', env: {}, mounts: toMountSpecs(await mounts(), GROUP_ID) },
      ],
      network: 'shared-private',
      networkAccess: { endpoint: 'localhost', target: { kind: 'host' } },
      hardening: 'standard',
      resources: {},
      runtimeTier: 'container',
      stopGraceSeconds: 1,
    };
    expect(() => validateSpec(spec, mountPolicy())).not.toThrow();
  });

  it('does not mount a symlink (Docker would mount whatever the agent pointed it at) or a missing file', async () => {
    const original = fs.readFileSync(personaFile);
    try {
      fs.rmSync(personaFile);
      fs.symlinkSync('/etc/hostname', personaFile);
      expect((await mounts()).some((m) => m.containerPath === PERSONA)).toBe(false);
      fs.rmSync(personaFile);
      expect((await mounts()).some((m) => m.containerPath === PERSONA)).toBe(false);
    } finally {
      fs.rmSync(personaFile, { force: true });
      fs.writeFileSync(personaFile, original);
    }
  });
});
