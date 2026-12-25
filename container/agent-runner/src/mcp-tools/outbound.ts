/**
 * Queueing outbound messages: destinations and the outbox. Registers no tools, so code that only needs to send (the picture tool) can import it
 * without adding the core tools to a provider's tool list.
 */
import fs from 'fs';
import path from 'path';

import { findByName, getAllDestinations } from '../destinations.js';
import { writeMessageOut } from '../db/messages-out.js';
import { getCurrentInReplyTo, getCurrentReplyRoute } from '../db/session-state.js';
import { resolveDestinationThread } from '../db/session-routing.js';

function log(msg: string): void {
  console.error(`[mcp-tools] ${msg}`);
}

export function generateId(): string {
  return `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function destinationList(): string {
  const all = getAllDestinations();
  if (all.length === 0) return '(none)';
  return all.map((d) => d.name).join(', ');
}

/**
 * Resolve a destination name to routing fields.
 *
 * A channel destination is threaded like the poll loop's explicit deliveries:
 * the thread of the message being answered (the published reply stamp) when it
 * came from that channel, else that channel's latest inbound thread. An agent
 * destination never carries a thread.
 */
export function resolveRouting(
  to: string,
): { channel_type: string; platform_id: string; thread_id: string | null; resolvedName: string } | { error: string } {
  const dest = findByName(to);
  if (!dest) return { error: `Unknown destination "${to}". Known: ${destinationList()}` };
  if (dest.type === 'channel') {
    return {
      channel_type: dest.channelType!,
      platform_id: dest.platformId!,
      thread_id:
        resolveDestinationThread(dest.channelType!, dest.platformId!, getCurrentReplyRoute())?.threadId ?? null,
      resolvedName: to,
    };
  }
  return { channel_type: 'agent', platform_id: dest.agentGroupId!, thread_id: null, resolvedName: to };
}

type Routing = { channel_type: string; platform_id: string; thread_id: string | null; resolvedName: string };

/** Put one file in the outbox (`write` creates it at the path given) and queue the message that carries it. Returns the message id. */
export async function stageAndSend(routing: Routing, filename: string, write: (file: string) => void, text: string, extra: Record<string, unknown> = {}): Promise<string> {
  const id = generateId();
  const outboxDir = path.join('/workspace/outbox', id);
  fs.mkdirSync(outboxDir, { recursive: true });
  write(path.join(outboxDir, filename));
  await writeMessageOut({
    id,
    in_reply_to: getCurrentInReplyTo(),
    kind: 'chat',
    platform_id: routing.platform_id,
    channel_type: routing.channel_type,
    thread_id: routing.thread_id,
    content: JSON.stringify({ text, files: [filename], ...extra }),
  });
  return id;
}

/** Send a picture that is in memory, to be shown as a picture where the channel can (not as a file). */
export async function sendPictureBytes(to: string, filename: string, bytes: Uint8Array, text: string): Promise<{ to: string } | { error: string }> {
  if (!to) return { error: `to is required. Options: ${destinationList()}` };
  const routing = resolveRouting(to);
  if ('error' in routing) return { error: routing.error };
  const id = await stageAndSend(routing, filename, (file) => fs.writeFileSync(file, bytes), text, { asPhoto: true });
  log(`send_picture: ${id} → ${routing.resolvedName} (${filename})`);
  return { to: routing.resolvedName };
}
