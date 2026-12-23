import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { beforeAll, describe, expect, test } from 'bun:test';

import { acceptToolImage, imagesFromRows, insideRoot, sniffImageMime } from './pi-images.js';
import { toPiContent } from './pi.js';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest-of-png')]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jfif')]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([1, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);
const GIF = Buffer.from('GIF89a-data');
const TXT = Buffer.from('just some text, not an image');

let root: string;
const row = (atts: unknown) => ({ content: JSON.stringify({ text: 'hi', attachments: atts }) });

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-img-'));
  fs.mkdirSync(path.join(root, 'inbox'));
  fs.writeFileSync(path.join(root, 'inbox', 'a.png'), PNG);
  fs.writeFileSync(path.join(root, 'inbox', 'b.jpg'), JPG);
  fs.writeFileSync(path.join(root, 'inbox', 'liar.png'), TXT); // named like an image, is not one
  fs.writeFileSync(path.join(root, 'inbox', 'photo.dat'), WEBP); // an image with a useless name
  fs.writeFileSync(path.join(root, 'inbox', 'big.png'), Buffer.concat([PNG, Buffer.alloc(6 * 1024 * 1024)]));
  fs.writeFileSync(path.join(path.dirname(root), 'outside-secret.png'), PNG);
});

describe('sniffImageMime', () => {
  test('recognises the four formats from the first bytes only', () => {
    expect(sniffImageMime(PNG)).toBe('image/png');
    expect(sniffImageMime(JPG)).toBe('image/jpeg');
    expect(sniffImageMime(GIF)).toBe('image/gif');
    expect(sniffImageMime(WEBP)).toBe('image/webp');
    expect(sniffImageMime(TXT)).toBeNull();
    expect(sniffImageMime(Buffer.alloc(0))).toBeNull();
    expect(sniffImageMime(Buffer.from([0x89, 0x50]))).toBeNull(); // truncated
    expect(sniffImageMime(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull(); // SVG is script-capable: not accepted
  });
});

describe('imagesFromRows', () => {
  test('reads image attachments, naming the type from the bytes, not the file name', () => {
    const r = imagesFromRows([row([{ localPath: 'inbox/a.png' }, { localPath: 'inbox/photo.dat' }])], root);
    expect(r.images.map((i) => i.mimeType)).toEqual(['image/png', 'image/webp']);
    expect(Buffer.from(r.images[0].data, 'base64').equals(PNG)).toBe(true);
    expect(r.dropped).toEqual([]);
  });

  test('a file that is not an image is skipped silently (the prompt already names it); a liar is not sent', () => {
    expect(imagesFromRows([row([{ localPath: 'inbox/liar.png' }])], root)).toEqual({ images: [], dropped: [] });
  });

  test('paths that leave the root are refused: traversal, absolute, and a symlink out', () => {
    const outside = path.join(path.dirname(root), 'outside-secret.png');
    const r = imagesFromRows([row([{ localPath: '../outside-secret.png' }, { localPath: outside }, { localPath: '/etc/passwd' }])], root);
    expect(r.images).toEqual([]);
    expect(r.dropped.length).toBe(3);
    try {
      fs.symlinkSync(outside, path.join(root, 'inbox', 'link.png'));
    } catch {
      return; // symlinks need privilege on some systems; the other cases above still hold
    }
    expect(imagesFromRows([row([{ localPath: 'inbox/link.png' }])], root)).toEqual({ images: [], dropped: ['path'] });
  });

  test('too big, too many, missing, a directory', () => {
    expect(imagesFromRows([row([{ localPath: 'inbox/big.png' }])], root).dropped).toEqual(['too-big']);
    expect(imagesFromRows([row([{ localPath: 'inbox/nope.png' }])], root).dropped).toEqual(['path']);
    expect(imagesFromRows([row([{ localPath: 'inbox' }])], root).dropped).toEqual(['not-a-file']);
    const five = Array.from({ length: 5 }, () => ({ localPath: 'inbox/a.png' }));
    const r = imagesFromRows([row(five)], root);
    expect(r.images.length).toBe(4);
    expect(r.dropped).toEqual(['too-many']);
  });

  test('malformed rows and attachments are ignored', () => {
    expect(imagesFromRows([{ content: 'not json' }, row(undefined), row('x'), row([null, {}, { localPath: 5 }])], root)).toEqual({ images: [], dropped: [] });
  });
});

describe('insideRoot', () => {
  test('the root itself is not a file inside it', () => {
    expect(insideRoot(root, '.')).toBe(false);
    expect(insideRoot(root, 'inbox/a.png')).toBe(true);
  });
});

describe('acceptToolImage', () => {
  const ok = (b: Buffer, mimeType?: string) => acceptToolImage({ data: b.toString('base64'), mimeType });
  test('accepts a real image and uses the sniffed type', () => {
    expect(ok(PNG, 'image/png')).toEqual({ type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' });
    expect(ok(PNG)).toMatchObject({ mimeType: 'image/png' });
  });
  test('refuses what is not one', () => {
    expect(ok(PNG, 'image/jpeg')).toBe('type-mismatch');
    expect(ok(TXT, 'image/png')).toBe('not-an-image');
    expect(acceptToolImage({})).toBe('no-data');
    expect(acceptToolImage({ data: '' })).toBe('no-data');
    expect(acceptToolImage({ data: 'not base64!!' })).toBe('bad-base64');
    expect(acceptToolImage({ data: 'abc' })).toBe('bad-base64');
    expect(acceptToolImage({ data: Buffer.concat([PNG, Buffer.alloc(6 * 1024 * 1024)]).toString('base64') })).toBe('too-big');
    expect(acceptToolImage({ data: 'A'.repeat(50_000_000) })).toBe('too-big'); // refused by length, never decoded
  });
});

describe('toPiContent', () => {
  const res = { content: [{ type: 'text', text: 'saw it' }, { type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' }] };
  test('with images on: the image is passed through and the text marks its place', () => {
    const r = toPiContent(res, { images: true });
    expect(r.images.length).toBe(1);
    expect(r.text).toBe('saw it\n[image]');
  });
  test('with images off (the default): named in the text, nothing passed', () => {
    const r = toPiContent(res);
    expect(r.images).toEqual([]);
    expect(r.text).toContain('[image content omitted: this model is not configured for images]');
  });
  test('a bad image block is named with the reason, not passed', () => {
    const r = toPiContent({ content: [{ type: 'image', data: 'zzz', mimeType: 'image/png' }] }, { images: true });
    expect(r.images).toEqual([]);
    expect(r.text).toBe('[image content omitted: bad-base64]');
  });
  test('other block types and errors behave as before', () => {
    expect(toPiContent({ content: [{ type: 'resource' }], isError: true })).toEqual({ text: '[resource content]', images: [], isError: true });
    expect(toPiContent({})).toEqual({ text: '', images: [], isError: false });
  });
  test('no more than the limit pass through', () => {
    const many = { content: Array.from({ length: 6 }, () => ({ type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' })) };
    expect(toPiContent(many, { images: true }).images.length).toBe(4);
  });
});
