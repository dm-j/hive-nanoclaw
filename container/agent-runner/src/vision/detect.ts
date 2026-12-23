/**
 * Object detection for pictures Lumen is shown. The detector is a service on a model machine; what comes back is untrusted and is
 * validated here before anything uses it: finite numbers, boxes clamped into the image, a bounded count, and labels reduced to
 * plain words (they become ids and are printed into the prompt).
 *
 * Wire format (POST <url>/detect, body = the image bytes, content-type = its type):
 *   {"detections":[{"label":"dog","conf":0.93,"box":[x0,y0,x1,y1]}, ...]}   pixel coordinates of the image that was sent
 */
import type { Dim } from './image-ops.js';

export interface Detection {
  id: string;
  label: string;
  conf: number;
  box: [number, number, number, number];
}

export interface Detector {
  readonly name: string;
  /** null = the detector could not be used (down, slow, nonsense). Never throws. */
  detect(bytes: Uint8Array, mime: string, dim: Dim, id?: string): Promise<Detection[] | null>;
}

export const MAX_DETECTIONS = 40;
export const MIN_CONF = 0.2;

/** A label as a short lowercase word usable in an id, or null if nothing usable is left. */
export function cleanLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 24);
  return s || null;
}

/** Validate a detector's answer for an image of the given size. Ids are label plus a running number per label, best first. */
export function validateDetections(raw: unknown, dim: Dim): Detection[] | null {
  const list = (raw as { detections?: unknown } | null)?.detections;
  if (!Array.isArray(list)) return null;
  const items: Array<Omit<Detection, 'id'>> = [];
  for (const d of list) {
    const label = cleanLabel((d as { label?: unknown })?.label);
    const conf = (d as { conf?: unknown })?.conf;
    const b = (d as { box?: unknown })?.box;
    if (!label || typeof conf !== 'number' || !Number.isFinite(conf) || conf < MIN_CONF || conf > 1) continue;
    if (!Array.isArray(b) || b.length !== 4 || !b.every((n) => typeof n === 'number' && Number.isFinite(n))) continue;
    const x0 = Math.max(0, Math.min(b[0], b[2]));
    const y0 = Math.max(0, Math.min(b[1], b[3]));
    const x1 = Math.min(dim.w, Math.max(b[0], b[2]));
    const y1 = Math.min(dim.h, Math.max(b[1], b[3]));
    if (x1 - x0 < 2 || y1 - y0 < 2) continue;
    items.push({ label, conf: Math.round(conf * 1000) / 1000, box: [Math.round(x0), Math.round(y0), Math.round(x1), Math.round(y1)] });
  }
  items.sort((a, b) => b.conf - a.conf);
  const counts = new Map<string, number>();
  return items.slice(0, MAX_DETECTIONS).map((d) => {
    const n = (counts.get(d.label) ?? 0) + 1;
    counts.set(d.label, n);
    return { id: `${d.label}${n}`, ...d };
  });
}

export class HttpDetector implements Detector {
  readonly name: string;
  constructor(
    private readonly url: string,
    private readonly timeoutMs = 60_000,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.name = 'http';
  }

  async detect(bytes: Uint8Array, mime: string, dim: Dim): Promise<Detection[] | null> {
    try {
      const res = await this.fetchImpl(`${this.url.replace(/\/+$/, '')}/detect`, {
        method: 'POST',
        headers: { 'content-type': mime },
        body: bytes as unknown as BodyInit,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) return null;
      const text = await res.text();
      if (text.length > 256 * 1024) return null;
      return validateDetections(JSON.parse(text), dim);
    } catch {
      return null;
    }
  }
}

/**
 * A detector that asks the host: the shim `vision/detect` reads the picture from the store by id and calls the detector service from the host
 * (which can reach the model machine; the agent container cannot). `call` returns the shim's stdout, or null if the shim is not granted or failed.
 */
export class ShimDetector implements Detector {
  readonly name = 'shim';
  constructor(private readonly call: (args: { image: string }) => Promise<string | null>) {}

  async detect(_bytes: Uint8Array, _mime: string, dim: Dim, id?: string): Promise<Detection[] | null> {
    if (!id) return null;
    try {
      const out = await this.call({ image: id });
      if (!out || out.length > 256 * 1024) return null;
      return validateDetections(JSON.parse(out), dim);
    } catch {
      return null;
    }
  }
}

/** From the environment: a detector, or null when none is configured (pictures then go in without detections). */
export function detectorFromEnv(env: Record<string, string | undefined>, viaShim?: ShimDetector['call']): Detector | null {
  if (env.NANOCLAW_VISION_DETECTOR?.trim() === 'shim') return viaShim ? new ShimDetector(viaShim) : null;
  const url = env.NANOCLAW_VISION_DETECTOR_URL?.trim();
  if (!url) return null;
  const t = Number(env.NANOCLAW_VISION_DETECTOR_TIMEOUT_MS);
  return new HttpDetector(url, Number.isFinite(t) && t >= 1000 && t <= 600_000 ? t : 60_000);
}
