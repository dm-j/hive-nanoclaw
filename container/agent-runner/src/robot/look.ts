/**
 * Looking through the robot is a kind of image: the deployment's one image tool (`vision_look_at`, or the built-in `look_at`) also takes `robot`
 * ids. The robot turns if asked, its picture comes back as a message on the `reachy` channel, and the tool waits for it, saves it like any picture
 * and answers with an ordinary image id.
 */
import { findCliResponse, markCompleted } from '../db/messages-in.js';
import { imagesFromRows } from '../providers/pi-images.js';
import { dimensions } from '../vision/image-ops.js';
import { describeSidecar } from '../vision/lookat.js';
import type { Vision } from '../vision/pi-vision.js';
import { queue, robotDestination } from './pi-robot.js';

const WAIT_MS = 20_000; // a turn and a picture take a few seconds
const POLL_MS = 200;
const LOOK_TOOLS = ['vision_look_at', 'look_at'];

/** Requests a tool is waiting on. Their replies are for the tool, not for the conversation; a reply that comes too late is an ordinary message. */
const awaited = new Set<string>();

export function awaitedByTool(row: { content: string }): boolean {
  if (!awaited.size) return false;
  try {
    return awaited.has((JSON.parse(row.content) as { requestId?: string }).requestId ?? '');
  } catch {
    return false;
  }
}

/** `robot`, `robot:lamp`, `robot:forward`, `robot:40` or `robot:40,-10` as a request to the robot. Null: not a robot id. */
export function robotTarget(image: unknown): Record<string, unknown> | null {
  if (typeof image !== 'string') return null;
  const m = /^\s*robot\s*(?::\s*(.*?))?\s*$/i.exec(image);
  if (!m) return null;
  const rest = m[1] ?? '';
  if (!rest) return { t: 'picture' };
  const degrees = /^(-?\d+(?:\.\d+)?)(?:\s*,\s*(-?\d+(?:\.\d+)?))?$/.exec(rest);
  return degrees ? { t: 'picture', az: Number(degrees[1]), el: Number(degrees[2] ?? 0) } : { t: 'picture', what: rest };
}

interface Tool {
  name: string;
  description: string;
  parameters: { properties: Record<string, { type: string; description: string }> };
  execute(id: string, params: unknown): Promise<unknown>;
}

export interface Seams {
  send: typeof queue;
  destination: () => string | null;
  workspaceRoot: string;
  waitMs: number;
}

async function capture(v: Vision, intent: Record<string, unknown>, platformId: string, s: Seams) {
  const ref = `look-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  awaited.add(ref);
  try {
    await s.send(platformId, { ...intent, ref });
    const deadline = Date.now() + s.waitMs;
    while (Date.now() < deadline) {
      const row = findCliResponse(ref);
      if (row) {
        const content = JSON.parse(row.content) as { text?: string };
        const picture = imagesFromRows([row], s.workspaceRoot).images[0];
        markCompleted([row.id]);
        const said = String(content.text ?? '').replace(/^\[robot\]\s*/, '');
        if (!picture) throw new Error(said || 'the robot sent no picture');
        const bytes = Buffer.from(picture.data, 'base64');
        const dim = dimensions(bytes);
        if (!dim) throw new Error('the robot sent a picture that cannot be read');
        const sc = await v.store.put({ id: v.store.newId(), bytes, mime: picture.mimeType, dim, parent: null, cropBox: null, source: 'robot', detector: v.detector });
        return { id: sc.image, said, text: describeSidecar(sc), picture };
      }
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
    throw new Error('the robot has not answered yet; if it does, its picture will arrive as a message');
  } finally {
    awaited.delete(ref);
  }
}

/** Give the image tool its `robot` ids, when there is a robot to look through. */
export function withRobotEyes(tools: any[], v: Vision | null, seams: Partial<Seams> = {}): any[] {
  const s: Seams = { send: queue, destination: robotDestination, workspaceRoot: process.env.NANOCLAW_WORKSPACE_ROOT || '/workspace', waitMs: WAIT_MS, ...seams };
  const at = tools.findIndex((t: Tool) => LOOK_TOOLS.includes(t.name));
  const platformId = v && at >= 0 ? s.destination() : null;
  if (!v || !platformId) return tools;
  const look = tools[at] as Tool;
  const image = look.parameters.properties.image;
  const wrapped: Tool = {
    ...look,
    description: `${look.description} Also use it to see something through the robot.`,
    parameters: {
      ...look.parameters,
      properties: {
        ...look.parameters.properties,
        image: {
          ...image,
          description:
            `${image.description} Or the robot's eyes: robot (what it sees now), robot:lamp or robot:<a person's name> (it turns there first, and ` +
            'keeps facing a person), robot:forward (face front, stop following), robot:40 (degrees to its left; negative is right).',
        },
      },
    },
    async execute(id: string, params: unknown) {
      const p = (params ?? {}) as { image?: unknown; box?: unknown };
      const intent = robotTarget(p.image);
      if (!intent) return look.execute(id, params);
      const seen = await capture(v, intent, platformId, s);
      if (p.box !== undefined && p.box !== '') return look.execute(id, { image: seen.id, box: p.box });
      return {
        content: [{ type: 'text', text: `${seen.said}\n${seen.text}` }, seen.picture],
        details: {},
      };
    },
  };
  return tools.map((t, i) => (i === at ? wrapped : t));
}
