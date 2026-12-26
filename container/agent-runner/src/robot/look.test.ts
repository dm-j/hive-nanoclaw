import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getPendingMessages } from '../db/messages-in.js';
import { closeSessionDb, getInboundDb, initTestSessionDb } from '../mailbox/sqlite/connection.js';
import { storeFromEnv } from '../vision/store.js';
import { awaitedByTool, robotTarget, withRobotEyes } from './look.js';

const tool = {
  name: 'vision_look_at',
  description: 'See a picture.',
  parameters: { type: 'object', properties: { image: { type: 'string', description: 'An image id.' } } },
  execute: async (_id: string, params: unknown) => ({ stored: params }),
};

describe('robot eyes', () => {
  it('reads robot ids and leaves stored ones alone', () => {
    expect(robotTarget('robot')).toEqual({ t: 'picture' });
    expect(robotTarget('robot: potted plant')).toEqual({ t: 'picture', what: 'potted plant' });
    expect(robotTarget('robot:-40,10')).toEqual({ t: 'picture', az: -40, el: 10 });
    expect(robotTarget('img_7f3a2c')).toBeNull();
    expect(robotTarget('robotics')).toBeNull();
  });

  it('adds them to the one image tool only when there is a robot', async () => {
    const vision = {} as never;
    expect(withRobotEyes([tool], vision, { destination: () => null })).toEqual([tool]);
    const [look] = withRobotEyes([tool], vision, { destination: () => 'robot' });
    expect(look.name).toBe('vision_look_at');
    expect(look.parameters.properties.image.description).toContain('robot:forward');
    expect(await look.execute('1', { image: 'img_1' })).toEqual({ stored: { image: 'img_1' } });
  });

  it('gives up with a reason when no picture comes', async () => {
    const sent: any[] = [];
    const [look] = withRobotEyes([tool], {} as never, {
      destination: () => 'robot',
      send: async (to, intent) => void sent.push([to, intent]),
      waitMs: 0,
    });
    expect(look.execute('1', { image: 'robot:lamp' })).rejects.toThrow('has not answered');
    expect(sent[0][1]).toMatchObject({ t: 'picture', what: 'lamp' });
  });

  it('waits for the picture, keeps it from the conversation meanwhile, and saves it as an ordinary image', async () => {
    initTestSessionDb();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'look-'));
    fs.mkdirSync(path.join(root, 'inbox', 'm1'), { recursive: true });
    // the smallest thing that reads as a 2x2 JPEG: start of image, a frame header, end of image
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x02, 0x00, 0x02, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9]);
    fs.writeFileSync(path.join(root, 'inbox', 'm1', 'robot.jpg'), jpeg);
    let hidden: boolean | null = null;
    try {
      const vision = { store: storeFromEnv({ NANOCLAW_VISION_DIR: path.join(root, 'images') })!, detector: null };
      const [look] = withRobotEyes([tool], vision, {
        destination: () => 'robot',
        workspaceRoot: root,
        send: async (_to, intent) => {
          const content = JSON.stringify({ text: '[robot] turned to lamp: centred', requestId: intent.ref, attachments: [{ localPath: 'inbox/m1/robot.jpg' }] });
          getInboundDb()
            .prepare(`INSERT INTO messages_in (id, seq, kind, timestamp, status, "trigger", content) VALUES ('m1', 2, 'chat', datetime('now'), 'pending', 1, ?)`)
            .run(content);
          hidden = getPendingMessages().every(awaitedByTool);
        },
      });
      const result = (await look.execute('1', { image: 'robot:lamp' })) as { content: Array<{ type: string; text?: string }> };
      expect(hidden).toBe(true);
      expect(result.content[0].text).toContain('turned to lamp: centred');
      expect(result.content[0].text).toContain('img_');
      expect(result.content[1].type).toBe('image');
      expect(getPendingMessages()).toEqual([]);
    } finally {
      closeSessionDb();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
