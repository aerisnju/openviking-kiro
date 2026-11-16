#!/usr/bin/env node

/**
 * Upstream drift check and sync for openviking-kiro.
 *
 * This project copies or mirrors a few files from the official OpenViking
 * repository (volcengine/OpenViking, examples/agent-hook-plugin) and imports
 * the shared runtime that official installers put in
 * ~/.openviking/agent-integrations/memory-plugin-shared/lib. Upstream changes
 * without notice, so this tool compares against a local clone and says what to
 * re-sync or re-review. upstream.lock.json is the provenance record.
 *
 * File classes in the lock:
 *   A  verbatim copy of an upstream file (must stay byte-identical; --sync re-copies)
 *   B  adapted copy (Kiro-specific edits; a human re-reviews when upstream moves)
 *   C  independent file that mirrors an upstream pattern (same: human review)
 *
 * Usage:
 *   node scripts/check-upstream.mjs --upstream <clone> [options]
 *
 *   --upstream <path>   clone of volcengine/OpenViking (default: $OPENVIKING_UPSTREAM)
 *   --installed <path>  agent-integrations dir (default: <home>/.openviking/agent-integrations)
 *   --json              machine-readable report on stdout
 *   --sync              re-copy class A files that drifted from the upstream working tree
 *   --update-lock       after a human review, record the current upstream state as the
 *                       baseline for every file (refuses while class A is not identical)
 *   --force             with --sync: copy even if the upstream working tree is dirty for those paths
 *   --remote            also compare the clone HEAD with the official main branch
 *                       (`git ls-remote`; URL from OPENVIKING_UPSTREAM_REMOTE, default
 *                       https://github.com/volcengine/OpenViking.git). Nothing is fetched.
 *   --strict            class B/C changes, and a clone behind the remote main, make the exit code 1
 *   --project <path>    project root (default: the parent of scripts/; used by the tests)
 *
 * Exit code: 0 clean; 1 class A drift, a missing/broken imported symbol, a missing
 * lock or local dependency, or a refused sync; 2 usage or I/O error, including an
 * unreachable --remote (the local report is still printed). Class B/C changes and
 * a clone that is behind the remote are warnings (exit 0) unless --strict.
 *
 * Read-only toward the upstream clone: only `git` reads (GIT_OPTIONAL_LOCKS=0,
 * fsmonitor off) and file reads; it never fetches, pulls or checks out, and it
 * writes only inside the project (class A files and upstream.lock.json).
 * Zero dependencies; Node >= 18.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const SCHEMA_VERSION = 1;
export const LOCK_NAME = "upstream.lock.json";
const UPSTREAM_REPO = "volcengine/OpenViking";
const PLUGIN_JSON = "examples/agent-hook-plugin/plugin.json";
const SHARED_LIB = "examples/memory-plugin-shared/lib";
const INSTALL_SH = "examples/memory-plugin-shared/install.sh";
// Upstream files whose host or harness lists matter to us even though we do not import them.
const HOST_LIST_PATHS = [
  `${SHARED_LIB}/config-schema.mjs`, // HARNESS_KEYS
  "examples/agent-hook-plugin/hosts/index.mjs", // HOSTS
  INSTALL_SH, // AGENT_HOOK_HOSTS
];
const DEFAULT_REMOTE = "https://github.com/volcengine/OpenViking.git";
const REMOTE_REF = "refs/heads/main";
const REMOTE_TIMEOUT_MS = 60000;
const SCAN_DIRS = ["hosts", "scripts", "servers"];
const SCAN_SKIP = new Set(["check-upstream.mjs", "check-test-prereqs.mjs"]);
const DEFAULT_PROJECT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------- hashing

export const sha256Hex = (buf) => createHash("sha256").update(buf).digest("hex");

/** Normalize CRLF to LF byte-for-byte (latin1 round-trip keeps every other byte). */
export function lfNormalize(buf) {
  const text = buf.toString("latin1");
  return text.includes("\r\n") ? Buffer.from(text.replace(/\r\n/g, "\n"), "latin1") : buf;
}

/** The git blob id of `buf` (SHA-1 object format), without running git. */
export function blobSha(buf) {
  return createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
}

// ---------------------------------------------------------------- git (read-only)

function makeGit(dir) {
  const base = ["--no-optional-locks", "-C", dir, "-c", "core.fsmonitor=false", "-c", "core.quotepath=off"];
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
  return function git(args, opts = {}) {
    const r = spawnSync("git", [...base, ...args], { encoding: "utf8", env, windowsHide: true, timeout: opts.timeout });
    return { ok: r.status === 0, status: r.status, stdout: r.stdout || "", stderr: r.stderr || "", error: r.error, signal: r.signal };
  };
}

// ---------------------------------------------------------------- CLI

const USAGE = `usage: node scripts/check-upstream.mjs --upstream <clone of volcengine/OpenViking> [options]
  --upstream <path>   upstream clone (default: env OPENVIKING_UPSTREAM)
  --installed <path>  agent-integrations dir (default: <home>/.openviking/agent-integrations)
  --json              JSON report on stdout
  --sync              re-copy class A files that drifted (from the upstream working tree)
  --update-lock       record the current upstream state as the reviewed baseline
  --force             with --sync: allow a dirty upstream working tree for the copied paths
  --remote            compare the clone HEAD with the official main (git ls-remote; URL from
                      env OPENVIKING_UPSTREAM_REMOTE, default ${DEFAULT_REMOTE}). Nothing is fetched.
  --strict            class B/C changes, and a clone behind the remote main, exit 1
  --project <path>    project root (default: this repo)
exit: 0 clean | 1 drift / broken import / refused sync / lock problem | 2 usage or I/O error, or --remote unreachable`;

export function parseArgs(argv, env = process.env) {
  const args = {
    upstream: env.OPENVIKING_UPSTREAM || "",
    installed: "",
    project: DEFAULT_PROJECT,
    json: false,
    sync: false,
    updateLock: false,
    force: false,
    remote: false,
    remoteUrl: env.OPENVIKING_UPSTREAM_REMOTE || DEFAULT_REMOTE,
    strict: false,
    help: false,
  };
  const value = (i, name) => {
    if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) throw new UsageError(`${name} needs a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--upstream") args.upstream = value(i++, a);
    else if (a === "--installed") args.installed = value(i++, a);
    else if (a === "--project") args.project = resolve(value(i++, a));
    else if (a === "--json") args.json = true;
    else if (a === "--sync") args.sync = true;
    else if (a === "--update-lock") args.updateLock = true;
    else if (a === "--force") args.force = true;
    else if (a === "--remote") args.remote = true;
    else if (a === "--strict") args.strict = true;
    else if (a === "--help" || a === "-h") args.help = true;
    else throw new UsageError(`unknown option ${a}`);
  }
  if (!args.installed) args.installed = join(homedir(), ".openviking", "agent-integrations");
  return args;
}

class UsageError extends Error {}

// ---------------------------------------------------------------- project scan

function walk(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

const posixRel = (from, to) => relative(from, to).split(sep).join("/");

function parseClause(clause) {
  const names = [];
  const braces = clause.match(/\{([\s\S]*)\}/);
  const rest = clause.replace(/\{[\s\S]*\}/, "");
  if (braces) {
    for (const part of braces[1].split(",")) {
      const name = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0].trim();
      if (name) names.push(name);
    }
  }
  if (/\*\s*as\s+[\w$]+/.test(rest)) names.push("*");
  else if (/[\w$]+/.test(rest.replace(/,/g, " "))) names.push("default");
  return names;
}

/**
 * Parse (do not hard-code) what the project imports from the shared runtime and
 * which relative imports of its own files do not resolve.
 * Returns { modules: { "<lib module>": [symbols] }, missingLocal: [{file, specifier}] }.
 */
export function scanProject(project) {
  const modules = new Map();
  const missingLocal = [];
  const add = (mod, syms) => {
    if (!modules.has(mod)) modules.set(mod, new Set());
    for (const s of syms) modules.get(mod).add(s);
  };
  const files = SCAN_DIRS.flatMap((d) => walk(join(project, d))).filter(
    (f) => f.endsWith(".mjs") && !SCAN_SKIP.has(f.split(sep).pop()),
  );
  for (const file of files) {
    const src = readFileSync(file, "utf8");
    const specs = [];
    for (const m of src.matchAll(/^[ \t]*(?:import|export)\s+([^;=()]*?)\s+from\s+["']([^"']+)["']/gm)) {
      specs.push({ clause: m[1], spec: m[2] });
    }
    for (const m of src.matchAll(/^[ \t]*import\s+["']([^"']+)["']/gm)) specs.push({ clause: "", spec: m[1] });
    for (const m of src.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) specs.push({ clause: "", spec: m[1] });
    for (const { clause, spec } of specs) {
      const lib = /^(?:\.\.\/)+memory-plugin-shared\/lib\/(.+)$/.exec(spec);
      if (lib) {
        add(lib[1], clause ? parseClause(clause) : []);
      } else if (spec.startsWith("./") || spec.startsWith("../")) {
        if (!existsSync(resolve(dirname(file), spec))) {
          missingLocal.push({ file: posixRel(project, file), specifier: spec });
        }
      }
    }
  }
  const sorted = Object.fromEntries(
    [...modules.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([m, s]) => [m, [...s].sort()]),
  );
  return { modules: sorted, missingLocal };
}

// ---------------------------------------------------------------- lock

function readLock(project) {
  const path = join(project, LOCK_NAME);
  if (!existsSync(path)) return { error: `${LOCK_NAME} not found in the project` };
  try {
    const lock = JSON.parse(readFileSync(path, "utf8"));
    if (lock.schemaVersion !== SCHEMA_VERSION) {
      return { error: `${LOCK_NAME}: unsupported schemaVersion ${lock.schemaVersion} (this tool reads ${SCHEMA_VERSION})` };
    }
    if (!Array.isArray(lock.files)) return { error: `${LOCK_NAME}: "files" must be an array` };
    return { lock, path };
  } catch (error) {
    return { error: `${LOCK_NAME}: ${error.message}` };
  }
}

const KEY_ORDER = [
  "path", "class", "upstreamRepo", "upstreamPath", "upstreamCommit", "upstreamCommitDate",
  "upstreamBlob", "upstreamSha256", "localSha256", "alsoWatch", "note",
];

function orderedEntry(entry) {
  const out = {};
  for (const k of KEY_ORDER) if (entry[k] !== undefined) out[k] = entry[k];
  for (const k of Object.keys(entry)) if (!(k in out)) out[k] = entry[k];
  return out;
}

function serializeLock(lock) {
  const out = { ...lock, files: lock.files.map(orderedEntry) };
  return `${JSON.stringify(out, null, 2)}\n`;
}

function writeInside(project, target, content) {
  const root = resolve(project) + sep;
  if (!resolve(target).startsWith(root)) throw new Error(`refusing to write outside the project: ${target}`);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

// ---------------------------------------------------------------- checks

function commitsSince(git, fromCommit, upstreamPaths) {
  const known = fromCommit && git(["cat-file", "-e", `${fromCommit}^{commit}`]).ok;
  const range = known ? [`${fromCommit}..HEAD`] : ["-n", "5"];
  const r = git(["log", "--full-history", "--no-merges", "--format=%h%x09%cs%x09%s", ...range, "--", ...upstreamPaths]);
  const commits = r.stdout
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [sha, date, ...subject] = l.split("\t");
      return { sha, date, subject: subject.join("\t") };
    });
  return { commits, baselineKnown: Boolean(known) };
}

function upstreamBytes(upstream, rel) {
  const path = join(upstream, ...rel.split("/"));
  return existsSync(path) && statSync(path).isFile() ? lfNormalize(readFileSync(path)) : null;
}

function checkFiles({ project, upstream, git, lock }) {
  const results = [];
  for (const entry of lock.files) {
    const localPath = join(project, ...entry.path.split("/"));
    const local = existsSync(localPath) ? lfNormalize(readFileSync(localPath)) : null;
    const up = upstreamBytes(upstream, entry.upstreamPath);
    const result = {
      path: entry.path,
      class: entry.class,
      upstreamPath: entry.upstreamPath,
      lockCommit: entry.upstreamCommit || null,
      status: "",
      commits: [],
      notes: [],
    };
    if (!local) {
      result.status = "LOCAL-MISSING";
    } else if (!up) {
      result.status = "UPSTREAM-MISSING";
    } else if (entry.class === "A") {
      result.status = sha256Hex(local) === sha256Hex(up) ? "IDENTICAL" : "DRIFTED";
    } else {
      const watched = [
        { upstreamPath: entry.upstreamPath, upstreamBlob: entry.upstreamBlob },
        ...(entry.alsoWatch || []),
      ];
      const changed = [];
      for (const w of watched) {
        const bytes = upstreamBytes(upstream, w.upstreamPath);
        if (!bytes) {
          changed.push(w.upstreamPath);
          result.notes.push(`watched upstream file is gone: ${w.upstreamPath}`);
        } else if (!w.upstreamBlob) {
          changed.push(w.upstreamPath);
          result.notes.push(`no reviewed baseline recorded for ${w.upstreamPath}`);
        } else if (blobSha(bytes) !== w.upstreamBlob) {
          changed.push(w.upstreamPath);
        }
      }
      result.status = changed.length ? "CHANGED" : "UNCHANGED";
      // Commits that touched any watched path since the reviewed commit, changed or not.
      const since = commitsSince(git, entry.upstreamCommit, watched.map((w) => w.upstreamPath));
      result.commits = since.commits;
      if (!since.baselineKnown) result.notes.push("reviewed commit is not in this clone; showing the latest commits instead");
    }
    if (result.status === "DRIFTED") {
      const since = commitsSince(git, entry.upstreamCommit, [entry.upstreamPath]);
      result.commits = since.commits;
      if (!since.baselineKnown) result.notes.push("synced commit is not in this clone; showing the latest commits instead");
    }
    if (local && entry.localSha256 && sha256Hex(local) !== entry.localSha256) {
      result.notes.push(`local file differs from the lock's localSha256; run --update-lock after review`);
    }
    results.push(result);
  }
  return results;
}

function walkLib(dir) {
  const out = new Map();
  for (const file of walk(dir)) out.set(posixRel(dir, file), sha256Hex(lfNormalize(readFileSync(file))));
  return out;
}

function compareLibs(upstreamLib, installedLib) {
  if (!existsSync(upstreamLib) || !existsSync(installedLib)) return null;
  const up = walkLib(upstreamLib);
  const ins = walkLib(installedLib);
  const differing = [];
  const onlyUpstream = [];
  const onlyInstalled = [];
  for (const [rel, hash] of up) {
    if (!ins.has(rel)) onlyUpstream.push(rel);
    else if (ins.get(rel) !== hash) differing.push(rel);
  }
  for (const rel of ins.keys()) if (!up.has(rel)) onlyInstalled.push(rel);
  return {
    upstreamFiles: up.size,
    installedFiles: ins.size,
    identical: up.size - differing.length - onlyUpstream.length,
    differing,
    onlyUpstream,
    onlyInstalled,
  };
}

async function verifyLib(label, libDir, modules) {
  const out = { label, found: existsSync(libDir), results: [] };
  if (!out.found) return out;
  for (const [mod, symbols] of Object.entries(modules)) {
    const file = join(libDir, ...mod.split("/"));
    if (!existsSync(file)) {
      out.results.push({ module: mod, symbol: null, status: "MODULE-MISSING" });
      continue;
    }
    let ns;
    try {
      ns = await import(pathToFileURL(file).href);
    } catch (error) {
      out.results.push({ module: mod, symbol: null, status: "MODULE-ERROR", detail: String(error?.message || error).split("\n")[0] });
      continue;
    }
    if (!symbols.length) out.results.push({ module: mod, symbol: null, status: "OK", type: "module" });
    for (const symbol of symbols) {
      if (symbol === "*") {
        out.results.push({ module: mod, symbol, status: "OK", type: "namespace" });
      } else if (!(symbol in ns)) {
        out.results.push({ module: mod, symbol, status: "MISSING" });
      } else {
        out.results.push({ module: mod, symbol, status: "OK", type: typeof ns[symbol] === "function" ? "function" : "value" });
      }
    }
  }
  return out;
}

const brokenIn = (lib) => (lib?.results || []).filter((r) => r.status !== "OK");

// ---------------------------------------------------------------- remote (read-only)

const firstLine = (text) => String(text || "").trim().split("\n")[0] || "";
// Printed remote URLs and git messages never show user:password@ parts.
const redactUrl = (text) => String(text).replace(/\/\/[^/\s@]+@/g, "//***@");

/**
 * Compare the clone HEAD with the official main branch using one `git ls-remote`
 * (refs only). The clone is never fetched: a remote commit the clone does not
 * have makes the state CLONE-BEHIND, and the user refreshes the clone themselves.
 * `behind` means the remote main has commits this clone does not have.
 */
export function checkRemote({ git, cloneHead, remoteUrl }) {
  const out = {
    requested: true,
    url: redactUrl(remoteUrl),
    cloneHead,
    remoteHead: null,
    state: null,
    behind: null,
    commitsBehind: null,
    commitsAhead: null,
    error: null,
  };
  const unreachable = (detail) => {
    out.state = "UNREACHABLE";
    out.error = redactUrl(detail);
    return out;
  };
  if (remoteUrl.startsWith("-")) return unreachable("the remote URL must not start with '-'");
  const ls = git(["ls-remote", remoteUrl, REMOTE_REF], { timeout: REMOTE_TIMEOUT_MS });
  if (ls.error?.code === "ETIMEDOUT" || ls.signal) return unreachable(`git ls-remote timed out after ${REMOTE_TIMEOUT_MS / 1000} s`);
  if (ls.error) return unreachable(`git ls-remote could not run: ${ls.error.message}`);
  if (!ls.ok) return unreachable(firstLine(ls.stderr) || `git ls-remote exited with ${ls.status}`);
  const line = ls.stdout.split("\n").find((l) => l.endsWith(`\t${REMOTE_REF}`));
  if (!line) return unreachable(`the remote has no ${REMOTE_REF}`);
  const remoteHead = line.split("\t")[0];
  out.remoteHead = remoteHead;
  if (remoteHead === cloneHead) {
    Object.assign(out, { state: "UP-TO-DATE", behind: false, commitsBehind: 0, commitsAhead: 0 });
    return out;
  }
  if (!git(["cat-file", "-e", `${remoteHead}^{commit}`]).ok) {
    // The clone cannot contain this commit, so it is behind or diverged. Only a fetch tells which.
    Object.assign(out, { state: "CLONE-BEHIND", behind: true });
    return out;
  }
  const count = (range) => Number(git(["rev-list", "--count", range]).stdout.trim());
  out.commitsBehind = count(`${cloneHead}..${remoteHead}`);
  out.commitsAhead = count(`${remoteHead}..${cloneHead}`);
  out.behind = out.commitsBehind > 0;
  if (out.commitsBehind > 0 && out.commitsAhead === 0) out.state = "CLONE-BEHIND";
  else if (out.commitsBehind === 0 && out.commitsAhead > 0) out.state = "CLONE-AHEAD";
  else out.state = "DIVERGED";
  return out;
}

// ---------------------------------------------------------------- updates since lock (read-only)

const ancestry = (git, a, b) => {
  const r = git(["merge-base", "--is-ancestor", a, b]);
  return r.status === 0 ? true : r.status === 1 ? false : null;
};

/**
 * Upstream commits between the lock's upstream.commit and the clone HEAD that
 * touch a tracked path. Tracked paths: every class A/B/C upstream path (and its
 * alsoWatch paths), each shared-lib module this project imports, and the
 * HARNESS/host list files. Read-only `git log`; nothing is fetched.
 */
export function updatesSinceLock({ git, lock, head, modules, upstreamCheck }) {
  const tracked = new Map(); // upstream path -> Set of group labels (A, B, C, shared-lib, host-list)
  const track = (path, group) => {
    if (!tracked.has(path)) tracked.set(path, new Set());
    tracked.get(path).add(group);
  };
  for (const f of lock.files) {
    track(f.upstreamPath, f.class);
    for (const w of f.alsoWatch || []) track(w.upstreamPath, f.class);
  }
  for (const mod of Object.keys(modules)) track(`${SHARED_LIB}/${mod}`, "shared-lib");
  for (const p of HOST_LIST_PATHS) track(p, "host-list");
  const paths = [...tracked.keys()];

  const base = lock.upstream?.commit || null;
  const baseKnown = Boolean(base) && git(["cat-file", "-e", `${base}^{commit}`]).ok;
  const isAncestor = baseKnown ? ancestry(git, base, head) : null;

  const byPath = new Map(paths.map((p) => [p, []]));
  const commits = new Map(); // sha -> commit, newest first
  if (baseKnown && paths.length) {
    const log = git([
      "--literal-pathspecs", "log", "--full-history", "--no-merges", "--no-renames",
      "--format=COMMIT%x09%h%x09%cs%x09%s", "--name-only",
      `${base}..${head}`, "--", ...paths,
    ]);
    let current = null;
    for (const line of log.stdout.split("\n")) {
      if (line.startsWith("COMMIT\t")) {
        const [, sha, date, ...subject] = line.split("\t");
        current = { sha, date, subject: subject.join("\t"), paths: [] };
        commits.set(sha, current);
      } else if (line && current && byPath.has(line)) {
        current.paths.push(line);
        byPath.get(line).push(current.sha);
      }
    }
  }
  const labelsOf = (p) => [...tracked.get(p)].sort();
  const commitList = [...commits.values()].map((c) => ({
    sha: c.sha,
    date: c.date,
    subject: c.subject,
    paths: c.paths,
    classes: [...new Set(c.paths.flatMap(labelsOf))].sort(),
  }));

  const labels = [...new Set([...tracked.values()].flatMap((s) => [...s]))].sort();
  const byClass = {};
  for (const label of labels) {
    const members = paths.filter((p) => tracked.get(p).has(label));
    byClass[label] = {
      paths: members.length,
      changedPaths: members.filter((p) => byPath.get(p).length).length,
      commits: commitList.filter((c) => c.paths.some((p) => tracked.get(p).has(label))).length,
    };
  }

  const byPathOut = {};
  for (const p of paths) byPathOut[p] = { classes: labelsOf(p), commits: byPath.get(p) };

  const symbolRows = upstreamCheck?.found ? upstreamCheck.results : null;
  const moduleRows = Object.keys(modules).map((mod) => {
    const path = `${SHARED_LIB}/${mod}`;
    const rows = (symbolRows || []).filter((r) => r.module === mod);
    const moduleLevel = rows.find((r) => r.symbol === null);
    return {
      module: mod,
      path,
      changes: byPath.get(path).length,
      commits: byPath.get(path),
      status: symbolRows ? (moduleLevel ? moduleLevel.status : "OK") : "NOT-CHECKED",
      symbols: rows.filter((r) => r.symbol).map((r) => ({ symbol: r.symbol, status: r.status })),
    };
  });

  return {
    baseline: {
      commit: base,
      date: lock.upstream?.commitDate || null,
      known: baseKnown,
      isAncestorOfHead: isAncestor,
    },
    head,
    trackedPaths: paths.length,
    commits: commitList,
    byClass,
    byPath: byPathOut,
    modules: moduleRows,
  };
}

// ---------------------------------------------------------------- actions

function doSync({ project, upstream, git, lock, results, force, report }) {
  const drifted = results.filter((r) => r.class === "A" && (r.status === "DRIFTED" || r.status === "LOCAL-MISSING"));
  report.sync = { requested: true, copied: [], refused: false };
  if (!drifted.length) return false;
  const dirty = drifted.filter((r) => git(["status", "--porcelain", "--untracked-files=no", "--", r.upstreamPath]).stdout.trim());
  if (dirty.length && !force) {
    report.sync.refused = true;
    report.errors.push(
      `sync refused: the upstream working tree has uncommitted changes in ${dirty.map((r) => r.upstreamPath).join(", ")} (commit or stash them there, or pass --force)`,
    );
    return false;
  }
  const head = git(["rev-parse", "HEAD"]).stdout.trim();
  const headDate = git(["log", "-1", "--format=%cI", "HEAD"]).stdout.trim();
  for (const r of drifted) {
    const bytes = upstreamBytes(upstream, r.upstreamPath);
    if (!bytes) {
      report.errors.push(`sync: upstream file is gone: ${r.upstreamPath}`);
      continue;
    }
    writeInside(project, join(project, ...r.path.split("/")), bytes);
    const entry = lock.files.find((e) => e.path === r.path);
    Object.assign(entry, {
      upstreamCommit: head,
      upstreamCommitDate: headDate,
      upstreamBlob: blobSha(bytes),
      upstreamSha256: sha256Hex(bytes),
      localSha256: sha256Hex(bytes),
    });
    report.sync.copied.push(r.path);
  }
  writeInside(project, join(project, LOCK_NAME), serializeLock(lock));
  return true;
}

function doUpdateLock({ project, upstream, git, lock, scan, report }) {
  const head = git(["rev-parse", "HEAD"]).stdout.trim();
  const headDate = git(["log", "-1", "--format=%cI", "HEAD"]).stdout.trim();
  const problems = [];
  for (const entry of lock.files) {
    const local = existsSync(join(project, ...entry.path.split("/"))) ? lfNormalize(readFileSync(join(project, ...entry.path.split("/")))) : null;
    const up = upstreamBytes(upstream, entry.upstreamPath);
    if (!local) problems.push(`${entry.path}: local file is missing`);
    else if (!up) problems.push(`${entry.path}: upstream file is gone (${entry.upstreamPath})`);
    else if (entry.class === "A" && sha256Hex(local) !== sha256Hex(up)) problems.push(`${entry.path}: class A is not identical to upstream; run --sync first`);
  }
  if (problems.length) {
    report.errors.push(`update-lock refused: ${problems.join("; ")}`);
    return false;
  }
  for (const entry of lock.files) {
    const local = lfNormalize(readFileSync(join(project, ...entry.path.split("/"))));
    const up = upstreamBytes(upstream, entry.upstreamPath);
    entry.upstreamRepo = UPSTREAM_REPO;
    entry.upstreamCommit = head;
    entry.upstreamCommitDate = headDate;
    entry.upstreamBlob = blobSha(up);
    entry.localSha256 = sha256Hex(local);
    if (entry.class === "A") entry.upstreamSha256 = sha256Hex(up);
    else delete entry.upstreamSha256;
    if (entry.alsoWatch) {
      entry.alsoWatch = entry.alsoWatch.map((w) => {
        const bytes = upstreamBytes(upstream, w.upstreamPath);
        return { upstreamPath: w.upstreamPath, upstreamBlob: bytes ? blobSha(bytes) : w.upstreamBlob };
      });
    }
  }
  let pluginVersion = lock.upstream?.pluginVersion || "";
  const pj = upstreamBytes(upstream, PLUGIN_JSON);
  if (pj) {
    try { pluginVersion = JSON.parse(pj.toString("utf8")).version || pluginVersion; } catch { /* keep */ }
  }
  lock.upstream = { repo: UPSTREAM_REPO, commit: head, commitDate: headDate, pluginVersion };
  lock.sharedLibImports = scan.modules;
  writeInside(project, join(project, LOCK_NAME), serializeLock(lock));
  report.updateLock = { updated: true, commit: head, pluginVersion };
  return true;
}

// ---------------------------------------------------------------- run

export async function run(argv, env = process.env) {
  const args = parseArgs(argv, env);
  const report = {
    tool: "check-upstream",
    schemaVersion: SCHEMA_VERSION,
    upstream: null,
    files: [],
    localDependencies: [],
    imports: null,
    libCompare: null,
    updates: null,
    remote: {
      requested: args.remote,
      url: args.remote ? redactUrl(args.remoteUrl) : null,
      cloneHead: null,
      remoteHead: null,
      state: null,
      behind: null,
      commitsBehind: null,
      commitsAhead: null,
      error: null,
    },
    sync: { requested: false },
    updateLock: { requested: args.updateLock },
    warnings: [],
    errors: [],
    exitCode: 0,
  };
  if (args.help) return { args, report, help: true };
  if (!args.upstream) throw new UsageError("--upstream <clone of volcengine/OpenViking> is required (or set OPENVIKING_UPSTREAM)");
  const upstream = resolve(args.upstream);
  if (!existsSync(upstream) || !statSync(upstream).isDirectory()) throw new UsageError(`upstream path is not a directory: ${upstream}`);
  const git = makeGit(upstream);
  const inside = git(["rev-parse", "--is-inside-work-tree"]);
  if (inside.error?.code === "ENOENT") throw new UsageError("git is not installed or not on PATH");
  if (!inside.ok || inside.stdout.trim() !== "true") throw new UsageError(`upstream path is not a git working tree: ${upstream}`);
  if (!existsSync(join(upstream, ...PLUGIN_JSON.split("/")))) {
    throw new UsageError(`${upstream} does not look like volcengine/OpenViking (missing ${PLUGIN_JSON})`);
  }
  if (!existsSync(args.project)) throw new UsageError(`project path does not exist: ${args.project}`);

  const loaded = readLock(args.project);
  if (loaded.error) {
    report.errors.push(loaded.error);
    report.exitCode = 1;
    if (args.remote) {
      report.remote.state = "NOT-CHECKED";
      report.remote.error = "the remote check did not run because the lock could not be read";
    }
    return { args, report };
  }
  const lock = loaded.lock;
  const scan = scanProject(args.project);

  // Actions first, so the report below describes the resulting state.
  let results = checkFiles({ project: args.project, upstream, git, lock });
  if (args.sync) {
    if (doSync({ project: args.project, upstream, git, lock, results, force: args.force, report })) {
      results = checkFiles({ project: args.project, upstream, git, lock });
    }
  }
  if (args.updateLock && !report.errors.length) {
    if (doUpdateLock({ project: args.project, upstream, git, lock, scan, report })) {
      results = checkFiles({ project: args.project, upstream, git, lock });
    }
  }

  const head = git(["rev-parse", "HEAD"]).stdout.trim();
  const dirty = git(["status", "--porcelain", "--untracked-files=no"]).stdout.trim().length > 0;
  let upstreamVersion = "";
  try {
    upstreamVersion = JSON.parse(readFileSync(join(upstream, ...PLUGIN_JSON.split("/")), "utf8")).version || "";
  } catch { /* reported as unknown */ }
  const kiro = git(["grep", "-i", "-l", "-w", "kiro"]);
  const kiroFiles = kiro.ok ? kiro.stdout.split("\n").filter(Boolean) : [];
  report.upstream = {
    head,
    branch: git(["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim(),
    commitDate: git(["log", "-1", "--format=%cI", "HEAD"]).stdout.trim(),
    dirty,
    lockCommit: lock.upstream?.commit || null,
    lockPluginVersion: lock.upstream?.pluginVersion || null,
    pluginVersion: upstreamVersion,
    pluginVersionChanged: Boolean(upstreamVersion && lock.upstream?.pluginVersion && upstreamVersion !== lock.upstream.pluginVersion),
    mentionsKiro: { count: kiroFiles.length, files: kiroFiles.slice(0, 20) },
  };
  report.files = results;
  report.localDependencies = scan.missingLocal;

  // Imported symbols, verified against the upstream clone and the installed runtime.
  const upstreamLib = join(upstream, ...SHARED_LIB.split("/"));
  const installedLib = join(resolve(args.installed), "memory-plugin-shared", "lib");
  const upstreamCheck = await verifyLib("upstream", upstreamLib, scan.modules);
  const installedCheck = await verifyLib("installed", installedLib, scan.modules);
  const lockedImports = lock.sharedLibImports || {};
  const importDelta = [];
  for (const [mod, syms] of Object.entries(scan.modules)) {
    for (const s of syms) if (!(lockedImports[mod] || []).includes(s)) importDelta.push(`${mod}:${s}`);
  }
  report.imports = {
    modules: scan.modules,
    symbolCount: Object.values(scan.modules).reduce((n, s) => n + s.length, 0),
    notInLock: importDelta,
    upstream: upstreamCheck,
    installed: installedCheck,
  };
  report.libCompare = compareLibs(upstreamLib, installedLib);
  report.updates = updatesSinceLock({ git, lock, head, modules: scan.modules, upstreamCheck });
  report.remote = args.remote
    ? checkRemote({ git, cloneHead: head, remoteUrl: args.remoteUrl })
    : { ...report.remote, cloneHead: head };

  // Warnings and errors.
  for (const r of results) {
    if (r.class === "A" && r.status !== "IDENTICAL") report.errors.push(`class A ${r.path}: ${r.status}`);
    if (r.class !== "A" && r.status === "CHANGED") report.warnings.push(`class ${r.class} ${r.path}: upstream changed since it was last reviewed`);
    if (r.class !== "A" && (r.status === "UPSTREAM-MISSING" || r.status === "LOCAL-MISSING")) report.errors.push(`class ${r.class} ${r.path}: ${r.status}`);
  }
  for (const d of scan.missingLocal) report.errors.push(`${d.file} imports ${d.specifier}, which does not exist locally (a new upstream sibling? add it to ${LOCK_NAME} as class A and copy it)`);
  if (!upstreamCheck.found) report.errors.push(`upstream shared lib not found at ${SHARED_LIB}`);
  for (const b of brokenIn(upstreamCheck)) report.errors.push(`BREAKING upstream lib: ${b.module}${b.symbol ? ` ${b.symbol}` : ""} ${b.status}${b.detail ? ` (${b.detail})` : ""}`);
  if (!installedCheck.found) report.warnings.push(`installed shared lib not found (${installedLib}); import check skipped for it`);
  for (const b of brokenIn(installedCheck)) report.errors.push(`BREAKING installed lib: ${b.module}${b.symbol ? ` ${b.symbol}` : ""} ${b.status}${b.detail ? ` (${b.detail})` : ""}`);
  if (importDelta.length) report.warnings.push(`imports not recorded in the lock: ${importDelta.join(", ")} (run --update-lock after review)`);
  if (report.upstream.pluginVersionChanged) report.warnings.push(`upstream plugin version ${upstreamVersion} differs from the lock (${lock.upstream.pluginVersion})`);
  if (dirty) report.warnings.push("the upstream working tree has uncommitted changes; results describe that working tree");
  if (kiroFiles.length) report.warnings.push(`upstream now mentions "kiro" in ${kiroFiles.length} tracked file(s): check whether official support exists`);
  if (report.libCompare && (report.libCompare.differing.length || report.libCompare.onlyUpstream.length || report.libCompare.onlyInstalled.length)) {
    report.warnings.push("installed shared lib differs from the upstream clone (version skew); re-run an official installer to update it");
  }
  const remote = report.remote;
  if (remote.state === "UNREACHABLE") report.errors.push(`--remote: ${remote.error}`);
  else if (remote.state === "CLONE-BEHIND" || remote.state === "DIVERGED" || remote.state === "CLONE-AHEAD") {
    report.warnings.push(remoteWarning(remote));
  }
  if (args.strict) {
    for (const r of results) if (r.class !== "A" && r.status === "CHANGED") report.errors.push(`strict: class ${r.class} ${r.path} changed upstream`);
    if (remote.behind) report.errors.push(`strict: the clone is behind the official main (${remote.state})`);
  }
  report.exitCode = report.errors.length ? 1 : 0;
  // An unreadable remote makes part of the check impossible, so it gets its own code.
  if (remote.state === "UNREACHABLE") report.exitCode = 2;
  return { args, report };
}

// ---------------------------------------------------------------- output

function remoteWarning(r) {
  const remoteShort = r.remoteHead ? r.remoteHead.slice(0, 12) : "?";
  if (r.state === "CLONE-AHEAD") {
    return `clone HEAD has ${r.commitsAhead} commit(s) that the official main does not have (CLONE-AHEAD); this tool does not change the clone`;
  }
  if (r.state === "DIVERGED") {
    return `clone HEAD and the official main have diverged (${r.commitsAhead} commit(s) only in the clone, ${r.commitsBehind} only upstream); resolve by hand, this tool does not change the clone`;
  }
  const how = r.commitsBehind === null
    ? `remote head ${remoteShort} is not in this clone, so the clone is behind or diverged; fetch to tell which`
    : `the official main has ${r.commitsBehind} commit(s) this clone does not have (remote ${remoteShort})`;
  return `${how}. Run \`git -C <clone> fetch origin\` yourself, then rerun with --remote`;
}

function renderRemote(r) {
  if (!r.requested) return [];
  const out = ["", "Remote (official main via git ls-remote; nothing is fetched)"];
  if (!r.state || r.state === "NOT-CHECKED") {
    out.push(`  state     NOT-CHECKED${r.error ? `: ${r.error}` : ""}`);
    return out;
  }
  if (r.state === "UNREACHABLE") {
    out.push(`  state     UNREACHABLE: ${r.error}`);
    out.push("  the local checks above still apply; this run exits 2 until the remote can be read");
    return out;
  }
  out.push(`  state     ${r.state}`);
  out.push(`  remote    ${r.remoteHead.slice(0, 12)}  (${r.url})`);
  out.push(`  clone     ${r.cloneHead.slice(0, 12)}`);
  const count = r.commitsBehind === null ? "not in this clone" : `${r.commitsBehind} commit(s) not in this clone`;
  out.push(`  behind    ${r.behind ? "yes" : "no"} (${count})`);
  if (r.state === "CLONE-BEHIND" || r.state === "DIVERGED") {
    out.push("  refresh   run `git -C <clone> fetch origin` yourself, then rerun with --remote");
  }
  return out;
}

function renderUpdates(u) {
  if (!u) return [];
  const base = u.baseline.commit ? ` since lock ${u.baseline.commit.slice(0, 12)}${u.baseline.date ? ` (${u.baseline.date.slice(0, 10)})` : ""}` : "";
  const out = ["", `Updates${base}: ${u.commits.length} upstream commit(s) touch ${u.trackedPaths} tracked path(s)`];
  if (!u.baseline.known) {
    out.push("  the lock commit is not in this clone, so commits since the lock cannot be listed; refresh the clone (`git -C <clone> fetch origin`) and rerun");
  } else if (u.baseline.isAncestorOfHead === false) {
    out.push("  the lock commit is NOT an ancestor of the clone HEAD; the list below is lock..HEAD, which may not be the history a lock-based update means");
  }
  out.push("  by class:");
  for (const [label, c] of Object.entries(u.byClass)) {
    out.push(`    ${label.padEnd(11)} ${c.paths} path(s), ${c.changedPaths} with commits, ${c.commits} commit(s)`);
  }
  const bySha = new Map(u.commits.map((c) => [c.sha, c]));
  const changed = Object.entries(u.byPath).filter(([, v]) => v.commits.length);
  out.push("  by path:");
  for (const [path, v] of changed) {
    out.push(`    ${path}  [${v.classes.join(", ")}]  ${v.commits.length} commit(s)`);
    for (const sha of v.commits) {
      const c = bySha.get(sha);
      out.push(`      ${c.sha} ${c.date} ${c.subject}`);
    }
  }
  out.push(`    ${u.trackedPaths - changed.length} tracked path(s) with no commits since the lock`);
  out.push("  by imported module:");
  for (const m of u.modules) {
    const notOk = m.symbols.filter((s) => s.status !== "OK");
    const symbols = m.status !== "OK"
      ? `module ${m.status}`
      : notOk.length
        ? `${notOk.length} of ${m.symbols.length} symbol(s) not OK: ${notOk.map((s) => `${s.symbol} ${s.status}`).join(", ")}`
        : `${m.symbols.length} symbol(s) OK`;
    out.push(`    ${m.module.padEnd(30)} ${m.changes} commit(s), ${symbols}`);
  }
  return out;
}

export function renderText(report) {
  const out = [];
  const u = report.upstream;
  out.push("openviking-kiro: upstream check");
  if (u) {
    out.push(`  upstream  HEAD ${u.head.slice(0, 12)} (${u.branch}) ${u.commitDate}  ${u.dirty ? "DIRTY working tree" : "clean"}`);
    out.push(`  plugin    upstream ${u.pluginVersion || "?"}  lock ${u.lockPluginVersion || "?"}  ${u.pluginVersionChanged ? "CHANGED" : "same"}`);
    out.push(`  kiro      upstream mentions kiro in ${u.mentionsKiro.count} tracked file(s)`);
  }
  for (const cls of ["A", "B", "C"]) {
    const rows = report.files.filter((f) => f.class === cls);
    if (!rows.length) continue;
    out.push("");
    out.push(cls === "A" ? "Class A: verbatim copies" : cls === "B" ? "Class B: adapted copies (human review when CHANGED)" : "Class C: pattern-mirrored (human review when CHANGED)");
    for (const f of rows) {
      out.push(`  ${f.status.padEnd(16)} ${f.path}  <- ${f.upstreamPath}`);
      for (const c of f.commits) out.push(`      ${c.sha} ${c.date} ${c.subject}`);
      for (const n of f.notes) out.push(`      note: ${n}`);
    }
  }
  out.push(...renderRemote(report.remote));
  if (report.sync.requested) {
    out.push("");
    out.push(`Sync: ${report.sync.refused ? "REFUSED" : report.sync.copied.length ? `copied ${report.sync.copied.join(", ")}` : "nothing to copy"}`);
  }
  if (report.updateLock.updated) out.push(`Lock: baseline updated to ${report.updateLock.commit.slice(0, 12)} (plugin ${report.updateLock.pluginVersion})`);
  if (report.imports) {
    out.push("");
    out.push(`Imports from the shared runtime: ${report.imports.symbolCount} symbol(s) in ${Object.keys(report.imports.modules).length} module(s) (parsed from source)`);
    for (const lib of [report.imports.upstream, report.imports.installed]) {
      if (!lib.found) { out.push(`  ${lib.label.padEnd(10)} lib not found, skipped`); continue; }
      const bad = brokenIn(lib);
      out.push(`  ${lib.label.padEnd(10)} ${bad.length ? `${bad.length} BREAKING` : `all ${lib.results.length} present`}`);
      for (const b of bad) out.push(`      ${b.status} ${b.module}${b.symbol ? ` ${b.symbol}` : ""}${b.detail ? ` (${b.detail})` : ""}`);
    }
  }
  if (report.libCompare) {
    const c = report.libCompare;
    out.push(`  installed vs upstream lib: ${c.identical}/${c.upstreamFiles} files identical, ${c.differing.length} differ, ${c.onlyUpstream.length} only upstream, ${c.onlyInstalled.length} only installed`);
  }
  out.push(...renderUpdates(report.updates));
  if (report.warnings.length) { out.push(""); out.push("Warnings:"); for (const w of report.warnings) out.push(`  - ${w}`); }
  if (report.errors.length) { out.push(""); out.push("Errors:"); for (const e of report.errors) out.push(`  - ${e}`); }
  out.push("");
  out.push(`Result: ${report.exitCode === 0 ? "OK" : "PROBLEMS FOUND"} (exit ${report.exitCode})`);
  return out.join("\n");
}

async function main() {
  let outcome;
  try {
    outcome = await run(process.argv.slice(2));
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`check-upstream: ${error.message}\n${USAGE}\n`);
      return 2;
    }
    process.stderr.write(`check-upstream: ${error?.stack || error}\n`);
    return 2;
  }
  if (outcome.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const { args, report } = outcome;
  process.stdout.write(args.json ? `${JSON.stringify(report, null, 2)}\n` : `${renderText(report)}\n`);
  return report.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((code) => process.exit(code));
}
