/**
 * Pictures from shims. A shim's result is its stdout, text only. A shim that wants the model to SEE an image prints a JSON object instead:
 *
 *   {"hive_content":1, "text":"what it found", "images":[{"image":"img_7f3a2c.mug1"}, ...]}
 *
 * `images` names pictures in this deployment's image store (NANOCLAW_VISION_DIR) by id; nothing else is read, no path is ever taken from a shim,
 * and an id that is not in the store is reported in the text instead. Any other stdout is plain text, exactly as before.
 */
import { ImageStore } from './store.js';

export type ShimContent = Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>;

export const MAX_SHIM_IMAGES = 4;

export function shimContent(stdout: string, store: ImageStore | null): ShimContent {
  const plain: ShimContent = [{ type: 'text', text: stdout }];
  const s = stdout.trim();
  if (!s.startsWith('{')) return plain;
  let o: { hive_content?: unknown; text?: unknown; images?: unknown };
  try {
    o = JSON.parse(s);
  } catch {
    return plain;
  }
  if (o?.hive_content !== 1) return plain;
  const out: ShimContent = [{ type: 'text', text: typeof o.text === 'string' ? o.text : '' }];
  const refs = Array.isArray(o.images) ? o.images.slice(0, MAX_SHIM_IMAGES) : [];
  const notes: string[] = [];
  for (const r of refs) {
    const id = (r as { image?: unknown })?.image;
    const got = store && typeof id === 'string' ? store.bytes(id) : null;
    if (!got) {
      notes.push(`[image ${typeof id === 'string' ? id.slice(0, 60) : '?'} is not available]`);
      continue;
    }
    out.push({ type: 'image', data: Buffer.from(got.bytes).toString('base64'), mimeType: got.mime });
  }
  if (notes.length) (out[0] as { text: string }).text += `${out[0].type === 'text' && (out[0] as { text: string }).text ? '\n' : ''}${notes.join('\n')}`;
  return out;
}
