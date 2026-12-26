import { describe, expect, it } from 'bun:test';

import { robotPiTools } from './pi-robot.js';

describe('robot tools', () => {
  it('are absent without a robot', () => {
    expect(robotPiTools(async () => {}, () => null)).toEqual([]);
  });

  it('queue what was asked and do not wait', async () => {
    const sent: unknown[] = [];
    const tools = robotPiTools(async (to, intent) => void sent.push([to, intent]), () => 'robot') as any[];
    const call = (name: string, params: object) => tools.find((t) => t.name === name).execute('1', params);
    expect(tools.map((t) => t.name)).toEqual(['robot_find', 'robot_face', 'robot_express', 'robot_picture', 'robot_labels', 'robot_stop']);
    const answer = await call('robot_find', { what: 'cup' });
    expect(answer.content[0].text).toContain('later message');
    await call('robot_face', { az: -40 });
    await call('robot_face', { what: 'monitor' });
    expect((await call('robot_express', { name: 'curious' })).content[0].text).toBe('Sent to the robot.');
    await call('robot_stop', {});
    expect(sent).toEqual([
      ['robot', { t: 'find', what: 'cup', all: false }],
      ['robot', { t: 'point', az: -40, el: 0 }],
      ['robot', { t: 'point', what: 'monitor' }],
      ['robot', { t: 'expression', name: 'curious' }],
      ['robot', { t: 'stop' }],
    ]);
  });
});
