# Hive footprint on upstream NanoClaw

What the `hive` branch changes relative to upstream, so an upstream merge is a checklist and not an archaeology project.
**Update this file in the same commit as any change to an upstream file.** The `hive-sync-upstream` skill (in hive-infra,
`.claude/skills/`) reads it: a conflict in a file that is not listed here means stop and report.

Base of the first Hive release (`hive-v0.1.0`): upstream `main` at `341b9927` (2026-11-18). Upstream release tags exist
(`v2026.11.0-rc.1` is the newest at the time of writing); prefer merging a tag to merging `main`.

## Modified upstream files (20)

Every edit is additive: with the Hive modules unused, behaviour is unchanged.

| File | Change | Why |
|---|---|---|
| `container/agent-runner/src/poll-loop.ts` | the task-forward call before the pre-task scripts (initial batch and follow-ups), and 2 lines: `messages: keep` on the initial `query()` input; `query.noteMessages?.(keep)` before a follow-up `push()` | projected sessions need the structured rows behind a prompt |
| `src/cli/resources/tasks.ts` | `--isolated` flag on `tasks create`, passed through to the task content | a task runs in its own session instead of the conversation it was created in |
| `src/modules/scheduling/create.ts` | `isolated` option, stored in the task content next to `originSessionId` | same |
| `container/agent-runner/src/providers/types.ts` | optional `QueryInput.messages`, `AgentQuery.noteMessages` | same |
| `container/agent-runner/src/db/messages-out.ts` | `onMessageOut(observer)`, called after a row is queued; an observer that throws is ignored | record the agent's replies as turns |
| `container/agent-runner/src/mcp-tools/core.ts` | optional `subject` parameter on `send_message`, stored in the outbound content through `subject.ts` | the message subject (projected sessions): a 2 to 5 word label the recipient never sees, a cue for transcript search, embedding and the digest |
| `container/agent-runner/src/destinations.ts` | in a projected session (`projected.json` present) the system prompt addendum asks for `subject="…"` on every block and says the recipient never sees it | same |
| `container/agent-runner/src/poll-loop.ts` (second change) | the final-text and mid-turn `<message to="…" subject="…">` parsers accept the attribute; `sendToDestination` stores it; the task-log regex skips it | same |
| `container/agent-runner/src/mcp-tools/server.ts` | `listRegisteredTools()` export | the Pi provider runs registered tools in-process |
| `container/agent-runner/src/mcp-tools/index.ts` | one import line (shims) | barrel |
| `container/agent-runner/src/providers/index.ts` | one import line (pi) | barrel |
| `container/agent-runner/src/provider-contracts/index.ts` | one import line | barrel |
| `container/agent-runner/package.json`, `container/agent-runner/bun.lock` | `@earendil-works/pi-coding-agent` pinned exactly | Pi provider |
| `src/container-runner.ts` | `NANOCLAW_CONTAINER_USER` override of the container user (rootless Docker); the spawn-prepare hook call; the persona (`instructions.prepend.md`) mounted read-only over the writable group folder | rootless uid mapping; shim manifest and projected config written before spawn; the agent cannot rewrite its own persona |
| `src/channels/cli.ts` | approval cards shown as text with a code; `approve <code>` / `reject <code>` answered as `cli:local`; waiting cards replayed on connect | owner approval of shim calls from the terminal and the management page |
| `src/channels/cli.test.ts` | tests for the approval cards: code, replay on connect, `approve` / `reject` answers | covers the `cli.ts` change above |
| `src/db/sessions.ts` | `getPendingApprovalsForPlatform` | the CLI channel finds its waiting cards |
| `src/modules/index.ts` | 6 import lines (host-shim, briefing, projected, task-wake, timezone, host-egress) | barrel |
| `src/channels/index.ts` | one import line each (telegram, reachy) | barrel; each adapter is dormant without `TELEGRAM_BOT_TOKEN` / `REACHY_BRIDGE_URL` |
| `src/providers/index.ts` | one import line (pi) | barrel |
| `src/gateway-providers/installed.ts` | `import './onecli.js';` | the OneCLI overlay (`add-onecli` payload) |
| `package.json`, `pnpm-lock.yaml` | `@onecli-sh/sdk`, `@silvia-odwyer/photon-node` (0.3.4, the same pin the Pi SDK uses; the vision shims crop images with it on the host), `undici` (7.30.5, the host-egress module's global dispatcher) and `@chat-adapter/telegram` (4.41.1, with `@chat-adapter/shared` 4.41.1) pinned exactly | the OneCLI overlay; host egress; the Telegram channel |

Barrel files and lockfiles are the usual merge conflicts: keep both sides' lines, then regenerate lockfiles with a frozen
install check (`pnpm install --frozen-lockfile`, `bun install --frozen-lockfile` in `container/agent-runner`).

## Added (new files, no merge risk unless upstream adds the same path)

* `src/modules/host-egress/` (requests the host process makes to the hosts in `HIVE_EGRESS_HOSTS` go through the OneCLI gateway as the host's own identity `nanoclaw-host`, failing closed; everything else goes direct; dormant when the variable is unset), `src/modules/host-shim/` (shims and grants, `ncl shims`), `src/modules/briefing/`, `src/modules/projected/` (`ncl projected`), `src/modules/task-wake/` (a due task speaks in the conversation it was created in; `task_forward`), `src/modules/timezone/` (`ncl timezone show|set`: the owner's current zone, own group only, with the impact review; joins the group-scope resource set at import)
* `src/spawn-prepare.ts` (spawn-time file contribution hook)
* `src/providers/pi.ts` (host side of the Pi provider) and its `debug-tap`
* `src/gateway-providers/onecli*.ts`, `container/skills/onecli-gateway/` (the OneCLI overlay, copied from `add-onecli/payload`)
* `container/agent-runner/src/projected/` (assembler, briefing client, config, contract text, `task-forward.ts`)
* `container/agent-runner/src/vision/` (image store, detector client, `look_at`, shim pictures `shim-content.ts`; used by the Pi provider; off unless `NANOCLAW_VISION_DIR` is set), `container/agent-runner/src/providers/pi*.ts`, `debug-tap.ts`, `pi-ncl.ts`, `pi-wiki.ts`, `pi-ask.ts` (`ask_vault`; host side `src/modules/briefing/ask.ts`), `pi-images.ts` (image attachments and tool-result images for the Pi provider; off unless `NANOCLAW_PI_INPUT` includes `image`)
* `container/agent-runner/src/mcp-tools/shims.ts`
* `docs/hive-footprint.md`, `docs/shims.md`

* `src/channels/reachy.ts` (the robot as a channel; host dials it) and `container/agent-runner/src/robot/` (`robot_find`, `robot_express`, `robot_labels`, `robot_rest`, `robot_stop`; offered only when a `reachy` destination exists). `robot/look.ts` gives the image tool its `robot` ids; it touches `providers/pi.ts` (one wrap) and `poll-loop.ts` (one filter: a picture a tool waits for is not a new message).

## Channel overlays

None yet. When one is added it appears in `hive-infra/docs/channels.md` (upstream SHA, package version, hostnames, token keys)
and its barrel line is listed above under `src/channels/index.ts`.

## Check it is still true

```sh
B=$(git merge-base upstream/main hive)
git diff --diff-filter=M --stat $B hive      # must list exactly the files above
```
