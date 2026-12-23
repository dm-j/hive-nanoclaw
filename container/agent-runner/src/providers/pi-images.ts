/**
 * Images for the Pi provider: inbound attachments (staged to disk by the host) and image blocks in tool results.
 *
 * Both are untrusted input. Nothing here trusts a file name, a declared MIME type or a path: the type comes from the first
 * bytes, the path must stay inside the workspace root, and count and size are capped. Anything refused is dropped with a
 * reason the caller can log; it is never a reason to fail the turn.
 */
import fs from 'node:fs';
import path from 'node:path';

import type { MessageInRow } from '../db/messages-in.js';

export interface PiImage {
  type: 'image';
  data: string; // base64
  mimeType: string;
}

export interface ImageLimits {
  maxImages: number;
  maxBytes: number; // decoded size of one image
}

export const DEFAULT_IMAGE_LIMITS: ImageLimits = { maxImages: 4, maxBytes: 5 * 1024 * 1024 };

/** The image type from the first bytes, or null. Only the four formats model APIs commonly take. */
export function sniffImageMime(b: Uint8Array): string | null {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return 'image/gif';
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return null;
}

/** True when `candidate` resolves to a place inside `root` (after resolving symlinks when the file exists). */
export function insideRoot(root: string, candidate: string): boolean {
  let r: string;
  let c: string;
  try {
    r = fs.realpathSync(root);
    c = fs.realpathSync(path.resolve(root, candidate));
  } catch {
    return false;
  }
  const rel = path.relative(r, c);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export interface Collected {
  images: PiImage[];
  dropped: string[]; // short reasons, no content
}

/** Image attachments on the given inbound rows, read from disk under `root`. */
export function imagesFromRows(rows: Pick<MessageInRow, 'content'>[], root: string, limits: ImageLimits = DEFAULT_IMAGE_LIMITS): Collected {
  const images: PiImage[] = [];
  const dropped: string[] = [];
  for (const row of rows) {
    let atts: unknown;
    try {
      atts = (JSON.parse(row.content) as { attachments?: unknown }).attachments;
    } catch {
      continue;
    }
    if (!Array.isArray(atts)) continue;
    for (const a of atts as Array<{ localPath?: unknown }>) {
      if (typeof a?.localPath !== 'string' || !a.localPath) continue;
      if (!insideRoot(root, a.localPath)) {
        dropped.push('path');
        continue;
      }
      const file = path.resolve(root, a.localPath);
      let st: fs.Stats;
      try {
        st = fs.statSync(file);
      } catch {
        dropped.push('unreadable');
        continue;
      }
      if (!st.isFile()) {
        dropped.push('not-a-file');
        continue;
      }
      if (st.size > limits.maxBytes) {
        dropped.push('too-big');
        continue;
      }
      let buf: Buffer;
      try {
        buf = fs.readFileSync(file);
      } catch {
        dropped.push('unreadable');
        continue;
      }
      const mime = sniffImageMime(buf);
      if (!mime) continue; // some other kind of file: the prompt already names it
      if (images.length >= limits.maxImages) {
        dropped.push('too-many');
        continue;
      }
      images.push({ type: 'image', data: buf.toString('base64'), mimeType: mime });
    }
  }
  return { images, dropped };
}

const B64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** One image block from an MCP tool result, or a reason it was refused. */
export function acceptToolImage(block: { data?: unknown; mimeType?: unknown }, limits: ImageLimits = DEFAULT_IMAGE_LIMITS): PiImage | string {
  if (typeof block.data !== 'string' || block.data.length === 0) return 'no-data';
  // Reject by encoded length first so a huge string is never decoded.
  if (block.data.length > Math.ceil((limits.maxBytes * 4) / 3) + 4) return 'too-big';
  if (block.data.length % 4 !== 0 || !B64.test(block.data)) return 'bad-base64';
  const bytes = Buffer.from(block.data, 'base64');
  if (bytes.length > limits.maxBytes) return 'too-big';
  const mime = sniffImageMime(bytes);
  if (!mime) return 'not-an-image';
  if (typeof block.mimeType === 'string' && block.mimeType !== mime) return 'type-mismatch';
  return { type: 'image', data: block.data, mimeType: mime };
}
