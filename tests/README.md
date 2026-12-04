# Offline test suite

All tests are **offline**. They use hand-authored fixtures, temp directories
(created under the OS temp dir with an `ov-kiro-` prefix and removed when the
test process exits) and, for the end-to-end tests, a stub HTTP server bound to
`127.0.0.1`. None contacts an OpenViking server or any other remote host, and
none writes to `~/.kiro`, `~/.openviking` or an upstream clone.

## Running

```powershell
npm test
```

`npm test` runs `scripts/check-test-prereqs.mjs` (`pretest`) and then
`node --test "tests/**/*.test.mjs"`. Node 24 treats a bare `node --test tests/`
argument as a module path, so the quoted glob form is used.

## One-time dev prerequisite

The host modules import the shared runtime via the relative path
`../../memory-plugin-shared/lib`, which resolves to a **sibling of this repo**
(`<repo-parent>/memory-plugin-shared/lib`), the same layout the installer
produces under `~/.openviking/agent-integrations/`. Make that sibling point at
the shared runtime that an official OpenViking memory plugin installed. On
Windows:

```powershell
New-Item -ItemType Junction `
  -Path "<repo-parent>\memory-plugin-shared" `
  -Target "$env:USERPROFILE\.openviking\agent-integrations\memory-plugin-shared"
```

On macOS / Linux:

```sh
ln -s ~/.openviking/agent-integrations/memory-plugin-shared <repo-parent>/memory-plugin-shared
```

The link is only read through; the tests never write to it. The pretest check
prints these commands (with real paths) when the link is missing. The
installer/uninstaller tests do not need it: they stub the shared lib in their
temp `--prefix` dir.

## Coverage

- `kiro-capture.test.mjs` — **`kiro.capture()` end to end in process** with a
  stub `fetchJSON`: posts the user and assistant turns, commits, advances
  `lastTurnId` / `capturedTurnIds` / `capturedSinceCommit`, is a no-op on a
  repeat Stop, sends only a new turn, sends a user-before-assistant Stop exactly
  once, handles failed sends/commits and an unresolved session. Includes the
  regression guard for the `{status, turns}` contract. Also: injected records
  never reach the POST body, assistant-only turns are captured once, step
  sessions read/send/commit nothing (and a human session beside one still
  captures), and an unreadable or missing `session.json` is retried on the
  next Stop and captured exactly once.
- `kiro-capture-e2e.test.mjs` — **the real Stop hook**: runs the real installer
  into a temp prefix, then `node <bundle>/scripts/hook.mjs stop kiro` as a
  subprocess with an isolated environment and a stub OpenViking server on
  loopback; asserts the messages and commit requests, the written hook state,
  the User-Agent version, and that the debug log has no `uncaught` error; also
  a session with injected records (only human text is POSTed, drop counts are
  logged) and a step session (no request at all, skip logged once). Not
  covered: Kiro itself, the real OpenViking server, shell quoting of the hook
  command.
- `kiro-adapter-contract.test.mjs` — the adapter object against the fields
  upstream's `hook.mjs` / `uri-guard.mjs` read, `stages`, `envelope`, request
  budgets versus the installed hook timeouts, version agreement, bundle
  contents.
- `check-upstream.test.mjs` — `scripts/check-upstream.mjs` against a fake
  upstream git repo and fake installed lib (identical, drift against the pin,
  `--sync` restoring pinned bytes, class B/C warnings, dirty clone ignored, read-only
  guarantee), plus consistency of the real `upstream.lock.json` with the tree.
  The pinned-comparison tests use a two-commit fake upstream: commit P (the pin)
  has the shared runtime in the old layout with symbols A and B; commit H (the
  clone HEAD) moves it to `examples/agent-hook-plugin/lib` and drops B. They check
  that a copy equal to P is IDENTICAL although HEAD differs; that an edited copy
  is DRIFTED (exit 1); that B missing at HEAD is an informational note (exit 0)
  while a symbol missing at the pin is BREAKING (exit 1); that H's commit is
  listed as moved since pin; that the runtime is found in both layouts; that a
  missing installed dir is informational; and that neither the clone (tree with
  `.git`, ref list) nor the project changes on read-only runs. A pin that is not
  in the clone exits 2. Each run takes several seconds (it spawns git many times).
  The `--remote`
  tests point `OPENVIKING_UPSTREAM_REMOTE` at a bare repo in a temp dir (never
  the network): UP-TO-DATE, CLONE-BEHIND (remote head missing from the clone,
  and present in it), CLONE-AHEAD, DIVERGED, `--strict`, an unreachable remote
  and a remote without `main` (exit 2 with the local checks still reported),
  credentials redacted, and no change to the clone or the remote (tree hashes).
  A missing or malformed lock with `--remote` is reported as the lock error
  (exit 1) with the remote check marked `NOT-CHECKED`, and no stack trace.
  The updates-since-lock tests check, on a linear history, that the list holds
  exactly the commits that touch a tracked path and none of the unrelated ones,
  plus the grouping. A merge test builds a side branch and a mainline commit that
  both change a tracked file, then a merge that keeps the side's version: both
  non-merge commits must be listed and the merge commit must not. The tests also
  cover a lock commit that is not an ancestor of HEAD, and an unknown lock commit.
- `check-test-prereqs.test.mjs` — the `pretest` check and the npm scripts.
- `kiro-turns.test.mjs` — the `messages.jsonl` allow-list parser (turn
  ordering, `Say`-only, incremental cursor, duplicate-Stop, trailing-user
  pending, Stop-before/after-assistant single capture, sub-agent negative),
  plus mixed sessions with synthetic injected records (only human text is
  sent, nothing is glued onto the next prompt, huge events, old-build records,
  assistant-only turns).
- `kiro-user-records.test.mjs` — `classifyKiroUserRecord()` per record shape:
  human shapes of every Kiro era kept (multi-line, long pasted, non-ASCII,
  documents/images), steer with `notification` / `steeringClearedIds` / empty
  text, synthetic messages, text envelopes, oversized structured text, and the
  deliberately narrow cases that are kept (steer without notification meta).
- `kiro-session-kind.test.mjs` — step vs human vs unknown from `session.json`
  (each of the three marker keys, non-markers, missing/invalid/unreadable file).
- `kiro-session.test.mjs` — the session locator (glob primary, index secondary,
  `sess_`-prefix tolerance both ways and both paths, present-but-unmatched
  once-per-session log, missing, mtime tertiary).
- `kiro-guard.test.mjs` — the ask-not-deny PreToolUse envelope, the tool-name map, and the
  hint forms the server accepts (`read(uris=[...])`).
- `kiro-uri-guard-entrypoint.test.mjs` — `scripts/uri-guard.mjs` as a process.
- `kiro-install.test.mjs` — the installer/uninstaller against a temp `--prefix`
  (preflight, v1 hook files, MCP merge, bundle copy, dry-run plan, idempotency,
  ovcli.conf untouched, steering/skill, uninstall selectivity).
