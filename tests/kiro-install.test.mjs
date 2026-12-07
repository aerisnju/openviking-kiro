import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { makeTmp } from "./helpers/tmp.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");
const REPO_LIB = join(REPO, "lib");
const INSTALL = join(REPO, "scripts", "install.mjs");
const UNINSTALL = join(REPO, "scripts", "uninstall.mjs");

function freshPrefix() {
  return makeTmp("install");
}

// The official shared runtime that an OpenViking plugin installs. The Kiro bundle
// never reads or writes it. Only the uninstall test seeds it, to prove it is left alone.
function seedOfficialSharedLib(prefix) {
  const lib = join(prefix, ".openviking", "agent-integrations", "memory-plugin-shared", "lib");
  mkdirSync(lib, { recursive: true });
  writeFileSync(join(lib, "agent-hook-runtime.mjs"), "// official stub\n");
  return lib;
}

function runInstall(prefix, extra = []) {
  return spawnSync(process.execPath, [INSTALL, "--prefix", prefix, ...extra], {
    encoding: "utf8",
  });
}

function runUninstall(prefix, extra = []) {
  return spawnSync(process.execPath, [UNINSTALL, "--prefix", prefix, ...extra], {
    encoding: "utf8",
  });
}

function hookPath(prefix, event) {
  return join(prefix, ".kiro", "hooks", `openviking-${event}.json`);
}

const mcpPath = (prefix) => join(prefix, ".kiro", "settings", "mcp.json");
const bundleRoot = (prefix) => join(prefix, ".openviking", "agent-integrations", "kiro");

test("no shared runtime is needed: install succeeds and never creates the shared directory", () => {
  const prefix = freshPrefix();
  const r = runInstall(prefix);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /shared runtime not found/);
  assert.equal(existsSync(join(prefix, ".openviking", "agent-integrations", "memory-plugin-shared")), false);
  assert.ok(existsSync(join(bundleRoot(prefix), "lib", "agent-hook-runtime.mjs")), "lib/ is in the bundle");
});

test("the bundle copies lib/ byte for byte from the repository", () => {
  const prefix = freshPrefix();
  const r = runInstall(prefix);
  assert.equal(r.status, 0, r.stderr);
  const names = readdirSync(REPO_LIB).sort();
  assert.ok(names.includes("agent-hook-runtime.mjs"));
  assert.deepEqual(readdirSync(join(bundleRoot(prefix), "lib")).sort(), names);
  for (const name of names) {
    const bundled = readFileSync(join(bundleRoot(prefix), "lib", name));
    assert.equal(Buffer.compare(readFileSync(join(REPO_LIB, name)), bundled), 0, `${name} byte-identical`);
  }
});

test("happy path: four well-formed v1 hook files with quoted absolute node commands", () => {
  const prefix = freshPrefix();
  const r = runInstall(prefix, ["--verify"]);
  assert.equal(r.status, 0, r.stderr);

  const expected = {
    "session-start": { trigger: "SessionStart", timeout: 30, script: "hook.mjs", matcher: undefined },
    "user-prompt-submit": { trigger: "UserPromptSubmit", timeout: 20, script: "hook.mjs", matcher: undefined },
    "pre-tool-use": {
      trigger: "PreToolUse",
      timeout: 5,
      script: "uri-guard.mjs",
      matcher: "read_file|read_code|list_directory|file_search|grep_search",
    },
    stop: { trigger: "Stop", timeout: 30, script: "hook.mjs", matcher: undefined },
  };
  const bundleScripts = join(bundleRoot(prefix), "scripts");
  for (const [event, exp] of Object.entries(expected)) {
    const raw = readFileSync(hookPath(prefix, event), "utf8");
    const obj = JSON.parse(raw); // valid JSON with escaped backslashes
    assert.equal(obj.version, "v1");
    assert.equal(obj.hooks.length, 1);
    const h = obj.hooks[0];
    assert.equal(h.trigger, exp.trigger);
    assert.equal(h.action.type, "command");
    assert.equal(h.action.timeout, exp.timeout);
    if (exp.matcher) assert.equal(h.matcher, exp.matcher);
    else assert.equal("matcher" in h, false);
    // matcher is a sibling of action, not nested.
    // command: quoted absolute path to the right script + <event> kiro.
    const scriptAbs = join(bundleScripts, exp.script);
    assert.equal(h.action.command, `node "${scriptAbs}" ${event} kiro`);
    assert.match(h.action.command, /^node "/); // path is quoted
    assert.ok(h.action.command.endsWith(`${event} kiro`));
  }
});

test("MCP merge preserves a pre-seeded server and adds openviking correctly", () => {
  const prefix = freshPrefix();
  mkdirSync(dirname(mcpPath(prefix)), { recursive: true });
  writeFileSync(
    mcpPath(prefix),
    JSON.stringify({ mcpServers: { playwright: { command: "npx", args: ["playwright"] } } }, null, 2),
  );
  const r = runInstall(prefix);
  assert.equal(r.status, 0, r.stderr);

  const merged = JSON.parse(readFileSync(mcpPath(prefix), "utf8"));
  assert.ok(merged.mcpServers.playwright, "pre-seeded server preserved");
  assert.equal(merged.mcpServers.playwright.command, "npx");
  const ov = merged.mcpServers.openviking;
  assert.ok(ov, "openviking added");
  assert.equal(ov.command, process.execPath);
  assert.equal(ov.env.OPENVIKING_HOOK_SOURCE, "kiro");
  assert.equal(ov.env.OPENVIKING_INTEGRATION_ID, "openviking-memory");
  assert.equal(
    ov.env.OPENVIKING_INTEGRATION_VERSION,
    JSON.parse(readFileSync(join(REPO, "plugin.json"), "utf8")).version,
  );
  assert.equal(ov.disabled, false);
  const proxyAbs = join(bundleRoot(prefix), "servers", "mcp-proxy.mjs");
  assert.equal(ov.args[0], proxyAbs);
});

test("bundle import: kiro/hosts/kiro.mjs's ../lib import resolves to the copied runtime", () => {
  const prefix = freshPrefix();
  const r = runInstall(prefix);
  assert.equal(r.status, 0, r.stderr);
  const bundleHost = join(bundleRoot(prefix), "hosts", "kiro.mjs");
  assert.ok(existsSync(bundleHost));
  assert.match(readFileSync(bundleHost, "utf8"), /from "\.\.\/lib\/agent-hook-runtime\.mjs"/);
  const resolved = join(dirname(bundleHost), "..", "lib", "agent-hook-runtime.mjs");
  assert.ok(existsSync(resolved), "../lib import resolves inside the bundle");
  assert.equal(Buffer.compare(readFileSync(resolved), readFileSync(join(REPO_LIB, "agent-hook-runtime.mjs"))), 0);
});

test("idempotency: run twice → hook files byte-identical and mcp unchanged", () => {
  const prefix = freshPrefix();
  runInstall(prefix);
  const firstHooks = {};
  for (const e of ["session-start", "user-prompt-submit", "pre-tool-use", "stop"]) {
    firstHooks[e] = readFileSync(hookPath(prefix, e));
  }
  const firstMcp = readFileSync(mcpPath(prefix));
  const r2 = runInstall(prefix);
  assert.equal(r2.status, 0, r2.stderr);
  for (const e of Object.keys(firstHooks)) {
    assert.equal(Buffer.compare(firstHooks[e], readFileSync(hookPath(prefix, e))), 0, `${e} byte-identical`);
  }
  assert.equal(Buffer.compare(firstMcp, readFileSync(mcpPath(prefix))), 0, "mcp unchanged");
});

test("ovcli.conf is untouched when present, and not created when absent", () => {
  const prefix = freshPrefix();
  const conf = join(prefix, ".openviking", "ovcli.conf");
  const original = 'url = "https://example.invalid"\napi_key = "SECRET"\n';
  mkdirSync(dirname(conf), { recursive: true });
  writeFileSync(conf, original);
  runInstall(prefix);
  assert.equal(readFileSync(conf, "utf8"), original, "ovcli.conf byte-identical");

  const prefix2 = freshPrefix();
  runInstall(prefix2);
  assert.equal(existsSync(join(prefix2, ".openviking", "ovcli.conf")), false, "not created");
});

test("--with-steering --with-skill copies both assets", () => {
  const prefix = freshPrefix();
  const r = runInstall(prefix, ["--with-steering", "--with-skill"]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(prefix, ".kiro", "steering", "openviking-memory.md")));
  assert.ok(existsSync(join(prefix, ".kiro", "skills", "openviking-memory", "SKILL.md")));
});

test("uninstall removes exactly our hooks, mcp entry and bundle (lib/ included), leaving foreign entries and the official shared runtime intact", () => {
  const prefix = freshPrefix();
  const officialLib = seedOfficialSharedLib(prefix);
  // Pre-seed a foreign MCP server and an unrelated hook file.
  mkdirSync(dirname(mcpPath(prefix)), { recursive: true });
  writeFileSync(
    mcpPath(prefix),
    JSON.stringify({ mcpServers: { playwright: { command: "npx", args: ["playwright"] } } }, null, 2),
  );
  const conf = join(prefix, ".openviking", "ovcli.conf");
  writeFileSync(conf, "url = \"x\"\napi_key = \"y\"\n");
  runInstall(prefix, ["--with-steering", "--with-skill"]);
  assert.ok(existsSync(join(bundleRoot(prefix), "lib", "agent-hook-runtime.mjs")), "lib/ installed before uninstall");
  // Add an unrelated hook file that must survive.
  const foreignHook = join(prefix, ".kiro", "hooks", "my-other-hook.json");
  writeFileSync(foreignHook, JSON.stringify({ version: "v1", hooks: [] }));

  const r = runUninstall(prefix, ["--purge-bundle", "--remove-steering"]);
  assert.equal(r.status, 0, r.stderr);

  for (const e of ["session-start", "user-prompt-submit", "pre-tool-use", "stop"]) {
    assert.equal(existsSync(hookPath(prefix, e)), false, `${e} removed`);
  }
  assert.ok(existsSync(foreignHook), "unrelated hook preserved");

  const mcp = JSON.parse(readFileSync(mcpPath(prefix), "utf8"));
  assert.equal(mcp.mcpServers.openviking, undefined, "openviking entry removed");
  assert.ok(mcp.mcpServers.playwright, "playwright preserved");

  // The official shared runtime and credentials are intact.
  assert.ok(existsSync(join(officialLib, "agent-hook-runtime.mjs")), "official shared lib intact");
  assert.ok(existsSync(conf), "ovcli.conf intact");
  // Steering + skill + bundle (with lib/) removed.
  assert.equal(existsSync(join(prefix, ".kiro", "steering", "openviking-memory.md")), false);
  assert.equal(existsSync(join(prefix, ".kiro", "skills", "openviking-memory")), false);
  assert.equal(existsSync(bundleRoot(prefix)), false, "bundle, including lib/, removed");
});

test("--dry-run lists the vendored lib/ and every bundled script (incl. request-budget.mjs) and writes nothing", () => {
  const prefix = freshPrefix();
  mkdirSync(dirname(mcpPath(prefix)), { recursive: true });
  writeFileSync(
    mcpPath(prefix),
    JSON.stringify({ mcpServers: { other: { command: "x", env: { TOKEN: "foreign-env-marker" } } } }),
  );
  const r = runInstall(prefix, ["--dry-run"]);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /foreign-env-marker/, "foreign MCP server env is never echoed");
  assert.match(r.stdout, /other servers kept untouched: other/);
  assert.match(r.stdout, /\[dry-run\] copy lib -> /, "lib/ is part of the plan");
  assert.match(r.stdout, /\+ lib\/agent-hook-runtime\.mjs/, "lib/ files are listed");
  for (const file of ["hook.mjs", "request-budget.mjs", "uri-guard.mjs"]) {
    assert.match(r.stdout, new RegExp(`\\+ scripts/${file.replace(".", "\\.")}`), file);
  }
  assert.doesNotMatch(r.stdout, /check-upstream/);
  assert.doesNotMatch(r.stdout, /memory-plugin-shared|shared runtime/, "no shared-runtime preflight or path");
  assert.equal(existsSync(join(prefix, ".kiro", "hooks")), false, "dry run wrote no hook files");
  assert.equal(existsSync(`${mcpPath(prefix)}.bak`), false, "dry run did not touch mcp.json");
  assert.doesNotMatch(readFileSync(mcpPath(prefix), "utf8"), /openviking/, "mcp.json not merged");
  assert.equal(existsSync(bundleRoot(prefix)), false, "dry run copied no bundle");
});

test("uninstall is idempotent (nothing to remove → exit 0)", () => {
  const prefix = freshPrefix();
  const r = runUninstall(prefix);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /nothing to remove/);
});
