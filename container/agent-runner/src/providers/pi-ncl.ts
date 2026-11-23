/**
 * `ncl` for the Pi provider. A Claude agent runs the `ncl` command through its shell; Pi has no shell, so the same request goes
 * through the same transport (a `cli_request` system message and its `cli_response`) from inside the agent runner. The host
 * answers exactly as it does for the command: scope (`cli_scope`), approvals and guards are all host-side, nothing is decided here.
 * Only the Pi provider offers this tool, so Claude groups are unchanged.
 */
import { clearContainerToolInFlight, setContainerToolInFlight } from '../db/container-state.js';
import { getAgentMailbox } from '../mailbox/index.js';

const TIMEOUT_MS = 30_000;
const POLL_MS = 250;

type Frame = { ok: true; data: unknown; human?: string } | { ok: false; error: { code: string; message: string } };

/**
 * `["groups","config","update","--model","x"]` to a command and its args, as the CLI client does: positionals joined with
 * dashes (the host trims a trailing target id), `--key value` pairs, a bare `--flag` meaning true. `--json` is output format.
 * Mirrors `parseArgv` in cli/ncl.ts; keep the two in step.
 */
export function parseNclArgv(argv: string[]): { command: string; args: Record<string, unknown>; json: boolean } {
  const positional: string[] = [];
  const args: Record<string, unknown> = {};
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') json = true;
    else if (a.startsWith('--')) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) args[a.slice(2)] = true;
      else {
        args[a.slice(2)] = next;
        i++;
      }
    } else positional.push(a);
  }
  if (positional.length === 0) throw new Error('ncl: missing command (try ["help"])');
  return { command: positional.join('-'), args, json };
}

function render(frame: Frame, json: boolean): string {
  if (json) return JSON.stringify(frame, null, 2);
  if (!frame.ok) throw new Error(`error (${frame.error.code}): ${frame.error.message}`);
  if (frame.human !== undefined) return frame.human;
  return JSON.stringify(frame.data, null, 2);
}

export async function runNcl(argv: string[], signal?: AbortSignal): Promise<string> {
  const { command, args, json } = parseNclArgv(argv);
  const mailbox = getAgentMailbox();
  const id = `cli-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  setContainerToolInFlight('ncl', TIMEOUT_MS + 5_000); // a pending request is not a stuck container
  try {
    await mailbox.run(() =>
      mailbox.operations.writeMessageOut({
        id,
        kind: 'system',
        content: JSON.stringify({ action: 'cli_request', requestId: id, command, args }),
      }),
    );
    const deadline = Date.now() + TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error('ncl: cancelled');
      const frame = await mailbox.run(() => {
        const row = mailbox.operations.findCliResponse(id);
        if (!row) return null;
        mailbox.operations.markMessages([row.id], 'completed');
        return (JSON.parse(row.content) as { frame: Frame }).frame;
      });
      if (frame) return render(frame, json);
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
    throw new Error('ncl: command timed out after 30s (a command that needs approval waits for an admin; ask again later)');
  } finally {
    clearContainerToolInFlight();
  }
}

export const NCL_TOOL_DESCRIPTION =
  "Run a NanoClaw admin command, exactly like the `ncl` command line. Pass the words as `argv`, e.g. [\"help\"], " +
  "[\"groups\",\"get\"], [\"tasks\",\"list\",\"--json\"]. Your access is limited by your group's scope; run [\"help\"] to see what you can use. " +
  "SCHEDULING (ncl tasks create): a task you create in a chat comes back to THIS conversation when it is due, as a turn from 'Scheduler', with your history (and briefing) as usual, and your reply goes where this conversation's replies go. " +
  "So write --prompt as the instruction you will act on then, e.g. \"Tell the user: boop\". " +
  "A task with --script, or created with --isolated, runs instead in its own NEW session that has none of this conversation: there the --prompt is all you will see, " +
  "it must be complete (what to do, for whom), and plain text you write is NOT delivered; only the send_message tool delivers. " +
  "TIME ZONE: the server runs on a home zone, but you serve the owner wherever they are. When the owner tells you where they are (or that they are home again), run [\"timezone\",\"set\",\"--timezone\",\"<IANA id>\"] (\"\" for home). " +
  "The result lists the standing and upcoming events to review: follow its `review` text, and ask the owner once, in one message, before changing any task. [\"timezone\",\"show\"] shows the current and home zones.";

/** The tool as Pi takes it (same shape as the registered MCP tools). */
export function nclPiTool(): unknown {
  return {
    name: 'ncl',
    label: 'ncl',
    description: NCL_TOOL_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: { argv: { type: 'array', items: { type: 'string' }, description: 'The command and its flags, one word per element.' } },
      required: ['argv'],
    },
    async execute(_id: string, params: { argv?: unknown }, signal?: AbortSignal) {
      const argv = Array.isArray(params?.argv) && params.argv.every((x) => typeof x === 'string') ? (params.argv as string[]) : null;
      if (!argv) throw new Error('ncl: argv must be an array of strings');
      return { content: [{ type: 'text', text: await runNcl(argv, signal) }], details: {} };
    },
  };
}
