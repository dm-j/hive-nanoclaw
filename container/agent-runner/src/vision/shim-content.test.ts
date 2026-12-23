import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, test } from 'bun:test';

import { ShimDetector } from './detect.js';
import { cropToJpeg, photon } from './image-ops.js';
import { shimContent } from './shim-content.js';
import { ImageStore, storeFromEnv } from './store.js';

function png(): Uint8Array {
  const raw = new Uint8Array(60 * 40 * 4).fill(200);
  const img = new (photon().PhotonImage)(raw, 60, 40);
  const b = img.get_bytes();
  img.free();
  return b;
}

async function storeWith(id: string): Promise<ImageStore> {
  const store = new ImageStore(fs.mkdtempSync(path.join(os.tmpdir(), 'shimc-')));
  await store.put({ id, bytes: png(), mime: 'image/png', dim: { w: 60, h: 40 }, parent: null, cropBox: null, source: null, detector: null });
  return store;
}

describe('shimContent', () => {
  test('plain output stays text, byte for byte', async () => {
    const store = await storeWith('img_aaaaaa');
    for (const s of ['hello', '', '{"a":1}', '[1,2]', '{broken', '{"hive_content":2,"images":[{"image":"img_aaaaaa"}]}']) {
      expect(shimContent(s, store)).toEqual([{ type: 'text', text: s }]);
    }
  });
  test('the envelope gives text plus the named pictures from the store', async () => {
    const store = await storeWith('img_aaaaaa');
    const c = shimContent(JSON.stringify({ hive_content: 1, text: 'found it', images: [{ image: 'img_aaaaaa' }] }), store);
    expect(c.length).toBe(2);
    expect(c[0]).toEqual({ type: 'text', text: 'found it' });
    expect(c[1]).toMatchObject({ type: 'image', mimeType: 'image/png' });
  });
  test('only ids in the store are read: paths, unknown ids and a missing store are reported, never followed', async () => {
    const store = await storeWith('img_aaaaaa');
    const env = (images: unknown[]) => JSON.stringify({ hive_content: 1, text: 't', images });
    const bad = shimContent(env([{ image: '../../etc/passwd' }, { image: '/etc/passwd' }, { image: 'img_bbbbbb' }, { image: 5 }, null]), store);
    expect(bad.length).toBe(1);
    expect((bad[0] as { text: string }).text).toContain('is not available');
    const none = shimContent(env([{ image: 'img_aaaaaa' }]), null);
    expect(none.length).toBe(1);
    expect((none[0] as { text: string }).text).toContain('img_aaaaaa is not available');
  });
  test('at most four pictures', async () => {
    const store = await storeWith('img_aaaaaa');
    const c = shimContent(JSON.stringify({ hive_content: 1, images: Array.from({ length: 9 }, () => ({ image: 'img_aaaaaa' })) }), store);
    expect(c.filter((x) => x.type === 'image').length).toBe(4);
  });
  test('storeFromEnv wants an absolute path', () => {
    expect(storeFromEnv({})).toBeNull();
    expect(storeFromEnv({ NANOCLAW_VISION_DIR: 'relative/dir' })).toBeNull();
    expect(storeFromEnv({ NANOCLAW_VISION_DIR: path.resolve(os.tmpdir()) })).not.toBeNull();
  });
});

describe('ShimDetector', () => {
  const dim = { w: 100, h: 80 };
  const ok = JSON.stringify({ detections: [{ label: 'dog', conf: 0.9, box: [10, 10, 50, 50] }] });
  test('asks the shim by image id and validates the answer like any detector', async () => {
    let asked: unknown;
    const d = new ShimDetector(async (a) => ((asked = a), ok));
    const r = await d.detect(new Uint8Array(1), 'image/png', dim, 'img_aaaaaa');
    expect(asked).toEqual({ image: 'img_aaaaaa' });
    expect(r![0].id).toBe('dog1');
  });
  test('no id, a failed shim, junk and a throw all give null', async () => {
    expect(await new ShimDetector(async () => ok).detect(new Uint8Array(1), 'image/png', dim)).toBeNull();
    expect(await new ShimDetector(async () => null).detect(new Uint8Array(1), 'image/png', dim, 'img_aaaaaa')).toBeNull();
    expect(await new ShimDetector(async () => '<html>').detect(new Uint8Array(1), 'image/png', dim, 'img_aaaaaa')).toBeNull();
    expect(await new ShimDetector(async () => { throw new Error('x'); }).detect(new Uint8Array(1), 'image/png', dim, 'img_aaaaaa')).toBeNull();
    expect(cropToJpeg).toBeTruthy();
  });
});
