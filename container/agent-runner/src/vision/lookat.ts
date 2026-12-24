/** `look_at`: view an image again, or zoom into a box of it. Crops are always cut from the original. */
import { type Detector } from './detect.js';
import { cropToJpeg, dimensions, MAX_PIXELS, padBox } from './image-ops.js';
import { ID_PATTERN, idDepth, ImageStore, type Sidecar } from './store.js';

export interface LookLimits {
  maxDepth: number; // crops of crops
  maxPerImage: number; // descendants of one original
  maxPerSession: number; // new crops made through one tool instance
  minSide: number; // smallest crop side in pixels
  margin: number; // fraction of the box added on every side
}

export const DEFAULT_LOOK_LIMITS: LookLimits = { maxDepth: 4, maxPerImage: 40, maxPerSession: 8, minSide: 32, margin: 0.08 };

export type LookResult =
  | { ok: true; id: string; sidecar: Sidecar; bytes: Uint8Array; mime: string; created: boolean }
  | { ok: false; reason: string };

const no = (reason: string): LookResult => ({ ok: false, reason });

/** "mug1" (a detection id) or "x0,y0,x1,y1" as fractions of the image. */
export function parseBox(box: unknown): { det: string } | { frac: [number, number, number, number] } | null {
  if (typeof box !== 'string') return null;
  const s = box.trim();
  if (/^[a-z0-9_]{1,40}$/.test(s)) return { det: s };
  const parts = s.split(',').map((p) => Number(p.trim()));
  if (parts.length !== 4 || !parts.every((n) => Number.isFinite(n) && n >= 0 && n <= 1)) return null;
  if (!(parts[2] > parts[0] && parts[3] > parts[1])) return null;
  return { frac: parts as [number, number, number, number] };
}

export class LookAt {
  private made = 0;
  constructor(
    private readonly store: ImageStore,
    private readonly detector: Detector | null,
    private readonly limits: LookLimits = DEFAULT_LOOK_LIMITS,
  ) {}

  async run(image: unknown, box: unknown): Promise<LookResult> {
    if (typeof image !== 'string' || !ID_PATTERN.test(image)) return no('that is not an image id (they look like img_7f3a2c)');
    const parent = this.store.sidecar(image);
    const orig = parent && this.store.bytes(image);
    if (!parent || !orig) return no(`no image ${image} here`);
    if (box === undefined || box === null || box === '') return { ok: true, id: image, sidecar: parent, bytes: orig.bytes, mime: orig.mime, created: false };

    const want = parseBox(box);
    if (!want) return no('box is a detection id from that image (such as mug1) or four fractions x0,y0,x1,y1 between 0 and 1');
    let name: string;
    let px: [number, number, number, number];
    if ('det' in want) {
      const d = parent.detections?.find((x) => x.id === want.det);
      if (!d) return no(`image ${image} has no detection ${want.det}${parent.detections ? '' : ' (no detections were made for it)'}`);
      name = d.id;
      px = d.box;
    } else {
      px = [want.frac[0] * parent.w, want.frac[1] * parent.h, want.frac[2] * parent.w, want.frac[3] * parent.h].map(Math.round) as typeof px;
      name = `r${px.join('_')}`;
    }

    const id = `${image}.${name}`;
    if (!ID_PATTERN.test(id)) return no(idDepth(image) + 1 > this.limits.maxDepth ? `already ${this.limits.maxDepth} zooms deep; go back to a shallower image` : 'that crop would have an invalid id');
    const existing = this.store.sidecar(id);
    const have = existing && this.store.bytes(id);
    if (existing && have) return { ok: true, id, sidecar: existing, bytes: have.bytes, mime: have.mime, created: false };

    if (idDepth(image) + 1 > this.limits.maxDepth) return no(`already ${this.limits.maxDepth} zooms deep; go back to a shallower image`);
    // Crops are cut from the ORIGINAL (the root of this image's chain), never from a crop or a downscale.
    const rootId = image.split('.')[0];
    const root = this.store.sidecar(rootId);
    const rootBytes = this.store.bytes(rootId);
    if (!root || !rootBytes) return no(`the original ${rootId} is missing`);
    const toOriginal = this.toRootBox(parent, px, root);
    if (!toOriginal) return no('could not place that box on the original');
    if (this.store.descendants(rootId) >= this.limits.maxPerImage) return no(`this picture already has ${this.limits.maxPerImage} crops`);
    if (this.made >= this.limits.maxPerSession) return no(`at most ${this.limits.maxPerSession} new crops at a time`);

    const dim = { w: root.w, h: root.h };
    if (dim.w * dim.h > MAX_PIXELS) return no('the original is too large to crop');
    const padded = padBox({ x0: toOriginal[0], y0: toOriginal[1], x1: toOriginal[2], y1: toOriginal[3] }, this.limits.margin, dim);
    if (padded.x1 - padded.x0 < this.limits.minSide || padded.y1 - padded.y0 < this.limits.minSide)
      return no(`that region is under ${this.limits.minSide} px on a side in the original; there is nothing more to see`);
    let crop;
    try {
      crop = cropToJpeg(rootBytes.bytes, padded);
    } catch (e) {
      return no(`could not cut that crop: ${(e as Error).message}`);
    }
    const cd = dimensions(crop.bytes) ?? { w: crop.w, h: crop.h };
    const sc = await this.store.put({
      id,
      bytes: crop.bytes,
      mime: crop.mime,
      dim: cd,
      parent: image,
      cropBox: [padded.x0, padded.y0, padded.x1, padded.y1],
      source: null,
      detector: this.detector,
    });
    this.made++;
    return { ok: true, id, sidecar: sc, bytes: crop.bytes, mime: crop.mime, created: true };
  }

  /** A box in `parent`'s pixels, as pixels of the original. Every crop is cut at 1:1 from the original, so a crop's offset is its crop_box corner. */
  private toRootBox(parent: Sidecar, b: [number, number, number, number], root: Sidecar): [number, number, number, number] | null {
    if (!parent.parent) return parent.image === root.image ? b : null;
    if (!parent.crop_box) return null;
    const [ox, oy] = parent.crop_box;
    return [b[0] + ox, b[1] + oy, b[2] + ox, b[3] + oy];
  }
}

/**
 * What stays in the conversation history about a picture. A projected session rebuilds its prompt from text each turn, so without this the
 * id is gone on the next turn and the picture cannot be looked at again. Ids only: `look_at` takes them, and the boxes are in the store.
 */
export function recallSidecar(sc: Sidecar): string {
  const found = sc.detections?.length ? ` Objects in it: ${sc.detections.map((d) => d.id).join(', ')}.` : '';
  return `[picture ${sc.image} (${sc.w}x${sc.h}) came with this message.${found} It is saved: look_at with this id shows it again, and with one of the object ids zooms to it.]`;
}

/** The text Lumen reads about an image: its id, size and what was found, boxes as fractions of the image. */
export function describeSidecar(sc: Sidecar): string {
  const head = `[image ${sc.image}: ${sc.w}x${sc.h}${sc.parent ? `, a zoom into ${sc.parent}` : ''}`;
  if (sc.detections === null) return `${head}; objects: not available]`;
  if (sc.detections.length === 0) return `${head}; no objects found]`;
  const f = (n: number, of: number) => (n / of).toFixed(3);
  const lines = sc.detections.map((d) => `  ${d.id} (${d.label}, ${d.conf}) box ${f(d.box[0], sc.w)},${f(d.box[1], sc.h)},${f(d.box[2], sc.w)},${f(d.box[3], sc.h)}`);
  return `${head}; objects (box = x0,y0,x1,y1 as fractions of the image):\n${lines.join('\n')}]`;
}

