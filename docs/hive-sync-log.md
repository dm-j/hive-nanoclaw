# Upstream sync log

Append-only. One entry per merge of upstream NanoClaw into the Hive fork (skill `hive-sync-upstream`).

## 2026-11-19: v2026.11.0-rc.3 (`8683bddf`), trial on `sync/2026-11-19-rc3`

* Base before: `341b9927` (upstream main, 2026-11-18). 9 upstream commits merged (rc.2, rc.3 and their fixes; `main` has 2 more after rc.3, not taken).
* Conflicts: none. Only `package.json` overlapped a Hive-modified file (version bump); our exact pins (`@onecli-sh/sdk` 2.2.1, Pi 1.5.2) kept.
* Overlay: OneCLI payload re-copied (5 files; installed copies were identical to the old payload, so no Hive-local edits were overwritten);
  `versions.json` unchanged (gateway 1.45.0, CLI 2.11.0, SDK 2.2.1), equal to `hive_onecli_version`. No channels installed.
* Upstream changes that matter to us: `~/.onecli` can no longer be mounted into an agent container (mount-security); stubs no longer claim a
  ChatGPT plan. Codex and setup changes do not affect the Pi provider.
* Evidence: both typechecks clean; `pnpm run build` clean; container 752 pass / 3 skip / 0 fail (same as before the merge); host 5379 tests,
  30 failed under full load, all environmental or timing flakes, none in code we touched (see below); Hive paths (shims, briefing, projected,
  gateway providers, Pi conformance) 140 host + 59 container tests pass; footprint check: the same 15 modified upstream files.
* Host failures: `scripts/q` (13, no sqlite CLI), `scripts/update/transaction.e2e` (4 to 6, Bun not on the host PATH), `service`,
  `group-skills`, `onecli-detection`, `gateways/selection`, `mattermost-config`. The set varies between runs: `host-restart`, `restart-readiness`
  and `portal` fail in one tree and pass in the other (timing under load). Same failures in the unmerged `hive` tree.
* Not released. Fast-forward and release (`hive-release`) wait for the operator.
