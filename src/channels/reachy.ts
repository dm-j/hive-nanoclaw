/**
 * The `reachy` channel: a Reachy Mini robot as a place to talk. The host dials the robot's bridge (lumen-reachy, docs/bridge-protocol.md);
 * speech heard there arrives as messages, replies are spoken, and the agent's robot tools travel as outbound messages with a `robot` field.
 * Results (a search takes up to a minute) come back as messages.
 *
 * Dormant unless REACHY_BRIDGE_URL is set. Everything from the robot is untrusted input. Nothing here can move a joint: the robot decides.
 * It never sends `reset`: a latched robot stays latched until a person clears it.
 */
import { readEnvFile } from '../env.js';
import { log } from '../log.js';
import type { ChannelAdapter, ChannelDefaults, ChannelSetup, OutboundMessage } from './adapter.js';
import { registerChannelAdapter } from './channel-registry.js';

const PLATFORM_ID = 'robot';
const MAX_SAY = 1000;
const MAX_WHAT = 64;
const MAX_MESSAGE = 64 * 1024;
const MAX_PICTURE = 2 * 1024 * 1024; // a picture answer, as base64
const PING_MS = 1000;
const QUIET_MS = 5000;

export const REACHY_DEFAULTS: ChannelDefaults = {
  dm: { engageMode: 'pattern', engagePattern: '.', threads: false, unknownSenderPolicy: 'request_approval' },
  group: { engageMode: 'pattern', engagePattern: '.', threads: false, unknownSenderPolicy: 'request_approval' },
  mentions: 'never',
};

export interface Socket {
  readyState: number;
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
}

/** What the agent's tool asked for, checked here as well as on the robot. Null: not something we pass on. */
export function intentOf(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const what = typeof r.what === 'string' && r.what.trim() && r.what.trim().length <= MAX_WHAT ? r.what.trim() : null;
  const num = (v: unknown, max: number): v is number =>
    typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= max;
  if (r.t === 'stop') return { t: 'stop' };
  if (r.t === 'picture') {
    if (r.az !== undefined)
      return r.what === undefined && num(r.az, 180) && num(r.el ?? 0, 90)
        ? { t: 'picture', az: r.az, el: r.el ?? 0 }
        : null;
    return r.what === undefined ? { t: 'picture' } : what ? { t: 'picture', what } : null;
  }
  if (r.t === 'labels') {
    const words = (v: unknown): string[] | null =>
      v === undefined
        ? []
        : Array.isArray(v) &&
            v.length <= 10 &&
            v.every((w) => typeof w === 'string' && w.trim() && w.length <= MAX_WHAT)
          ? (v as string[]).map((w) => w.trim())
          : null;
    const add = words(r.add);
    const remove = words(r.remove);
    return add && remove ? { t: 'labels', add, remove } : null;
  }
  if (r.t === 'expression')
    return typeof r.name === 'string' && /^[a-z0-9_-]{1,40}$/i.test(r.name) ? { t: 'expression', name: r.name } : null;
  if (r.t === 'rest') return { t: 'rest' };
  if (r.t === 'find') return what ? { t: 'find', what, all: r.all === true } : null;
  if (r.t === 'point') {
    if (what && r.az === undefined) return { t: 'point', what };
    if (r.what === undefined && num(r.az, 180) && num(r.el ?? 0, 90)) return { t: 'point', az: r.az, el: r.el ?? 0 };
  }
  return null;
}

const clean = (v: unknown, max = 200): string =>
  String(v ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .slice(0, max);

/** A robot message as a line for the agent, or null if it is not one the agent needs. */
export function report(m: Record<string, unknown>, asked: Map<string, string>): string | null {
  const request = asked.get(String(m.id ?? '')) ?? '';
  if (m.t === 'find_done') {
    const matches = (Array.isArray(m.matches) ? m.matches.slice(0, 10) : []).map((x) => {
      const match = (x ?? {}) as Record<string, unknown>;
      return `${clean(match.text)}${match.seen_now === false ? ' (remembered, not seen this time)' : ''}`;
    });
    return `[robot] search for "${clean(m.what, MAX_WHAT)}": ${clean(m.result, 20)}${matches.length ? `. ${matches.join('; ')}` : ''}`;
  }
  if (m.t === 'labels_done') {
    if (m.result !== 'ok') return `[robot] the custom labels were not changed: ${clean(m.error)}`;
    const labels = (Array.isArray(m.labels) ? m.labels.slice(0, 40) : []).map((x) => clean(x, MAX_WHAT));
    const state = m.building === true ? ' (new ones can be found in about a minute)' : '';
    const error = m.error ? `. The last rebuild failed: ${clean(m.error)}` : '';
    return `[robot] custom labels: ${labels.join(', ') || 'none'}${state}${error}`;
  }
  if (m.t === 'point_done') return `[robot] turning to ${clean(m.text)}: ${clean(m.result, 20)}`;
  if (m.t === 'rest_done') return `[robot] going to rest: ${clean(m.result, 20)}`;
  if (m.t === 'stopped')
    return `[robot] stopped: ${clean(m.reason, 30)}${m.latched ? ' (it stays stopped until a person resets it)' : ''}`;
  if (m.t === 'error') return `[robot] could not ${request || 'do that'}: ${clean(m.code, 30)}`;
  return null;
}

export function createReachyAdapter(url: string, open: (url: string) => Socket): ChannelAdapter {
  let host: ChannelSetup | null = null;
  let socket: Socket | null = null;
  let welcomed = false;
  let closed = false;
  let backoff = 1000;
  let lastHeard = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let counter = 0;
  const asked = new Map<string, string>();
  const waiting = new Map<string, string>(); // our request id -> the reference a tool is waiting on
  const nextId = (): string => `h${Date.now().toString(36)}-${(counter++).toString(36)}`;

  const tell = (content: string, sender: string, attachments?: unknown[], requestId?: string): void => {
    void host?.onInbound(PLATFORM_ID, null, {
      id: `reachy-${nextId()}`,
      kind: 'chat',
      timestamp: new Date().toISOString(),
      content: {
        text: content,
        sender,
        senderId: 'reachy:room',
        senderName: sender,
        ...(attachments ? { attachments } : {}),
        ...(requestId ? { requestId } : {}),
      },
    });
  };

  const send = (message: Record<string, unknown>): boolean => {
    if (!socket || !welcomed || socket.readyState !== 1) return false;
    socket.send(JSON.stringify(message));
    return true;
  };

  const receive = (data: unknown): void => {
    if (typeof data !== 'string' || data.length > MAX_PICTURE) return;
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return;
    }
    lastHeard = Date.now();
    if (data.length > MAX_MESSAGE && m.t !== 'picture') return;
    if (m.t === 'welcome') {
      welcomed = true;
      backoff = 1000;
      log.info('Reachy robot connected', {
        robot: clean(m.robot, 40),
        ready: m.ready === true,
        latched: m.latched === true,
      });
    } else if (m.t === 'ping') {
      socket?.send(JSON.stringify({ t: 'pong', n: m.n }));
    } else if (m.t === 'utterance') {
      // Always marked as heard speech, so that nothing said in the room can pass for a result from the robot itself.
      const text = clean(m.text, MAX_SAY).trim();
      if (text) tell(`(heard in the room) ${text}`, m.identity ? clean(m.identity, 40) : 'someone in the room');
    } else if (m.t === 'picture') {
      // Only one that was asked for, and only a JPEG: nothing else from the robot becomes a file in the agent's inbox.
      const id = String(m.id ?? '');
      if (!asked.delete(id)) return;
      const ref = waiting.get(id);
      waiting.delete(id);
      if (m.result !== 'ok') {
        tell(`[robot] no picture: ${clean(m.text)}`, 'the robot', undefined, ref);
        return;
      }
      const bytes = typeof m.data === 'string' ? Buffer.from(m.data, 'base64') : null;
      if (!bytes || bytes[0] !== 0xff || bytes[1] !== 0xd8) return;
      const attachment = {
        type: 'image',
        name: `robot-${id}.jpg`,
        mimeType: 'image/jpeg',
        size: bytes.length,
        data: m.data,
      };
      tell(`[robot] ${clean(m.text)}`, 'the robot', [attachment], ref);
    } else {
      const line = report(m, asked);
      if (line) tell(line, 'the robot');
      if (m.t !== 'stopped') asked.delete(String(m.id ?? ''));
    }
  };

  const connect = (): void => {
    if (closed) return;
    welcomed = false;
    const s = open(url);
    socket = s;
    lastHeard = Date.now();
    s.onopen = () => s.send(JSON.stringify({ t: 'hello', v: 1, host: 'nanoclaw', want: ['state'] }));
    s.onmessage = (event) => receive(event.data);
    s.onerror = () => {};
    s.onclose = () => {
      if (socket !== s) return;
      socket = null;
      welcomed = false;
      if (closed) return;
      retry = setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 30_000);
    };
  };

  return {
    name: 'reachy',
    channelType: 'reachy',
    supportsThreads: false,
    defaults: REACHY_DEFAULTS,

    async setup(config: ChannelSetup): Promise<void> {
      host = config;
      closed = false;
      connect();
      let n = 0;
      timer = setInterval(() => {
        if (socket && Date.now() - lastHeard > QUIET_MS) socket.close();
        else send({ t: 'ping', n: n++ });
      }, PING_MS);
      config.onMetadata(PLATFORM_ID, 'Reachy robot', false);
    },

    async teardown(): Promise<void> {
      closed = true;
      if (timer) clearInterval(timer);
      if (retry) clearTimeout(retry);
      socket?.close();
      socket = null;
    },

    isConnected: () => welcomed,

    async deliver(
      _platformId: string,
      _threadId: string | null,
      message: OutboundMessage,
    ): Promise<string | undefined> {
      const content = (message.content ?? {}) as Record<string, unknown>;
      if (content.type === 'ask_question') {
        // An approval must never be given by voice.
        log.warn('Reachy: a card was not spoken', { kind: message.kind });
        return undefined;
      }
      if (content.robot !== undefined) {
        const intent = intentOf(content.robot);
        const given = (content.robot as { ref?: unknown }).ref;
        const ref = typeof given === 'string' && /^[\w-]{1,64}$/.test(given) ? given : undefined;
        if (!intent) {
          tell('[robot] that request was not understood; nothing was done', 'the robot', undefined, ref);
          return undefined;
        }
        const id = nextId();
        // Not retried later: a movement asked for now must not happen when the robot reappears.
        if (!send({ ...intent, id }))
          tell('[robot] the robot is not connected; nothing was done', 'the robot', undefined, ref);
        else {
          if (ref) waiting.set(id, ref);
          asked.set(id, intent.t === 'expression' ? `express ${String(intent.name)}` : String(intent.t));
          if (asked.size > 100) asked.delete(asked.keys().next().value as string);
        }
        return id;
      }
      const text =
        typeof content.text === 'string' ? content.text : typeof content.markdown === 'string' ? content.markdown : '';
      let rest = text.trim();
      if (!rest) return undefined;
      const id = nextId();
      for (let part = 0; rest && part < 8; part++) {
        // Break at a sentence end or a space where there is one.
        const window = rest.slice(0, MAX_SAY);
        const cut =
          rest.length <= MAX_SAY
            ? rest.length
            : Math.max(window.lastIndexOf('. ') + 1, window.lastIndexOf(' ')) || MAX_SAY;
        if (!send({ t: 'say', id: `${id}.${part}`, text: rest.slice(0, cut).trim() })) {
          throw new Error('the robot is not connected');
        }
        rest = rest.slice(cut).trim();
      }
      return id;
    },
  };
}

registerChannelAdapter('reachy', {
  factory: () => {
    const url = readEnvFile(['REACHY_BRIDGE_URL']).REACHY_BRIDGE_URL;
    if (!url) return null;
    if (!/^wss?:\/\//.test(url)) {
      log.error('REACHY_BRIDGE_URL must start with ws:// or wss://');
      return null;
    }
    return createReachyAdapter(url, (u) => new WebSocket(u) as unknown as Socket);
  },
  defaults: REACHY_DEFAULTS,
});
