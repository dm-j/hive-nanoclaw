import { describe, expect, test } from 'bun:test';

import { nclPiTool, parseNclArgv } from './pi-ncl.js';

describe('pi ncl tool', () => {
  test('words become a command and flags, as the command line does', () => {
    expect(parseNclArgv(['groups', 'config', 'update', '--model', 'role/x', '--json'])).toEqual({
      command: 'groups-config-update',
      args: { model: 'role/x' },
      json: true,
    });
    expect(parseNclArgv(['tasks', 'list'])).toEqual({ command: 'tasks-list', args: {}, json: false });
    expect(parseNclArgv(['groups', 'restart', '--rebuild']).args).toEqual({ rebuild: true });
  });

  test('no command is an error', () => {
    expect(() => parseNclArgv(['--json'])).toThrow('missing command');
  });

  test('argv must be strings', async () => {
    const tool = nclPiTool() as { name: string; execute: (id: string, p: unknown) => Promise<unknown> };
    expect(tool.name).toBe('ncl');
    await expect(tool.execute('1', { argv: 'groups get' })).rejects.toThrow('array of strings');
    await expect(tool.execute('1', { argv: [1] })).rejects.toThrow('array of strings');
  });
});
