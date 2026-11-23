import { beforeEach, describe, expect, it, vi } from 'vitest';

const sessions = vi.hoisted(() => new Map<string, Record<string, unknown>>());
vi.mock('../../db/sessions.js', () => ({
  getSession: vi.fn(async (id: string) => sessions.get(id)),
  isTaskThread: (t: string | null) => !!t && t.startsWith('system:tasks:'),
}));
vi.mock('../../db/messaging-groups.js', () => ({
  getMessagingGroup: vi.fn(async (id: string) =>
    id === 'mg1' ? { id: 'mg1', channel_type: 'cli', platform_id: 'local' } : undefined,
  ),
}));
vi.mock('../../session-manager.js', () => ({ writeSessionMessage: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

import { writeSessionMessage } from '../../session-manager.js';
import { forwardTask, handleTaskForward, MAX_PROMPT_CHARS } from './forward.js';

const taskSession = {
  id: 'tsess',
  agent_group_id: 'ag1',
  thread_id: 'system:tasks:boop-1',
  messaging_group_id: null,
  status: 'active',
} as never;
const base = { originSessionId: 'osess', rowId: 'boop-1', seriesId: 'boop-1', prompt: 'say boop' };

beforeEach(() => {
  vi.clearAllMocks();
  sessions.clear();
  sessions.set('osess', {
    id: 'osess',
    agent_group_id: 'ag1',
    thread_id: null,
    messaging_group_id: 'mg1',
    status: 'active',
  });
});

describe('forwardTask', () => {
  it('writes one chat turn into the origin session with its reply route', async () => {
    expect(await forwardTask(base, taskSession)).toEqual({ ok: true });
    const [group, session, msg] = vi.mocked(writeSessionMessage).mock.calls[0] as [
      string,
      string,
      Record<string, unknown>,
    ];
    expect([group, session]).toEqual(['ag1', 'osess']);
    expect(msg).toMatchObject({
      id: 'task-fire-boop-1',
      kind: 'chat',
      channelType: 'cli',
      platformId: 'local',
      trigger: true,
    });
    expect(String(JSON.parse(msg.content as string).text)).toContain('say boop');
  });
  it('refuses a caller that is not a task session', async () => {
    const r = await forwardTask(base, { ...(taskSession as object), thread_id: null } as never);
    expect(r.error?.code).toBe('forbidden');
    expect(writeSessionMessage).not.toHaveBeenCalled();
  });
  it('refuses an origin in another agent group, a closed one, a task session and a missing one', async () => {
    sessions.set('osess', {
      id: 'osess',
      agent_group_id: 'other',
      thread_id: null,
      messaging_group_id: 'mg1',
      status: 'active',
    });
    expect((await forwardTask(base, taskSession)).error?.code).toBe('forbidden');
    sessions.set('osess', {
      id: 'osess',
      agent_group_id: 'ag1',
      thread_id: null,
      messaging_group_id: 'mg1',
      status: 'closed',
    });
    expect((await forwardTask(base, taskSession)).error?.code).toBe('origin-closed');
    sessions.set('osess', {
      id: 'osess',
      agent_group_id: 'ag1',
      thread_id: 'system:tasks:x',
      messaging_group_id: null,
      status: 'active',
    });
    expect((await forwardTask(base, taskSession)).error?.code).toBe('origin-not-chat');
    sessions.delete('osess');
    expect((await forwardTask(base, taskSession)).error?.code).toBe('origin-gone');
    expect(writeSessionMessage).not.toHaveBeenCalled();
  });
  it('refuses bad arguments and an oversized prompt', async () => {
    expect((await forwardTask({ ...base, prompt: ' ' }, taskSession)).error?.code).toBe('invalid-args');
    expect((await forwardTask({ ...base, originSessionId: '../x y' }, taskSession)).error?.code).toBe('invalid-args');
    expect((await forwardTask({ ...base, prompt: 'x'.repeat(MAX_PROMPT_CHARS + 1) }, taskSession)).error?.code).toBe(
      'too-large',
    );
  });
  it('treats a duplicate (same row forwarded twice) as already done', async () => {
    vi.mocked(writeSessionMessage).mockRejectedValueOnce(new Error('UNIQUE constraint failed: messages_in.id'));
    expect(await forwardTask(base, taskSession)).toEqual({ ok: true });
  });
});

describe('handleTaskForward', () => {
  it('answers the task session with a response carrying the request id, and never wakes it', async () => {
    await handleTaskForward({ ...base, requestId: 'fwd-1' }, taskSession);
    const calls = vi.mocked(writeSessionMessage).mock.calls;
    const reply = calls[calls.length - 1] as [string, string, Record<string, unknown>];
    expect(reply[1]).toBe('tsess');
    expect(reply[2]).toMatchObject({ id: 'task-fwd-resp-fwd-1', kind: 'system', trigger: false });
    expect(JSON.parse(reply[2].content as string)).toMatchObject({ requestId: 'fwd-1', ok: true });
  });
  it('ignores a request without a usable id', async () => {
    await handleTaskForward({ ...base, requestId: 'a b' }, taskSession);
    expect(writeSessionMessage).not.toHaveBeenCalled();
  });
});
