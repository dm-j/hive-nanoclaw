import { describe, expect, test } from 'bun:test';

import type { MessageInRow } from '../db/messages-in.js';
import { forwardDueTasks, forwardTarget } from './task-forward.js';

const row = (content: object, over: Partial<MessageInRow> = {}): MessageInRow => ({
  id: 'boop-1', seq: 2, kind: 'task', timestamp: '2026-11-22T18:08:14Z', status: 'pending', process_after: null, recurrence: null,
  series_id: 'boop-1', tries: 0, trigger: 1, platform_id: null, channel_type: null, thread_id: null,
  content: JSON.stringify(content), source_session_id: null, on_wake: 0, ...over,
});

const quiet = { log: () => {}, sleep: async () => {}, complete: () => {} };

describe('forwardTarget', () => {
  test('a task created in a chat, without a script, goes to its origin', () => {
    expect(forwardTarget(row({ prompt: 'say boop', script: null, originSessionId: 'sess-a' }))).toEqual({ origin: 'sess-a', prompt: 'say boop' });
  });
  test('stays here: no origin, a gate script, --isolated, script output, or not a task', () => {
    expect(forwardTarget(row({ prompt: 'x', originSessionId: null }))).toBeNull();
    expect(forwardTarget(row({ prompt: 'x', originSessionId: 'a', script: 'echo' }))).toBeNull();
    expect(forwardTarget(row({ prompt: 'x', originSessionId: 'a', isolated: true }))).toBeNull();
    expect(forwardTarget(row({ prompt: 'x', originSessionId: 'a', scriptOutput: {} }))).toBeNull();
    expect(forwardTarget(row({ prompt: 'x', originSessionId: 'a' }, { kind: 'chat' }))).toBeNull();
    expect(forwardTarget(row({ prompt: ' ', originSessionId: 'a' }))).toBeNull();
  });
  test('unreadable content stays here', () => {
    expect(forwardTarget({ ...row({}), content: 'plain text' })).toBeNull();
  });
});

describe('forwardDueTasks', () => {
  const answer = (ok: boolean) => {
    const sent: string[] = [];
    return {
      sent,
      deps: {
        ...quiet,
        send: (_id: string, c: string) => void sent.push(c),
        find: (requestId: string) => ({ id: 'resp-1', content: JSON.stringify({ type: 'task_forward_response', requestId, ok }) }),
        now: () => 0,
      },
    };
  };
  test('a host that accepts takes the row: it is reported handled and not kept', async () => {
    const a = answer(true);
    const r = await forwardDueTasks([row({ prompt: 'say boop', originSessionId: 'sess-a' })], a.deps);
    expect(r.keep).toEqual([]);
    expect(r.forwarded.map((f) => f.id)).toEqual(['boop-1']);
    const req = JSON.parse(a.sent[0]);
    expect(req).toMatchObject({ action: 'task_forward', originSessionId: 'sess-a', rowId: 'boop-1', seriesId: 'boop-1', prompt: 'say boop' });
  });
  test('a host that refuses leaves the row to run here', async () => {
    const r = await forwardDueTasks([row({ prompt: 'x', originSessionId: 'sess-a' })], answer(false).deps);
    expect(r.keep.length).toBe(1);
    expect(r.forwarded).toEqual([]);
  });
  test('no answer in time leaves the row to run here', async () => {
    let t = 0;
    const r = await forwardDueTasks([row({ prompt: 'x', originSessionId: 'sess-a' })], {
      ...quiet, send: () => {}, find: () => undefined, now: () => (t += 4000),
    });
    expect(r.keep.length).toBe(1);
  });
  test('rows that do not qualify never reach the host', async () => {
    const a = answer(true);
    const r = await forwardDueTasks([row({ prompt: 'x', originSessionId: null })], a.deps);
    expect(a.sent.length).toBe(0);
    expect(r.keep.length).toBe(1);
  });
});
