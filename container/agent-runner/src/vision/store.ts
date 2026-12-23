/**
 * The image store: originals, crops and their sidecars, as plain files in one directory.
 *
 *   <root>/img_7f3a2c.jpg          the original, exactly as received (never rewritten)
 *   <root>/img_7f3a2c.json         its sidecar (size, detections, where it came from)
 *   <root>/img_7f3a2c.mug1.jpg     a crop of box mug1, cut from the ORIGINAL
 *   <root>/img_7f3a2c.mug1.json    its sidecar (parent, crop box in the original's pixels, its own detections)
 *
 * Ids are the only thing a caller can name: a path never comes from the model, and an id is checked against a strict pattern.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { Detection, Detector } from './detect.js';
import type { Dim } from './image-ops.js';

export const ID_PATTERN = /^img_[0-9a-f]{6}(\.[a-z0-9_]{1,40}){0,4}$/;
const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

export interface Sidecar {
  image: string;
  w: number;
  h: number;
  mime: string;
  parent: string | null;
  crop_box: [number, number, number, number] | null; // where this crop sits in the ORIGINAL, in the original's pixels
  source: string | null; // where it came from (e.g. "telegram"), free text from our own code
  detections: Detection[] | null; // null: the detector was unavailable
  detector: string | null;
  made: string;
}

/** The deployment's image store (`NANOCLAW_VISION_DIR`, an absolute path), or null when it is not configured. */
export function storeFromEnv(env: Record<string, string | undefined>): ImageStore | null {
  const dir = env.NANOCLAW_VISION_DIR?.trim();
  return dir && path.isAbsolute(dir) ? new ImageStore(dir) : null;
}

export function idDepth(id: string): number {
  return id.split('.').length - 1;
}

export class ImageStore {
  constructor(
    readonly root: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private file(id: string, ext: string): string {
    if (!ID_PATTERN.test(id)) throw new Error('bad image id');
    return path.join(this.root, `${id}.${ext}`);
  }

  /** Write atomically: a half-written file is never seen (and Syncthing never syncs a partial one). */
  private write(file: string, data: string | Uint8Array): void {
    fs.mkdirSync(this.root, { recursive: true });
    const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, data, { mode: 0o644 });
    fs.renameSync(tmp, file);
  }

  newId(): string {
    for (;;) {
      const id = `img_${crypto.randomBytes(3).toString('hex')}`;
      if (!fs.existsSync(this.file(id, 'json'))) return id;
    }
  }

  async put(args: {
    id: string;
    bytes: Uint8Array;
    mime: string;
    dim: Dim;
    parent: string | null;
    cropBox: [number, number, number, number] | null;
    source: string | null;
    detector: Detector | null;
  }): Promise<Sidecar> {
    const ext = EXT[args.mime];
    if (!ext) throw new Error('unsupported image type');
    this.write(this.file(args.id, ext), args.bytes); // the picture first: a sidecar never points at nothing
    const detections = args.detector ? await args.detector.detect(args.bytes, args.mime, args.dim, args.id) : null;
    const sc: Sidecar = {
      image: args.id,
      w: args.dim.w,
      h: args.dim.h,
      mime: args.mime,
      parent: args.parent,
      crop_box: args.cropBox,
      source: args.source,
      detections,
      detector: args.detector?.name ?? null,
      made: this.now().toISOString(),
    };
    this.write(this.file(args.id, 'json'), JSON.stringify(sc, null, 2) + '\n');
    return sc;
  }

  sidecar(id: string): Sidecar | null {
    try {
      const sc = JSON.parse(fs.readFileSync(this.file(id, 'json'), 'utf8')) as Sidecar;
      return sc && sc.image === id ? sc : null;
    } catch {
      return null;
    }
  }

  bytes(id: string): { bytes: Uint8Array; mime: string } | null {
    const sc = this.sidecar(id);
    if (!sc || !EXT[sc.mime]) return null;
    try {
      return { bytes: fs.readFileSync(this.file(id, EXT[sc.mime])), mime: sc.mime };
    } catch {
      return null;
    }
  }

  /** How many images descend from `id` (crops, crops of crops). */
  descendants(id: string): number {
    try {
      return fs.readdirSync(this.root).filter((f) => f.startsWith(`${id}.`) && f.endsWith('.json')).length;
    } catch {
      return 0;
    }
  }
}
