import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { makeTmp } from "./helpers/tmp.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");

// Stage a temp bundle with the installer's layout (<tmp>/kiro/{scripts,hosts,lib}),
// so the guard runs with the vendored runtime and no stub. Returns the staged uri-guard.mjs.
function stageBundle() {
  const tmp = makeTmp("uriguard");
  for (const dir of ["scripts", "hosts", "lib"]) {
    cpSync(join(REPO, dir), join(tmp, "kiro", dir), { recursive: true });
  }
  return join(tmp, "kiro", "scripts", "uri-guard.mjs");
}

function runGuard(scriptPath, argv, payload) {
  return spawnSync(process.execPath, [scriptPath, ...argv], {
    input: JSON.stringify(payload),
    encoding: "utf8",
  });
}

const VIKING_PAYLOAD = {
  tool_name: "read_file",
  tool_input: { path: "viking://user/default/memories" },
};

test("uri-guard entrypoint: `pre-tool-use kiro` emits an ask envelope for a viking:// read", () => {
  const scriptPath = stageBundle();

  const r = runGuard(scriptPath, ["pre-tool-use", "kiro"], VIKING_PAYLOAD);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.trim(), "guard must print a JSON line");
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, "PreToolUse");
  assert.equal(out.hookSpecificOutput.permissionDecision, "ask");
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /OpenViking MCP/);
});

test("uri-guard entrypoint: the client id is read from argv[3], not argv[2] (the fix)", () => {
  // This pins the fix, not the environment. The old code read clientId from
  // argv[2]; the corrected code reads argv[3]. Drive the guard with a GARBAGE
  // value in argv[2] (the event slot) and the real "kiro" in argv[3]:
  //   - Under the OLD bug, clientId = argv[2] = "GARBAGE-EVENT", HOSTS[...] is
  //     undefined, HOSTS[clientId].guard throws → exit 1, no ask envelope.
  //   - Under the FIX, clientId = argv[3] = "kiro" → the guard fires and emits
  //     the ask envelope regardless of what argv[2] holds.
  // So a passing assertion here can only hold once argv[3] is the slot read.
  const scriptPath = stageBundle();

  const r = runGuard(scriptPath, ["GARBAGE-EVENT", "kiro"], VIKING_PAYLOAD);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.permissionDecision, "ask");
});

test("uri-guard entrypoint: a normal local path is no-opinion (empty stdout, exit 0)", () => {
  const scriptPath = stageBundle();

  const r = runGuard(scriptPath, ["pre-tool-use", "kiro"], {
    tool_name: "read_file",
    tool_input: { path: "src/main.ts" },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "", "no viking:// path → {} → nothing printed");
});
