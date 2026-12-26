/**
 * The robot tools, offered only when a robot is one of the agent's destinations. A tool queues a message to it with a `robot` field; the host's
 * `reachy` channel forwards that, and the answer arrives later as a message. Nothing waits: a search takes up to a minute.
 */
import { getAllDestinations } from '../destinations.js';
import { writeMessageOut } from '../db/messages-out.js';
import { getCurrentInReplyTo } from '../db/session-state.js';
import { generateId } from '../mcp-tools/outbound.js';

type Intent = Record<string, unknown>;

async function queue(platformId: string, intent: Intent): Promise<void> {
  await writeMessageOut({
    id: generateId(),
    in_reply_to: getCurrentInReplyTo(),
    kind: 'chat',
    platform_id: platformId,
    channel_type: 'reachy',
    thread_id: null,
    content: JSON.stringify({ text: '', robot: intent }),
  });
}

function robotDestination(): string | null {
  try {
    return getAllDestinations().find((d) => d.type === 'channel' && d.channelType === 'reachy')?.platformId ?? null;
  } catch {
    return null; // no mailbox to ask: no robot
  }
}

export function robotPiTools(send: typeof queue = queue, destination: () => string | null = robotDestination): unknown[] {
  const platformId = destination();
  if (!platformId) return [];
  const tool = (name: string, description: string, properties: object, required: string[], intent: (p: any) => Intent) => ({
    name,
    label: name,
    description,
    parameters: { type: 'object', properties, required },
    async execute(_id: string, params: unknown) {
      await send(platformId, intent(params ?? {}));
      return { content: [{ type: 'text', text: 'Asked. The robot answers in a later message.' }], details: {} };
    },
  });
  return [
    tool(
      'robot_find',
      'Use when you need to know where something or someone is in the room with the robot.',
      {
        what: {
          type: 'string',
          description: "A kind of thing (cup, chair), a person's name, or everything to list what there is to see.",
        },
        all: { type: 'boolean', description: 'True to search the whole room and list every one; otherwise it stops at the first.' },
      },
      ['what'],
      (p) => ({ t: 'find', what: p.what, all: p.all === true }),
    ),
    tool(
      'robot_face',
      'Use when you want to see something with the robot, or have it face someone or somewhere.',
      {
        what: {
          type: 'string',
          description:
            'Something or someone it has found. The robot turns there and sends you a picture, saying where the thing is in it, ' +
            'to zoom into with your picture tools. A person it then keeps facing until you face another; forward stops that. ' +
            'Leave out what and az for the view now.',
        },
        az: { type: 'number', description: 'Instead of what: degrees left of straight ahead (negative: right).' },
        el: { type: 'number', description: 'With az: degrees up (negative: down).' },
      },
      [],
      (p) =>
        p.az === undefined ? (p.what ? { t: 'picture', what: p.what } : { t: 'picture' }) : { t: 'picture', az: p.az, el: p.el ?? 0 },
    ),
    {
      ...tool(
        'robot_express',
        "Use when you want to show a feeling or a reaction with the robot's body.",
        {
          name: {
            type: 'string',
            description:
              'One of: yes, no, curious, surprised, cheerful, confused, thoughtful, sad, proud, grateful, welcoming, laughing, attentive, ' +
              'understanding, uncertain, success, oops, tired, shy, loving.',
          },
        },
        ['name'],
        (p) => ({ t: 'expression', name: p.name }),
      ),
      // Nothing comes back from an expression unless it cannot be done.
      async execute(_id: string, params: unknown) {
        await send(platformId, { t: 'expression', name: (params as { name?: unknown } | null)?.name });
        return { content: [{ type: 'text', text: 'Sent to the robot.' }], details: {} };
      },
    },
    tool(
      'robot_labels',
      'Use when the robot cannot find or misnames a kind of thing, or to see which extra words it has been given.',
      {
        add: {
          type: 'array',
          items: { type: 'string' },
          description: 'Plain names of things to look for, such as potted plant or bookshelf. Ready in about a minute.',
        },
        remove: { type: 'array', items: { type: 'string' }, description: 'Words to drop. Give neither to list them.' },
      },
      [],
      (p) => ({ t: 'labels', add: p.add ?? [], remove: p.remove ?? [] }),
    ),
    tool('robot_stop', "Use when the robot's movement must stop now. A person has to reset it afterwards.", {}, [], () => ({ t: 'stop' })),
  ];
}
