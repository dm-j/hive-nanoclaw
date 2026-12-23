# Shims (Hive)

A shim wraps a CLI, an API, a script or an MCP server in a validated, self-describing tool, and an agent group gets only
the shims granted to it. Module: `src/modules/host-shim/`. Container side: `container/agent-runner/src/mcp-tools/shims.ts`.

```
what a group may run  =  grants (central DB, ncl shims)  ∩  ceiling (operator file)  ∩  pool (scripts on the host)
```

Presence in the pool grants nothing, and renaming a file is not a grant. Grants are rows, changed only by `ncl shims
grant|revoke`; they appear in `ncl shims list` with their effective state and the reason one is inactive.

**Pi provider (fixed in hive-v0.1.12).** The Pi provider runs tools in-process and offers only what is registered. Until v0.1.12 nothing in the Pi path imported
the module that registers shim tools, so a Pi agent was offered `ncl` and no shim at all, whatever the grants said. `providers/pi.ts` now imports `mcp-tools/shims.ts`
(only shims: the core MCP tools are not added to Pi agents). Regression test: `providers/pi-shims.test.ts`. Symptom to remember: the manifest says `tools=1` in the host
log but the model's request (inference capture) lists no such tool.

## Layout (all outside every container mount)

```
<shims root>/pool/<server>/<name>_host[.ext] executable script; id <server>/<name>; the agent sees the tool <server>_<name>
<shims root>/ceiling.json                   optional, operator-owned: {"shims": ["notes/read", ...]}; absent = no ceiling
<shims root>/state/<group folder>/          per-group scratch: HOME, caches, TMPDIR (created on demand)
<shims root>/state/_help-cache/             cached self-descriptions (see "Determinism")
```

`<shims root>` is `$NANOCLAW_SHIMS_DIR`, default `./shims`. Server and name match `^[a-z0-9][a-z0-9_-]{0,31}$`; the tool
name is at most 48 characters; two ids that map to one tool name (`a/b_c`, `a_b/c`) keep the first and drop the second. Files starting `.` or `_`, and
files that are not executable, are helpers, not shims. A symlink that leaves the pool is rejected. An unreadable
`ceiling.json` fails closed (nothing is allowed). It may also carry `"approval": ["server/name", ...]`: shims the operator requires owner approval for, whatever the script says (an invalid list fails closed).

**The `_host` marker (the operator's convention, enforced from hive-v0.1.11).** Only a file whose name ends in `_host`, before any extension
(`read_host.sh`, `journal_host.py`), is a shim; the marker is not part of the id or the tool name. Every other file in a server folder
(libraries, documentation, data, tests such as `read_host.test.mjs`, executables without the marker) is **unreachable**: it never enters the
pool, so a call naming it is refused whatever grants exist. Renaming a file out of the pattern (`read_host.sh.off`) switches the shim off
for every group at once; renaming it back switches it on. Grants stay per group, as rows. A folder is an "MCP server" in the agent's eyes:
its shims appear as `<server>_<name>` tools. With the pool provisioned by Ansible, switch shims on and off by changing the pool's source and
applying, never by renaming on the host.

## Writing a shim, in any language

The shebang decides. Examples that work: `#!/bin/sh`, `#!/usr/bin/env python3`, `#!/usr/bin/env node`,
`#!/usr/bin/env -S pnpm exec tsx`, `#!/usr/bin/env bun`.

1. `--help` prints JSON and exits 0: `{"description": "Use when ...", "inputSchema": {"type": "object", ...}, "timeoutMs": 60000}`.
   The description is the model's only cue for when to use the tool: one line, starting "Use when". `timeoutMs`
   is optional (default 30 s, at most 600 s). Without a usable `--help` the tool still works with a generic `{args: []}` schema.
   **Write the description for one decision: "do I need to use this now?"** It says when to use the tool, and when not to, in one or two sentences
   starting "Use when". What the tool does matters only as far as it answers that; how it does it never belongs there. (`hive-infra`:
   `scripts/hive-shim-check.mjs` checks the shape and warns on mechanism words; `tests/shim-adherence/` measures whether the agent really uses it.)
2. A call passes **one** argv element, the whole arguments object as JSON (`'{"city":"Chicago"}'`), and the same JSON on stdin.
3. Print the result on stdout, diagnostics on stderr. A non-zero exit is reported to the agent as a failure with the stderr tail.
4. Never inline secrets. Anything that reaches an outside service with a credential goes through the credential gateway.

What a script gets: its own environment only, never the host's. `PATH` is `$NANOCLAW_SHIM_PATH` when set (pin the
toolchain there) else the host's `PATH`; `HOME`, `XDG_CACHE_HOME` and `TMPDIR` point into its state directory, so `pnpm`,
`bun` and `pip` can write caches; `NANOCLAW_AGENT_GROUP_ID`, `NANOCLAW_SHIM_STATE_DIR`, and the grant's `env` (set with
`ncl shims grant --env '{"NAME":"value"}'`; names are UPPER_SNAKE and may not be `PATH`, `HOME` or `NANOCLAW_*`). No shell is
used. Each call runs in its own process group, killed whole on timeout. Output is capped at 1 MiB, arguments at 100 KB.
TypeScript shims need a package tree (the pool is a pnpm workspace with a committed lockfile, installed with
`pnpm install --frozen-lockfile`, as the supply-chain rules require).

## Determinism (prompt-cache stability)

The tool list is part of the model's prompt prefix. Reordering it, or rewording a description, breaks the provider's prompt
cache. So:
- the manifest and the registered tools are sorted by **server (the containing folder), then tool name** (UTF-16 code-unit order), not by the joined
  `<server>_<name>` string (servers `a` and `a-b` give `a_z` before `a-b_y`), so a server's tools stay together and the prefix stays stable;
- schemas are canonicalised (keys sorted recursively) and descriptions collapsed to one line;
- a script's `--help` runs once per (script bytes, grant env) and the result is cached, so what the model sees is a function of
  the script's content, not of how the script behaved on a given start;
- the manifest carries a hash of its tools, logged at every spawn (`shim manifest written`), so an unexpected change is visible.

## Owner approval (hive-v0.1.13)

A shim can ask that **the owner approves each call** by printing `"approval": {"summary": "plain words on what it does"}` (or `true`) in its `--help` JSON; the
operator can require it from outside with the ceiling `approval` list. A shim whose `--help` is unusable does not ask (it runs as before) unless the
ceiling lists it. The field is not in the manifest the model sees.

What happens on a call that needs approval (all checks are made live, at call time):

1. The script is **not run**. The waiting tool is answered at once with `approval-pending` ("nothing has run; tell the owner you are waiting").
2. A card goes to the owner (an owner of the agent group, else a global admin) showing the shim, its summary and the arguments **in full**.
   In the terminal (CLI channel) the card is text with a code: `approve <code>` or `reject <code>`; the management page chat carries the same lines.
3. On approve the host re-enters the same guarded path and runs the script with exactly the stored arguments; the result reaches the agent as a message
   (capped at 20,000 characters). Reject, a stranger's answer, a second answer, or an approval older than 24 hours run nothing; the agent is told.
4. A call that merely claims to be a replay is held like any other call. Ungranted shims are refused as before, before any card is raised.

Tests: `src/modules/host-shim/host-shim-approval.test.ts` (end to end through the delivery loop), `src/channels/cli.test.ts` (card text and answers).

## Security properties

- The grant is checked **at call time** against the live grants, ceiling and pool, not against the manifest the container
  started with: a revoked shim stops working at once, even in a container that still lists it. The tool list updates on the next start.
- `ncl shims` is not in any container's CLI scope; `grant` and `revoke` need an admin approval when requested by an agent
  with global scope. `shim_exec` does not use the `ncl` dispatcher, so shims work with `cli_scope: disabled`.
- A manifest that cannot be built means no shims (never a stale list).
- Logs record shim id, group, outcome and exit code, never arguments or output.

## Seam added to core

`src/spawn-prepare.ts` (`registerSpawnPrepare`) runs registered host-side functions just before a container starts; one line in
`spawnContainer`. Generic and offered upstream. Everything else is additive: a module, a module migration (`shim_grants`),
a delivery action (`shim_exec`), a resource (`shims`), and one import line in the container's tool barrel.

## Returning pictures (hive-v0.1.22)

A shim's result is its stdout, text. A shim that wants the model to see pictures prints one JSON object: `{"hive_content":1, "text":"...", "images":[{"image":"img_7f3a2c.mug1"}]}`.
`images` names pictures in the deployment's image store (`NANOCLAW_VISION_DIR`, the container's view of the store) by id, at most 4; the container turns them into MCP image blocks
(`container/agent-runner/src/vision/shim-content.ts`). Nothing else is read: no paths, no base64 on stdout, and an id that is not in the store is named in the text. Any other
stdout is text exactly as before. The shim writes the picture into the store (it is the same directory on the host) and prints its id.

Inside the container, a granted shim can also be called by the provider itself (`callShim(shimId, args)`), as the vision code does for `vision/detect`.
