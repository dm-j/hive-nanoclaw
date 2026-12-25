/**
 * Decode, measure and crop images with the Photon wasm module that the Pi SDK already ships (pinned exactly by the SDK, so the lockfile
 * decides its version). Resolved from the SDK's own location rather than imported by name: it is the SDK's dependency, not ours.
 */
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { sniffImageMime } from '../providers/pi-images.js';

type Photon = {
  PhotonImage: {
    new_from_byteslice(b: Uint8Array): PhotonImg;
    new (raw: Uint8Array, w: number, h: number): PhotonImg;
  };
  crop(img: PhotonImg, x1: number, y1: number, x2: number, y2: number): PhotonImg;
  resize(img: PhotonImg, w: number, h: number, filter: number): PhotonImg;
};
type PhotonImg = {
  get_width(): number;
  get_height(): number;
  get_bytes(): Uint8Array;
  get_bytes_jpeg(quality: number): Uint8Array;
  free(): void;
};

let cached: Photon | null = null;
export function photon(): Photon {
  if (cached) return cached;
  // The SDK's package only exports an ES entry, so resolve it as a module URL and then require its sibling from that location.
  const fromSdk = createRequire(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent')));
  cached = fromSdk('@silvia-odwyer/photon-node') as Photon;
  return cached;
}

/** Longest side allowed for an image we decode (a decompression bomb guard: the file size cap alone does not bound the pixels). */
export const MAX_PIXELS = 40_000_000;

export interface Dim {
  w: number;
  h: number;
}

/** Width and height from the header only, without decoding. null if the type or header is not understood. */
export function dimensions(b: Uint8Array): Dim | null {
  const mime = sniffImageMime(b);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  try {
    if (mime === 'image/png') return b.length >= 24 ? { w: dv.getUint32(16), h: dv.getUint32(20) } : null;
    if (mime === 'image/gif') return b.length >= 10 ? { w: dv.getUint16(6, true), h: dv.getUint16(8, true) } : null;
    if (mime === 'image/jpeg') {
      for (let i = 2; i + 9 < b.length; ) {
        if (b[i] !== 0xff) {
          i++;
          continue;
        }
        const m = b[i + 1];
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { h: dv.getUint16(i + 5), w: dv.getUint16(i + 7) };
        if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) i += 2;
        else i += 2 + dv.getUint16(i + 2);
      }
      return null;
    }
    if (mime === 'image/webp') {
      const kind = String.fromCharCode(b[12], b[13], b[14], b[15]);
      if (kind === 'VP8X' && b.length >= 30) return { w: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), h: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)) };
      if (kind === 'VP8 ' && b.length >= 30) return { w: dv.getUint16(26, true) & 0x3fff, h: dv.getUint16(28, true) & 0x3fff };
      if (kind === 'VP8L' && b.length >= 25) {
        const v = dv.getUint32(21, true);
        return { w: (v & 0x3fff) + 1, h: ((v >> 14) & 0x3fff) + 1 };
      }
    }
  } catch {
    return null;
  }
  return null;
}

export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Grow a box by a fraction of its own size on each side, clamped to the image, rounded outward to whole pixels. */
export function padBox(b: Box, margin: number, d: Dim): Box {
  const mx = (b.x1 - b.x0) * margin;
  const my = (b.y1 - b.y0) * margin;
  return {
    x0: Math.max(0, Math.floor(b.x0 - mx)),
    y0: Math.max(0, Math.floor(b.y0 - my)),
    x1: Math.min(d.w, Math.ceil(b.x1 + mx)),
    y1: Math.min(d.h, Math.ceil(b.y1 + my)),
  };
}

export interface Cropped {
  bytes: Uint8Array;
  mime: 'image/jpeg';
  w: number;
  h: number;
}

/** Crop to a box (pixels, already clamped) and encode as JPEG. Throws on an image that cannot be decoded. */
export function cropToJpeg(src: Uint8Array, box: Box, quality = 92): Cropped {
  const d = dimensions(src);
  if (!d || d.w * d.h > MAX_PIXELS) throw new Error('image is not decodable or is too large');
  const p = photon();
  const img = p.PhotonImage.new_from_byteslice(src);
  try {
    const x1 = Math.min(Math.max(0, Math.floor(box.x0)), img.get_width() - 1);
    const y1 = Math.min(Math.max(0, Math.floor(box.y0)), img.get_height() - 1);
    const x2 = Math.min(img.get_width(), Math.max(x1 + 1, Math.ceil(box.x1)));
    const y2 = Math.min(img.get_height(), Math.max(y1 + 1, Math.ceil(box.y1)));
    const c = p.crop(img, x1, y1, x2, y2);
    try {
      return { bytes: c.get_bytes_jpeg(quality), mime: 'image/jpeg', w: c.get_width(), h: c.get_height() };
    } finally {
      c.free();
    }
  } finally {
    img.free();
  }
}

/** The longest side of a picture sent on: what the model itself is shown. */
export const SHOWN_SIDE = 640;

const LANCZOS3 = 5; // Photon's SamplingFilter

/** As JPEG, scaled down to fit `side` x `side`. Never enlarged, never padded. */
export function fitToJpeg(src: Uint8Array, side = SHOWN_SIDE, quality = 90): Cropped {
  const d = dimensions(src);
  if (!d || d.w * d.h > MAX_PIXELS) throw new Error('image is not decodable or is too large');
  const p = photon();
  const img = p.PhotonImage.new_from_byteslice(src);
  try {
    const scale = Math.min(1, side / Math.max(img.get_width(), img.get_height()));
    const w = Math.max(1, Math.round(img.get_width() * scale));
    const h = Math.max(1, Math.round(img.get_height() * scale));
    const out = scale < 1 ? p.resize(img, w, h, LANCZOS3) : img;
    try {
      return { bytes: out.get_bytes_jpeg(quality), mime: 'image/jpeg', w, h };
    } finally {
      if (out !== img) out.free();
    }
  } finally {
    img.free();
  }
}
