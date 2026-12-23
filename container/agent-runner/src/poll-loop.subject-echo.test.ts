import { describe, it, expect, beforeEach, afterEach } from 'bun:test';

import { initTestSessionDb, closeSessionDb, getInboundDb } from './mailbox/sqlite/connection.js';
import { getUndeliveredMessages } from './db/messages-out.js';
import { processQuery } from './poll-loop.js';
import type { AgentQuery, ProviderEvent } from './providers/types.js';

// A message with a `subject` (Hive, projected sessions) is stored as {"text","subject"}. The two guards that stop a repeated block from being
// delivered twice (the cross-segment echo guard and the result door's repeat check) once compared the stored row with {"text"} exactly, so a
// reply WITH a subject was never recognised as a repeat: a model that re-emitted its sent block after a tool call delivered it twice, or the
// turn was nudged and answered a third time. Seen live on the spare: "The capital of Australia is Canberra." twice, eight seconds apart.

beforeEach(() => {
  initTestSessionDb();
});

afterEach(() => {
  closeSessionDb();
});

const CHAT_ROUTING = {
  platformId: 'chan-1',
  channelType: 'discord',
  threadId: null,
  inReplyTo: 'm1',
  taskRun: false,
};

function seedDest(): void {
  getInboundDb()
    .prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('discord-main', 'discord-main', 'channel', 'discord', 'chan-1', NULL)`,
    )
    .run();
}

function makeStubQuery(events: AsyncGenerator<ProviderEvent>): { query: AgentQuery; pushes: string[] } {
  const pushes: string[] = [];
  return {
    pushes,
    query: { push: (m: string) => void pushes.push(m), end: () => {}, events, abort: () => {} },
  };
}

const BLOCK = '<message to="discord-main" subject="Capital of Australia">The capital of Australia is Canberra.</message>';

describe('a repeated block that carries a subject is still a repeat', () => {
  it('a final result repeating a streamed block yields one delivery and no nudge', async () => {
    seedDest();
    async function* events(): AsyncGenerator<ProviderEvent> {
      yield { type: 'init', continuation: 's1' };
      yield { type: 'text', text: BLOCK };
      yield { type: 'result', text: BLOCK };
    }
    const { query, pushes } = makeStubQuery(events());

    await processQuery(query, CHAT_ROUTING, ['m1'], 'claude', undefined, 'prompt', undefined, true);

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0].content)).toEqual({ text: 'The capital of Australia is Canberra.', subject: 'Capital of Australia' });
    expect(pushes).toHaveLength(0);
  });

  it('the same block re-emitted as a later text event (after a tool call) is delivered once', async () => {
    seedDest();
    async function* events(): AsyncGenerator<ProviderEvent> {
      yield { type: 'init', continuation: 's1' };
      yield { type: 'text', text: BLOCK };
      yield { type: 'text', text: BLOCK };
      yield { type: 'result', text: BLOCK };
    }
    const { query, pushes } = makeStubQuery(events());

    await processQuery(query, CHAT_ROUTING, ['m1'], 'claude', undefined, 'prompt', undefined, true);

    expect(getUndeliveredMessages()).toHaveLength(1);
    expect(pushes).toHaveLength(0);
  });

  it('a different body with the same subject is not a repeat', async () => {
    seedDest();
    async function* events(): AsyncGenerator<ProviderEvent> {
      yield { type: 'init', continuation: 's1' };
      yield { type: 'text', text: BLOCK };
      yield {
        type: 'text',
        text: '<message to="discord-main" subject="Capital of Australia">Canberra is also its largest inland city.</message>',
      };
      yield { type: 'result', text: 'done' };
    }
    const { query } = makeStubQuery(events());

    await processQuery(query, CHAT_ROUTING, ['m1'], 'claude', undefined, 'prompt', undefined, true);

    expect(getUndeliveredMessages()).toHaveLength(2);
  });
});
