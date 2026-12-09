# Changelog

## Unreleased

**Upstream review at `21de2a6` (no version change).** The Kiro integration stays on the
pinned runtime. Four vendored modules move to upstream HEAD, and the upstream sources that
no longer exist are marked as own code.

- Upstream HEAD `21de2a6` (2026-12-07) is reviewed. Upstream 1.0.1 replaced the adapter
  contract (`lib/flow/host.d.mts`), so following upstream needs a rewrite of the Kiro adapter.
  That rewrite is not part of this change.
- Four vendored modules are resynced to upstream HEAD. `profile-inject.mjs` changes one hint:
  the profile listing now names the OpenViking `list` or `search` tool instead of
  `memory_recall`, so the injected text changes. `retryable.mjs`, `capture-utils.mjs` and
  `mcp-proxy-core.mjs` only add functions; nothing in this project calls the new ones.
- `check-upstream` reports the HEAD status of each class A file next to its pin status:
  `IDENTICAL_HEAD`, `DRIFTED_HEAD` or `GONE_HEAD`. The last two are warnings (exit 0; `--strict`
  makes them fail). Class A drift against its own pin is still an error.
- Upstream sources that no longer exist are marked as own code in `upstream.lock.json`
  (`status: "own"` with `retiredAt`): `scripts/request-budget.mjs`,
  `hosts/incremental-turn-capture.mjs`, `hosts/kiro-capture.mjs`, `hosts/kiro-turns.mjs`,
  `hosts/kiro-session.mjs` and `hosts/kiro.mjs`. Their bytes did not change. The tool no longer
  reports them as changed or gone.

**Self-contained: the Kiro integration no longer needs the OpenViking shared runtime
directory. Kiro runs from the runtime modules vendored in `lib/`, and behavior is unchanged.**

- `lib/` holds the 23 shared runtime modules the hosts import (the static import closure),
  copied byte for byte from upstream. Each has its own pin in `upstream.lock.json` (NOTICE
  lists them). The vendored bytes equal the installed runtime that Kiro used before the
  upstream review above, which resynced four of them.
- The installer copies `lib/` into `~/.openviking/agent-integrations/kiro/lib/`. It no longer
  checks for, reads or creates `~/.openviking/agent-integrations/memory-plugin-shared`, and the
  preflight that refused to run without it is gone. Uninstall still removes only the Kiro
  bundle and never touches the shared directory.
- Runtime imports in `hosts/`, `scripts/` and `servers/` read `../lib/`. In
  `scripts/hook.mjs`, `servers/mcp-proxy.mjs` and `hosts/incremental-turn-capture.mjs` only the
  import lines changed, so those three are now adapted (class B) copies. `hook.mjs` and
  `incremental-turn-capture.mjs` stay pinned to `831f752f1e`; `mcp-proxy.mjs` is pinned to
  `f9bf90b398`, the commit whose import lines it differs from.
- `hosts/kiro.mjs` still reads `../plugin.json` for the integration version, as before. No
  vendored module reads a manifest, so no read path moves to a new location.
- Removes the sibling-junction check: `scripts/check-test-prereqs.mjs`, its test and the
  `pretest` script. `npm test` needs no junction or link.
- `check-upstream` reads `../lib/` imports, checks their symbols in `lib/` (a missing symbol is
  an error), and no longer needs the shared directory. The installed shared directory is
  informational only.
- Known risk 1 (removing the shared directory breaks the Kiro hooks) no longer applies. The
  installed shared directory is still owned by the official installers.
- NOTICE's upstream sync line now names the lock's top-level pin, `831f752f1e`.
- No version number changed.

## 0.1.3

**Fixes the guard hint for servers that require `uris`, and a false "kiro mentioned
upstream" warning. Re-verified against upstream commit `831f752f1`.**

- The guard's hint for a `viking://` path in a file tool showed `read(uri="...")`.
  The OpenViking server checked for this release (v0.5.2.10) rejects that form with
  "uris must not be empty". The hint now shows `read(uris=[...])`. The guard still
  asks, and does not deny.
- `check-upstream` reported "kiro mentioned upstream" because it matched the time
  zone `Europe/Kirov` as a substring. It now matches `kiro` as a whole word, without
  regard to case.
- Two upstream files were re-copied byte for byte from `831f752f1`, because the
  refreshed assessment found them changed: `scripts/hook.mjs` (on a busy state lock it
  now writes one `capture_lock_timeout` log line, and capture is unchanged) and
  `hosts/incremental-turn-capture.mjs` (helper functions added, nothing removed). No
  other upstream file was re-copied. Class B and C files were reviewed and need no
  code change.
- Adds the upstream update check docs in the README: `--remote`, and the list of
  upstream commits since the lock that touch a tracked path.
- Adds known-risk notes to the README and DESIGN: removing the last official hook host
  deletes the shared runtime this integration imports; the server read syntax; and
  refreshes of the shared runtime come only from official installers.

## 0.1.2

**Fixes capture of Kiro-injected messages as if the user had said them, and stops
capturing workflow/sub-agent step sessions.**

- Kiro writes more than human prompts as `user` records in `messages.jsonl`:
  workflow events (`source: "steer"`, `_kiro/workflow/*` JSON-RPC, step reports,
  some over 80,000 characters) and synthetic messages (`[WORKFLOW NOTIFICATION]`,
  `A workflow you launched (...)`). 0.1.1 sent all of them to OpenViking as user
  speech and glued them onto the next real prompt. The parser now drops them
  before they can become user text (`hosts/kiro-user-records.mjs`; rules in
  [DESIGN.md](./DESIGN.md) section 6). Genuine prompts are kept, including
  multi-line, long pasted, non-ASCII and older-build records without `source` or
  `_meta`.
- A turn whose user part was entirely injected still has the agent's reply
  (for example its answer after a workflow finished); that reply is captured.
- Each workflow/sub-agent step runs as its own Kiro session, and 0.1.1 created
  one cloud session per step. Step sessions are no longer captured: the Stop
  hook skips a session whose `session.json` marks it as a step. Session start
  and prompt recall are unchanged for those sessions.
- If `session.json` is missing or unreadable at Stop time, that Stop is skipped
  without advancing the cursor, and the next Stop retries.
- With debug logging on, the Stop hook logs drop counts per reason
  (`capture_user_records_dropped`) and skipped sessions
  (`capture_skipped_step_session`, `capture_deferred_session_kind_unknown`).
  Counts, reasons and session ids only, never message content.
- **Data already written by 0.1.1 is not cleaned up automatically.** Injected
  messages and step sessions captured earlier stay in OpenViking until you delete
  them yourself.

## 0.1.1

**Fixes a bug that made the Stop hook capture nothing in 0.1.0.**

- `kiro.capture()` passed the `{ status, turns }` object returned by
  `buildKiroTurns()` to the plan builder, which iterates an array. Every Stop
  threw `turns is not iterable` before any request was sent, and `hook.mjs`
  swallows errors by design, so nothing showed. With 0.1.0 installed, no
  conversation was captured or committed to OpenViking by the Stop hook. Recall
  at session start and prompt submit, the URI guard and the MCP server were not
  affected. Now fixed, and a non-`ok` transcript status is written to the debug log.
- Added tests that run the real capture flow: `kiro.capture()` in process with a
  stub `fetchJSON`, and the real Stop hook as a subprocess against a stub server
  on loopback. The 0.1.0 suite never called `kiro.capture()`.

Re-synced with upstream OpenViking plugin 0.5.29 (commit `14fa24dc5`):

- `scripts/hook.mjs` and `hosts/incremental-turn-capture.mjs` updated; new
  `scripts/request-budget.mjs`. The latter changes every hook request to share
  one deadline, and `incremental-turn-capture.mjs` no longer sends duplicate
  messages from one batch twice.
- Request budgets for session start (25 s) and prompt submit (17 s) were added
  to the Stop budget (25 s), all below the hook timeouts.
- The skill text gained upstream's note not to use `write`/`edit` to store
  files, URLs or skills.
- The User-Agent now carries the integration version (`OPENVIKING_INTEGRATION_*`).

New maintenance tooling:

- `upstream.lock.json` records which upstream commit and blob each copied or
  mirrored file came from.
- `scripts/check-upstream.mjs` (`npm run check-upstream`, `npm run sync-upstream`)
  reports drift against a local clone of `volcengine/OpenViking`, verifies the
  symbols imported from the shared runtime, and re-copies the verbatim files.
- `npm test` now checks first that the shared runtime sibling is reachable and
  prints the one-time fix if not.
- `.gitattributes` keeps the copied files LF on every platform.
- NOTICE and DESIGN.md corrected (four verbatim files; upstream `examples/` is
  Apache-2.0); README gained the sync runbook and known limitations.

## 0.1.0

Initial release: four user-level Kiro hooks (session start, prompt submit, URI
guard, Stop capture), an `openviking` MCP server entry, a Node installer and
uninstaller, and offline tests. The Stop capture did not work (see 0.1.1).
