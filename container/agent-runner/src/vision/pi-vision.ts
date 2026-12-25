/** Wiring of the image store, detector and `look_at` into the Pi provider. Off unless a store directory is configured. */
import { sendPictureBytes } from '../mcp-tools/outbound.js';
import { callShim } from '../mcp-tools/shims.js';
import { detectorFromEnv, type Detector } from './detect.js';
import { dimensions, fitToJpeg, MAX_PIXELS } from './image-ops.js';
import { describeSidecar, LookAt, recallSidecar } from './lookat.js';
import { storeFromEnv, type ImageStore } from './store.js';
import type { PiImage } from '../providers/pi-images.js';

export interface Vision {
  store: ImageStore;
  detector: Detector | null;
}

/** `NANOCLAW_VISION_DIR` names the store. Without it nothing is saved, no detector is called and there is no `look_at`. */
export function visionFromEnv(env: Record<string, string | undefined>): Vision | null {
  const store = storeFromEnv(env);
  return store ? { store, detector: detectorFromEnv(env, (args) => callShim('vision/detect', args)) } : null;
}

/**
 * Save each picture that arrived, detect objects in it, and say what is there: `notes` for this turn's prompt, `recall` (one short line per
 * saved picture) for the history. Never throws: a failure is reported in the text.
 */
export async function ingestArrivals(v: Vision, images: PiImage[], source: string): Promise<{ notes: string[]; recall: string[] }> {
  const notes: string[] = [];
  const recall: string[] = [];
  for (const img of images) {
    try {
      const bytes = Buffer.from(img.data, 'base64');
      const dim = dimensions(bytes);
      if (!dim || dim.w * dim.h > MAX_PIXELS) {
        notes.push('[a picture arrived but could not be saved (unreadable or too large)]');
        continue;
      }
      const sc = await v.store.put({ id: v.store.newId(), bytes, mime: img.mimeType, dim, parent: null, cropBox: null, source, detector: v.detector });
      notes.push(describeSidecar(sc));
      recall.push(recallSidecar(sc));
    } catch {
      notes.push('[a picture arrived but could not be saved]');
    }
  }
  return { notes, recall };
}

/** The `look_at` tool in the shape Pi wants. Tool text and schema are fixed: the tool list is part of the prompt prefix. */
export function lookAtPiTool(v: Vision): unknown {
  const la = new LookAt(v.store, v.detector);
  return {
    name: 'look_at',
    label: 'look_at',
    description:
      'Use when you need a closer look at part of a picture you were shown, or to see one of those pictures again. Give the image id and, to zoom, a box: a detection id from that image (such as mug1) or four fractions x0,y0,x1,y1 of the image. You get the zoomed picture and what is in it, and can zoom again.',
    parameters: {
      type: 'object',
      properties: {
        image: { type: 'string', description: 'An image id such as img_7f3a2c, or a zoom of one such as img_7f3a2c.mug1.' },
        box: { type: 'string', description: 'Optional. A detection id (mug1) or x0,y0,x1,y1 as fractions between 0 and 1. Leave out to see the whole image again.' },
      },
      required: ['image'],
    },
    async execute(_id: string, params: { image?: unknown; box?: unknown }) {
      const r = await la.run(params?.image, params?.box);
      if (!r.ok) throw new Error(r.reason);
      return { content: [{ type: 'text', text: describeSidecar(r.sidecar) }, { type: 'image', data: Buffer.from(r.bytes).toString('base64'), mimeType: r.mime }], details: {} };
    },
  };
}

/** The `send_picture` tool: a stored picture, or part of one, to a person, as a photo at the size the model itself is shown. */
export function sendPicturePiTool(v: Vision, send: typeof sendPictureBytes = sendPictureBytes): unknown {
  const la = new LookAt(v.store, v.detector);
  return {
    name: 'send_picture',
    label: 'send_picture',
    description: 'Use when someone should see a picture you have been shown, or one thing or part of it.',
    parameters: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Destination name.' },
        image: { type: 'string', description: 'An image id such as img_7f3a2c, or a zoom of one such as img_7f3a2c.mug1.' },
        box: { type: 'string', description: 'Optional, to send only part: an object id listed for that image (such as glass1), or x0,y0,x1,y1 as fractions between 0 and 1. Leave out to send the whole picture.' },
        text: { type: 'string', description: 'Optional caption.' },
      },
      required: ['to', 'image'],
    },
    async execute(_id: string, params: { to?: unknown; image?: unknown; box?: unknown; text?: unknown }) {
      const r = await la.run(params?.image, params?.box);
      if (!r.ok) throw new Error(r.reason);
      const picture = fitToJpeg(r.bytes);
      const sent = await send(String(params?.to ?? ''), `${r.id}.jpg`, picture.bytes, typeof params?.text === 'string' ? params.text : '');
      if ('error' in sent) throw new Error(sent.error);
      return { content: [{ type: 'text', text: `Sent ${r.id} (${picture.w}x${picture.h}) to ${sent.to}.` }], details: {} };
    },
  };
}
