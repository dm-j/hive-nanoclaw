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
  "SCHEDULING (ncl tasks create): when the task fires you wake in a NEW session that has none of this conversation. The only thing you will see is the --prompt text. " +
  "So write --prompt as a complete, self-contained instruction to your future self: what to do, who the user is, what to say, and which destination to send it to. " +
  "Plain text you write during a task run is NOT delivered to anyone; only the send_message tool delivers. " +
  "For a reminder, do not write the bare word or phrase: write e.g. --prompt \"Reminder the user asked for at 12:08: use send_message to <destination> with the text 'boop'.\" " +
  "Take <destination> from your own destinations list for the conversation you were asked in.";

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
