#!/usr/bin/env node

/**
 * Upstream drift check and sync for openviking-kiro.
 *
 * This project copies or mirrors a few files from the official OpenViking
 * repository (volcengine/OpenViking, examples/agent-hook-plugin). It also vendors
 * the shared runtime modules it imports into lib/ (copied from
 * examples/memory-plugin-shared/lib, each with its own class A pin). upstream.lock.json
 * is the provenance record: every file is compared with the upstream revision it
 * is PINNED to, read with `git show`, never with the clone's working tree. The
 * installed shared runtime under ~/.openviking/agent-integrations/memory-plugin-shared
 * is informational only: no file in this project imports it.
 *
 * Pins: a file entry's `upstreamCommit` is its pin. An entry without it uses the
 * lock's top-level `upstream.commit`. Upstream moving forward does not change a
 * pin, so it is never drift by itself; it is reported as "moved since pin".
 *
 * File classes in the lock:
 *   A  verbatim copy of an upstream file (must stay byte-identical to its pin; --sync restores it)
 *   B  adapted copy (Kiro-specific edits; a human re-reviews when the upstream file changes)
 *   C  independent file that mirrors an upstream pattern (same: human review)
 *
 * Class A also gets a HEAD status: its bytes at the clone HEAD, read from
 * `upstreamPathAtHead` (or from `upstreamPath` when that field is absent).
 *   IDENTICAL_HEAD  the HEAD bytes equal the pin bytes
 *   DRIFTED_HEAD    the HEAD bytes differ from the pin bytes (warning)
 *   GONE_HEAD       the HEAD path does not exist (warning)
 *   RETIRED         the entry has status "own": upstream retired it, so no HEAD status is computed
 *
 * An entry with status "own" (and its retiredAt revision) is our own code now. Its pin
 * is still checked, but it gets no HEAD status and no changed-since-review warning.
 *
 * Usage:
 *   node scripts/check-upstream.mjs --upstream <clone> [options]
 *
 *   --upstream <path>   clone of volcengine/OpenViking (default: $OPENVIKING_UPSTREAM)
 *   --installed <path>  agent-integrations dir (default: <home>/.openviking/agent-integrations)
 *   --json              machine-readable report on stdout
 *   --sync              re-copy class A files that drifted from their pin (never from the clone's working tree)
 *   --update-lock       after a human review, move every pin to the clone HEAD. Refuses while a
 *                       class A copy is not byte-identical to the file at the clone HEAD.
 *   --force             accepted for compatibility; has no effect (sync reads the pin, not the working tree)
 *   --remote            also compare the clone HEAD with the official main branch
 *                       (`git ls-remote`; URL from OPENVIKING_UPSTREAM_REMOTE, default
 *                       https://github.com/volcengine/OpenViking.git). Nothing is fetched.
 *   --strict            class A HEAD drift (DRIFTED_HEAD, GONE_HEAD), class B/C changes, and a clone
 *                       behind the remote main, make the exit code 1 (moved-since-pin is never a strict failure)
 *   --project <path>    project root (default: the parent of scripts/; used by the tests)
 *
 * Exit code:
 *   0  clean (warnings and informational notes do not change it)
 *   1  class A drift versus its pin, a BREAKING symbol at the pin (or no shared runtime at the pin),
 *      a lock error, a missing local dependency, or a refused --update-lock
 *   2  usage or I/O error: pinned commit not in the clone, unreachable --remote (the local report
 *      is still printed)
 *   --strict also makes class B/C changes and a clone behind the remote exit 1.
 *
 * Read-only toward the upstream clone: only `git` reads (GIT_OPTIONAL_LOCKS=0,
 * fsmonitor off). It never fetches, pulls or checks out, and it never runs code
 * from the clone's working tree. It writes only inside the project (class A files
 * and upstream.lock.json) and inside a temp dir it creates and removes itself.
 * The installed lib is read and imported, never written.
 * Zero dependencies; Node >= 18.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const SCHEMA_VERSION = 1;
export const LOCK_NAME = "upstream.lock.json";
const UPSTREAM_REPO = "volcengine/OpenViking";
const PLUGIN_JSON = "examples/agent-hook-plugin/plugin.json";
// Shared runtime locations. The first is the layout this project was built against.
// The second is where upstream moved the runtime (commit eef174283, 2026-12-02).
const SHARED_LAYOUTS = ["examples/memory-plugin-shared/lib", "examples/agent-hook-plugin/lib"];
const RUNTIME_PROBE = "agent-hook-runtime.mjs";
const SHARED_HOST_FILE = "config-schema.mjs"; // HARNESS_KEYS; lives next to the runtime
const INSTALL_SH = "examples/memory-plugin-shared/install.sh";
// Upstream files whose host or harness lists matter to us even though we do not import them.
const HOST_LIST_PATHS = [
  "examples/agent-hook-plugin/hosts/index.mjs", // HOSTS
  INSTALL_SH, // AGENT_HOOK_HOSTS
];
const DEFAULT_REMOTE = "https://github.com/volcengine/OpenViking.git";
const REMOTE_REF = "refs/heads/main";
const REMOTE_TIMEOUT_MS = 60000;
const GIT_MAX_BUFFER = 256 * 1024 * 1024;
const SCAN_DIRS = ["hosts", "scripts", "servers"];
const SCAN_SKIP = new Set(["check-upstream.mjs"]);
const DEFAULT_PROJECT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------- hashing

export const sha256Hex = (buf) => createHash("sha256").update(buf).digest("hex");

/** Normalize CRLF to LF byte-for-byte (latin1 round-trip keeps every other byte). */
export function lfNormalize(buf) {
  const text = buf.toString("latin1");
  return text.includes("\r\n") ? Buffer.from(text.replace(/\r\n/g, "\n"), "latin1") : buf;
}

/** The git blob id of `buf` (SHA-1 object format), without running git. Pass raw bytes. */
export function blobSha(buf) {
  return createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
}

const isSha = (s) => typeof s === "string" && /^[0-9a-f]{40}$/.test(s);

// ---------------------------------------------------------------- git (read-only)

function makeGit(dir) {
  const base = ["--no-optional-locks", "-C", dir, "-c", "core.fsmonitor=false", "-c", "core.quotepath=off"];
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
  const run = (args, opts, encoding) => {
    const r = spawnSync("git", [...base, ...args], {
      encoding,
      env,
      windowsHide: true,
      timeout: opts.timeout,
      maxBuffer: GIT_MAX_BUFFER,
    });
    return {
      ok: r.status === 0,
      status: r.status,
      stdout: r.stdout || (encoding ? "" : Buffer.alloc(0)),
      stderr: r.stderr ? String(r.stderr) : "",
      error: r.error,
      signal: r.signal,
    };
  };
  const git = (args, opts = {}) => run(args, opts, "utf8");
  /** Same as git(), but stdout is a Buffer (for blob bytes). */
  git.bytes = (args) => run(args, {}, null);
  return git;
}

/** Raw bytes of `path` at `commit`, or null when the commit is unknown or the path is absent there. */
function blobAt(git, commit, path) {
  if (!commit) return null;
  const r = git.bytes(["cat-file", "blob", `${commit}:${path}`]);
  return r.ok ? r.stdout : null;
}

const knownCommit = (git, commit) => Boolean(commit) && git(["cat-file", "-e", `${commit}^{commit}`]).ok;

/** Every file under `dir` at `commit` as Map(relative path -> raw bytes). Empty when unknown or absent. */
function libFilesAt(git, commit, dir) {
  const files = new Map();
  if (!commit) return files;
  const r = git(["ls-tree", "-r", "--name-only", commit, "--", dir]);
  if (!r.ok) return files;
  for (const line of r.stdout.split("\n")) {
    if (!line.startsWith(`${dir}/`)) continue;
    const rel = line.slice(dir.length + 1);
    if (rel.split("/").some((s) => s === "" || s === "." || s === "..")) continue;
    const bytes = blobAt(git, commit, line);
    if (bytes) files.set(rel, bytes);
  }
  return files;
}

/** The shared runtime directory at `commit`: the first layout that has the probe module, or null. */
function sharedDirAt(git, commit) {
  if (!commit) return null;
  return SHARED_LAYOUTS.find((dir) => blobAt(git, commit, `${dir}/${RUNTIME_PROBE}`) !== null) || null;
}

// ---------------------------------------------------------------- CLI

const USAGE = `usage: node scripts/check-upstream.mjs --upstream <clone of volcengine/OpenViking> [options]
  --upstream <path>   upstream clone (default: env OPENVIKING_UPSTREAM)
  --installed <path>  agent-integrations dir (default: <home>/.openviking/agent-integrations)
  --json              JSON report on stdout
  --sync              re-copy drifted class A files from their pinned commit
  --update-lock       move every pin to the clone HEAD (refused while class A is not identical to it)
  --force             accepted, no effect (sync reads the pin, not the working tree)
  --remote            compare the clone HEAD with the official main (git ls-remote; URL from
                      env OPENVIKING_UPSTREAM_REMOTE, default ${DEFAULT_REMOTE}). Nothing is fetched.
  --strict            class A HEAD drift, class B/C changes, and a clone behind the remote main, exit 1
  --project <path>    project root (default: this repo)
exit: 0 clean | 1 class A drift, BREAKING symbol at the pin, lock error, or refused update | 2 usage/IO error (pin not in clone, --remote unreachable)`;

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
 * Parse (do not hard-code) what the project imports from its vendored runtime
 * (`../lib/<module>`) and which relative imports of its own files do not resolve.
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
      const lib = /^\.\.\/lib\/(.+)$/.exec(spec);
      if (lib) {
        add(lib[1], clause ? parseClause(clause) : []);
        if (!existsSync(resolve(dirname(file), spec))) {
          missingLocal.push({ file: posixRel(project, file), specifier: spec });
        }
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

/** Reads and checks the lock's shape. Pins are checked after an --update-lock has had its chance. */
function readLock(project) {
  const path = join(project, LOCK_NAME);
  if (!existsSync(path)) return { error: `${LOCK_NAME} not found in the project` };
  try {
    const lock = JSON.parse(readFileSync(path, "utf8"));
    if (lock.schemaVersion !== SCHEMA_VERSION) {
      return { error: `${LOCK_NAME}: unsupported schemaVersion ${lock.schemaVersion} (this tool reads ${SCHEMA_VERSION})` };
    }
    if (!Array.isArray(lock.files)) return { error: `${LOCK_NAME}: "files" must be an array` };
    if (lock.upstream?.commit !== undefined && !isSha(lock.upstream.commit)) {
      return { error: `${LOCK_NAME}: upstream.commit must be a full 40-character commit id` };
    }
    for (const f of lock.files) {
      if (typeof f.path !== "string" || typeof f.upstreamPath !== "string" || !["A", "B", "C"].includes(f.class)) {
        return { error: `${LOCK_NAME}: every file needs path, upstreamPath and class A, B or C` };
      }
      if (f.upstreamCommit !== undefined && !isSha(f.upstreamCommit)) {
        return { error: `${LOCK_NAME}: ${f.path}: upstreamCommit must be a full 40-character commit id` };
      }
      if (f.upstreamPathAtHead !== undefined && !isRepoPath(f.upstreamPathAtHead)) {
        return { error: `${LOCK_NAME}: ${f.path}: upstreamPathAtHead must be a repo-relative path` };
      }
      if (f.status !== undefined && f.status !== "own") {
        return { error: `${LOCK_NAME}: ${f.path}: status, when present, must be "own" (upstream retired this file)` };
      }
    }
    return { lock, path };
  } catch (error) {
    return { error: `${LOCK_NAME}: ${error.message}` };
  }
}

/** Problems that stop the pinned comparison: a missing top-level or per-file pin. */
function pinProblems(lock) {
  const problems = [];
  if (!isSha(lock.upstream?.commit)) problems.push(`${LOCK_NAME}: upstream.commit is missing (run --update-lock after review)`);
  for (const f of lock.files) {
    if (!isSha(f.upstreamCommit || lock.upstream?.commit)) problems.push(`${LOCK_NAME}: ${f.path} has no pin`);
  }
  return problems;
}

const pinOf = (entry, topPin) => entry.upstreamCommit || topPin;
/** The path of a class A entry's file at the clone HEAD: the explicit field, else the pinned path. */
const headPathOf = (entry) => entry.upstreamPathAtHead || entry.upstreamPath;
const isRetired = (entry) => entry.status === "own";
const isRepoPath = (p) =>
  typeof p === "string" && p.length > 0 && !p.startsWith("/") && p.split("/").every((s) => s !== "" && s !== "." && s !== "..");

const KEY_ORDER = [
  "path", "class", "status", "retiredAt", "upstreamRepo", "upstreamPath", "upstreamPathAtHead", "upstreamCommit",
  "upstreamCommitDate", "upstreamBlob", "upstreamSha256", "localSha256", "alsoWatch", "note",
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

/** Upstream commits in pin..head that touch any of `paths` (full history, no merges). */
function commitsSince(git, pin, head, paths) {
  const r = git(["log", "--full-history", "--no-merges", "--format=%h%x09%cs%x09%s", `${pin}..${head}`, "--", ...paths]);
  return r.stdout
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [sha, date, ...subject] = l.split("\t");
      return { sha, date, subject: subject.join("\t") };
    });
}

/** The lock's paths for one file entry: the primary upstream path and its alsoWatch paths. */
const watchedOf = (entry) => [{ upstreamPath: entry.upstreamPath, upstreamBlob: entry.upstreamBlob }, ...(entry.alsoWatch || [])];

/**
 * One result per lock entry. Class A is compared with its pinned bytes (LF-normalized
 * on both sides). Class B/C are reviewed against their recorded blob ids: CHANGED when
 * the clone HEAD no longer has those bytes. Each result also lists the upstream
 * commits that moved its paths since the pin (informational).
 */
function checkFiles({ project, git, lock, head, ctx }) {
  const results = [];
  for (const entry of lock.files) {
    const pin = ctx.pinOf(entry);
    const retired = isRetired(entry);
    const localPath = join(project, ...entry.path.split("/"));
    const local = existsSync(localPath) ? lfNormalize(readFileSync(localPath)) : null;
    const pinRaw = ctx.known(pin) ? blobAt(git, pin, entry.upstreamPath) : null;
    const headPath = headPathOf(entry);
    const headRaw = blobAt(git, head, headPath);
    const result = {
      path: entry.path,
      class: entry.class,
      upstreamPath: entry.upstreamPath,
      headPath,
      pin,
      lockCommit: entry.upstreamCommit || null,
      status: "",
      headStatus: null,
      retired,
      commits: [],
      notes: [],
      lockErrors: [],
    };
    if (retired) result.notes.push(`own code, upstream retired at ${entry.retiredAt || "an unrecorded revision"}`);
    if (!local) {
      result.status = "LOCAL-MISSING";
    } else if (!ctx.known(pin)) {
      result.status = "PIN-NOT-IN-CLONE";
    } else if (!pinRaw) {
      result.status = "UPSTREAM-MISSING";
      result.notes.push(`the pinned commit ${pin.slice(0, 12)} has no ${entry.upstreamPath}`);
    } else {
      if (entry.upstreamBlob && blobSha(pinRaw) !== entry.upstreamBlob) {
        result.lockErrors.push(`${entry.path}: the pinned bytes do not match the recorded upstreamBlob`);
      }
      if (entry.class === "A") {
        result.status = sha256Hex(local) === sha256Hex(lfNormalize(pinRaw)) ? "IDENTICAL" : "DRIFTED";
        if (retired) {
          result.headStatus = "RETIRED";
        } else if (!headRaw) {
          result.headStatus = "GONE_HEAD";
        } else {
          result.headStatus = sha256Hex(lfNormalize(headRaw)) === sha256Hex(lfNormalize(pinRaw)) ? "IDENTICAL_HEAD" : "DRIFTED_HEAD";
        }
      } else if (retired) {
        result.status = "RETIRED";
      } else {
        const changed = [];
        for (const w of watchedOf(entry)) {
          const bytes = blobAt(git, head, w.upstreamPath);
          if (!bytes) {
            changed.push(w.upstreamPath);
            result.notes.push(`watched upstream file is gone at the clone HEAD: ${w.upstreamPath}`);
          } else if (!w.upstreamBlob) {
            changed.push(w.upstreamPath);
            result.notes.push(`no reviewed baseline recorded for ${w.upstreamPath}`);
          } else if (blobSha(bytes) !== w.upstreamBlob) {
            changed.push(w.upstreamPath);
          }
        }
        result.status = changed.length ? "CHANGED" : "UNCHANGED";
      }
    }
    if (ctx.known(pin)) {
      result.commits = commitsSince(git, pin, head, watchedOf(entry).map((w) => w.upstreamPath));
      if (!headRaw && !retired) result.notes.push(`the clone HEAD no longer has ${headPath} (moved or removed since the pin)`);
    }
    if (local && entry.localSha256 && sha256Hex(local) !== entry.localSha256) {
      result.notes.push("local file differs from the lock's localSha256; run --update-lock after review");
    }
    results.push(result);
  }
  return results;
}

/** Lock-derived context: the top pin, and whether each pin commit is in the clone. */
function lockContext(git, lock) {
  const topPin = lock.upstream.commit;
  const known = new Map();
  for (const pin of new Set([topPin, ...lock.files.map((f) => pinOf(f, topPin))])) known.set(pin, knownCommit(git, pin));
  return {
    topPin,
    pinOf: (entry) => pinOf(entry, topPin),
    known: (pin) => known.get(pin) === true,
    distinct: [...known.keys()].sort(),
  };
}

function walkLib(dir) {
  const out = new Map();
  for (const file of walk(dir)) out.set(posixRel(dir, file), sha256Hex(lfNormalize(readFileSync(file))));
  return out;
}

/** Installed lib vs the pinned runtime. `upMap` is Map(relative path -> sha256 of LF bytes). */
function compareLibs(upMap, installedLib) {
  if (!upMap || !existsSync(installedLib)) return null;
  const ins = walkLib(installedLib);
  const differing = [];
  const onlyUpstream = [];
  const onlyInstalled = [];
  for (const [rel, hash] of upMap) {
    if (!ins.has(rel)) onlyUpstream.push(rel);
    else if (ins.get(rel) !== hash) differing.push(rel);
  }
  for (const rel of ins.keys()) if (!upMap.has(rel)) onlyInstalled.push(rel);
  return {
    upstreamFiles: upMap.size,
    installedFiles: ins.size,
    identical: upMap.size - differing.length - onlyUpstream.length,
    differing,
    onlyUpstream,
    onlyInstalled,
  };
}

/** Imports each module in a lib directory and checks that every recorded symbol is exported. */
async function verifyLib(libDir, modules) {
  const results = [];
  for (const [mod, symbols] of Object.entries(modules)) {
    const file = join(libDir, ...mod.split("/"));
    if (!existsSync(file)) {
      results.push({ module: mod, symbol: null, status: "MODULE-MISSING" });
      continue;
    }
    let ns;
    try {
      ns = await import(pathToFileURL(file).href);
    } catch (error) {
      results.push({ module: mod, symbol: null, status: "MODULE-ERROR", detail: String(error?.message || error).split("\n")[0] });
      continue;
    }
    if (!symbols.length) results.push({ module: mod, symbol: null, status: "OK", type: "module" });
    for (const symbol of symbols) {
      if (symbol === "*") {
        results.push({ module: mod, symbol, status: "OK", type: "namespace" });
      } else if (!(symbol in ns)) {
        results.push({ module: mod, symbol, status: "MISSING" });
      } else {
        results.push({ module: mod, symbol, status: "OK", type: typeof ns[symbol] === "function" ? "function" : "value" });
      }
    }
  }
  return results;
}

/**
 * Symbol check of the shared runtime at one commit. The files are written from git
 * into `tmpRoot` (never the clone's working tree), imported from there, and removed by
 * the caller.
 */
async function checkLibAt({ git, label, commit, dir, modules, tmpRoot }) {
  const out = { label, commit, dir, found: Boolean(dir), checked: false, results: [] };
  if (!dir || !commit) return out;
  const target = mkdtempSync(join(tmpRoot, `${label}-`));
  for (const [rel, bytes] of libFilesAt(git, commit, dir)) {
    const file = join(target, ...rel.split("/"));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
  }
  out.checked = true;
  out.results = await verifyLib(target, modules);
  return out;
}

/** A runtime directory (the installed shared lib, or this project's lib/): read and imported in place, never written. */
async function checkLibDir(label, libDir, modules) {
  const found = existsSync(libDir);
  return { label, found, results: found ? await verifyLib(libDir, modules) : [] };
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

// ---------------------------------------------------------------- moved since pin (read-only)

const ancestry = (git, a, b) => {
  const r = git(["merge-base", "--is-ancestor", a, b]);
  return r.status === 0 ? true : r.status === 1 ? false : null;
};

/**
 * Upstream commits between each pin and the clone HEAD that touch a tracked path.
 * Tracked paths: every class A/B/C upstream path (and its alsoWatch paths), each
 * shared-runtime module this project imports (in the shared layout at the pin and
 * at HEAD), and the host-list files. Informational only. Read-only `git log`.
 */
export function updatesSinceLock({ git, lock, head, ctx, modules, sharedDirs, pinCheck }) {
  const tracked = new Map(); // upstream path -> { classes: Set, pins: Set }
  const track = (path, group, pin) => {
    if (!tracked.has(path)) tracked.set(path, { classes: new Set(), pins: new Set() });
    tracked.get(path).classes.add(group);
    tracked.get(path).pins.add(pin);
  };
  for (const f of lock.files) {
    const pin = ctx.pinOf(f);
    track(f.upstreamPath, f.class, pin);
    for (const w of f.alsoWatch || []) track(w.upstreamPath, f.class, pin);
  }
  for (const dir of sharedDirs) {
    for (const mod of modules) track(`${dir}/${mod}`, "shared-lib", ctx.topPin);
    track(`${dir}/${SHARED_HOST_FILE}`, "host-list", ctx.topPin);
  }
  for (const p of HOST_LIST_PATHS) track(p, "host-list", ctx.topPin);
  const paths = [...tracked.keys()];

  const commits = new Map(); // full sha -> commit
  const pathCommits = new Map(paths.map((p) => [p, new Set()])); // path -> full shas
  for (const pin of ctx.distinct) {
    if (!ctx.known(pin)) continue;
    const pathsForPin = paths.filter((p) => tracked.get(p).pins.has(pin));
    if (!pathsForPin.length) continue;
    const log = git([
      "--literal-pathspecs", "log", "--full-history", "--no-merges", "--no-renames",
      "--format=COMMIT%x09%H%x09%h%x09%cs%x09%s", "--name-only",
      `${pin}..${head}`, "--", ...pathsForPin,
    ]);
    const wanted = new Set(pathsForPin);
    let current = null;
    for (const line of log.stdout.split("\n")) {
      if (line.startsWith("COMMIT\t")) {
        const [, full, short, date, ...subject] = line.split("\t");
        if (!commits.has(full)) commits.set(full, { full, sha: short, date, subject: subject.join("\t"), paths: new Set() });
        current = commits.get(full);
      } else if (line && current && wanted.has(line)) {
        current.paths.add(line);
        pathCommits.get(line).add(current.full);
      }
    }
  }

  // Newest first, using the topology of HEAD's history.
  let ordered = [...commits.values()];
  if (ordered.length > 1) {
    const order = git(["rev-list", "--topo-order", "--no-merges", head]).stdout.split("\n").filter(Boolean);
    const index = new Map(order.map((sha, i) => [sha, i]));
    ordered = ordered.sort((a, b) => (index.get(a.full) ?? Infinity) - (index.get(b.full) ?? Infinity));
  }
  const commitList = ordered.map((c) => ({
    sha: c.sha,
    date: c.date,
    subject: c.subject,
    paths: [...c.paths].sort(),
    classes: [...new Set([...c.paths].flatMap((p) => [...tracked.get(p).classes]))].sort(),
  }));
  const labelsOf = (p) => [...tracked.get(p).classes].sort();

  const labels = [...new Set([...tracked.values()].flatMap((v) => [...v.classes]))].sort();
  const byClass = {};
  for (const label of labels) {
    const members = paths.filter((p) => tracked.get(p).classes.has(label));
    byClass[label] = {
      paths: members.length,
      changedPaths: members.filter((p) => pathCommits.get(p).size).length,
      commits: commitList.filter((c) => c.paths.some((p) => tracked.get(p).classes.has(label))).length,
    };
  }

  const byPathOut = {};
  for (const p of paths) {
    byPathOut[p] = {
      classes: labelsOf(p),
      pins: [...tracked.get(p).pins].sort(),
      commits: ordered.filter((c) => pathCommits.get(p).has(c.full)).map((c) => c.sha),
      inHead: git(["cat-file", "-e", `${head}:${p}`]).ok,
    };
  }

  const moduleRows = modules.map((mod) => {
    const memberPaths = paths.filter((p) => p.endsWith(`/${mod}`) && tracked.get(p).classes.has("shared-lib"));
    const changed = new Set(memberPaths.flatMap((p) => [...pathCommits.get(p)]));
    let status = "NOT-CHECKED";
    let symbols = [];
    if (pinCheck.checked) {
      const rows = pinCheck.results.filter((r) => r.module === mod);
      const moduleLevel = rows.find((r) => r.symbol === null);
      status = !pinCheck.found ? "NOT-FOUND" : moduleLevel ? moduleLevel.status : "OK";
      symbols = rows.filter((r) => r.symbol).map((r) => ({ symbol: r.symbol, status: r.status }));
    }
    return { module: mod, paths: memberPaths, changes: changed.size, status, symbols };
  });

  return {
    baseline: {
      commit: ctx.topPin,
      date: lock.upstream?.commitDate || null,
      known: ctx.known(ctx.topPin),
      isAncestorOfHead: ctx.known(ctx.topPin) ? ancestry(git, ctx.topPin, head) : null,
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

/** Restores drifted class A copies from their pinned bytes. Never reads or writes the clone. */
function doSync({ project, git, lock, results, report }) {
  const drifted = results.filter((r) => r.class === "A" && (r.status === "DRIFTED" || r.status === "LOCAL-MISSING"));
  report.sync = { requested: true, copied: [], refused: false };
  let changed = false;
  for (const r of drifted) {
    const bytes = blobAt(git, r.pin, r.upstreamPath);
    if (!bytes) {
      report.errors.push(`sync: the pinned commit ${r.pin.slice(0, 12)} has no ${r.upstreamPath}`);
      continue;
    }
    writeInside(project, join(project, ...r.path.split("/")), bytes);
    const entry = lock.files.find((e) => e.path === r.path);
    entry.localSha256 = sha256Hex(lfNormalize(bytes));
    report.sync.copied.push(r.path);
    changed = true;
  }
  if (changed) writeInside(project, join(project, LOCK_NAME), serializeLock(lock));
  return changed;
}

/**
 * Moves every pin to the clone HEAD. The new pin must match the class A copies, so this
 * refuses unless each class A file is byte-identical (LF-normalized) to its HEAD version.
 * Reads the clone only through git.
 */
function doUpdateLock({ project, git, lock, scan, head, report }) {
  const headDate = git(["log", "-1", "--format=%cI", head]).stdout.trim();
  const problems = [];
  for (const entry of lock.files.filter((e) => !isRetired(e))) {
    const localPath = join(project, ...entry.path.split("/"));
    const local = existsSync(localPath) ? lfNormalize(readFileSync(localPath)) : null;
    const up = blobAt(git, head, headPathOf(entry));
    if (!local) problems.push(`${entry.path}: local file is missing`);
    else if (!up) problems.push(`${entry.path}: the clone HEAD has no ${headPathOf(entry)}`);
    else if (entry.class === "A" && sha256Hex(local) !== sha256Hex(lfNormalize(up))) {
      problems.push(`${entry.path}: class A is not identical to the clone HEAD; copy the reviewed bytes from the clone HEAD first, then rerun`);
    }
  }
  if (problems.length) {
    report.errors.push(`update-lock refused: ${problems.join("; ")}`);
    return false;
  }
  const oldPin = lock.upstream?.commit;
  for (const entry of lock.files) {
    if (isRetired(entry)) {
      // Upstream no longer has this file, so its pin stays where it is.
      entry.upstreamCommit = entry.upstreamCommit || oldPin;
      continue;
    }
    const local = lfNormalize(readFileSync(join(project, ...entry.path.split("/"))));
    const up = blobAt(git, head, headPathOf(entry));
    if (entry.upstreamPathAtHead) {
      // The pin moves to HEAD, so the HEAD path becomes the pinned path.
      entry.upstreamPath = entry.upstreamPathAtHead;
      delete entry.upstreamPathAtHead;
    }
    entry.upstreamRepo = UPSTREAM_REPO;
    entry.upstreamCommit = head;
    entry.upstreamCommitDate = headDate;
    entry.upstreamBlob = blobSha(up);
    entry.localSha256 = sha256Hex(local);
    if (entry.class === "A") entry.upstreamSha256 = sha256Hex(lfNormalize(up));
    else delete entry.upstreamSha256;
    if (entry.alsoWatch) {
      entry.alsoWatch = entry.alsoWatch.map((w) => {
        const bytes = blobAt(git, head, w.upstreamPath);
        return { upstreamPath: w.upstreamPath, upstreamBlob: bytes ? blobSha(bytes) : w.upstreamBlob };
      });
    }
  }
  let pluginVersion = lock.upstream?.pluginVersion || "";
  const pj = blobAt(git, head, PLUGIN_JSON);
  if (pj) {
    try { pluginVersion = JSON.parse(pj.toString("utf8")).version || pluginVersion; } catch { /* keep */ }
  }
  lock.upstream = { repo: UPSTREAM_REPO, commit: head, commitDate: headDate, pluginVersion };
  lock.sharedLibImports = scan.modules;
  writeInside(project, join(project, LOCK_NAME), serializeLock(lock));
  report.updateLock = { updated: true, commit: head, pluginVersion };
  return true;
}

/** Removes a temp dir this tool created, only when it is a direct child of the OS temp dir. */
function removeOwnTmp(dir) {
  try {
    if (basename(dir).startsWith("check-upstream-") && realpathSync(dirname(dir)) === realpathSync(tmpdir())) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  } catch {
    // already gone
  }
}

// ---------------------------------------------------------------- run

function lockFailure(args, report, messages) {
  report.errors.push(...messages);
  report.exitCode = 1;
  if (args.remote) {
    report.remote.state = "NOT-CHECKED";
    report.remote.error = "the remote check did not run because the lock could not be used";
  }
  return { args, report };
}

export async function run(argv, env = process.env) {
  const args = parseArgs(argv, env);
  const report = {
    tool: "check-upstream",
    schemaVersion: SCHEMA_VERSION,
    upstream: null,
    pins: [],
    sharedLib: null,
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
    info: [],
    warnings: [],
    errors: [],
    io: [],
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
  if (!blobAt(git, "HEAD", PLUGIN_JSON)) {
    throw new UsageError(`${upstream} does not look like volcengine/OpenViking (no ${PLUGIN_JSON} at HEAD)`);
  }
  if (!existsSync(args.project)) throw new UsageError(`project path does not exist: ${args.project}`);

  const loaded = readLock(args.project);
  if (loaded.error) return lockFailure(args, report, [loaded.error]);
  const lock = loaded.lock;
  const scan = scanProject(args.project);
  const head = git(["rev-parse", "HEAD"]).stdout.trim();

  // Refresh the lock first: --update-lock reads only the clone HEAD and the project.
  if (args.updateLock) doUpdateLock({ project: args.project, git, lock, scan, head, report });
  const problems = pinProblems(lock);
  if (problems.length) return lockFailure(args, report, problems);

  let ctx = lockContext(git, lock);
  let results = checkFiles({ project: args.project, git, lock, head, ctx });
  if (args.sync) {
    report.sync = { requested: true, copied: [], refused: false };
    if (doSync({ project: args.project, git, lock, results, report })) {
      results = checkFiles({ project: args.project, git, lock, head, ctx });
    }
  }

  const dirty = git(["status", "--porcelain", "--untracked-files=no"]).stdout.trim().length > 0;
  const headPluginVersion = (() => {
    try {
      return JSON.parse(blobAt(git, head, PLUGIN_JSON).toString("utf8")).version || "";
    } catch {
      return "";
    }
  })();
  const kiro = git(["grep", "-i", "-l", "-w", "kiro"]);
  const kiroFiles = kiro.ok ? kiro.stdout.split("\n").filter(Boolean) : [];
  report.upstream = {
    head,
    branch: git(["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim(),
    commitDate: git(["log", "-1", "--format=%cI", "HEAD"]).stdout.trim(),
    dirty,
    lockCommit: lock.upstream?.commit || null,
    lockPluginVersion: lock.upstream?.pluginVersion || null,
    pluginVersion: headPluginVersion,
    pluginVersionChanged: Boolean(headPluginVersion && lock.upstream?.pluginVersion && headPluginVersion !== lock.upstream.pluginVersion),
    mentionsKiro: { count: kiroFiles.length, files: kiroFiles.slice(0, 20) },
  };
  report.files = results;
  report.localDependencies = scan.missingLocal;

  // Pins: one line per distinct pin commit.
  const pinUsers = new Map(ctx.distinct.map((p) => [p, []]));
  for (const f of lock.files) pinUsers.get(ctx.pinOf(f)).push(f.path);
  report.pins = ctx.distinct.map((pin) => {
    const known = ctx.known(pin);
    return {
      commit: pin,
      date: known ? git(["log", "-1", "--format=%cs", pin]).stdout.trim() : null,
      known,
      isAncestorOfHead: known ? ancestry(git, pin, head) : null,
      commitsToHead: known ? Number(git(["rev-list", "--count", `${pin}..${head}`]).stdout.trim()) : null,
      files: pinUsers.get(pin).length,
    };
  });
  for (const pin of report.pins.filter((p) => !p.known)) {
    report.io.push(`pinned commit ${pin.commit.slice(0, 12)} is not in this clone (${pinUsers.get(pin.commit).length} file(s)); fetch the clone (git -C <clone> fetch origin) and rerun`);
  }

  // Shared runtime: located at the top pin and at HEAD.
  const pinDir = ctx.known(ctx.topPin) ? sharedDirAt(git, ctx.topPin) : null;
  const headDir = sharedDirAt(git, head);
  report.sharedLib = {
    pin: { commit: ctx.topPin, known: ctx.known(ctx.topPin), dir: pinDir },
    head: { commit: head, dir: headDir, layoutChanged: pinDir !== headDir },
  };

  // Imported symbols: the recorded (lock) list is checked at the pin and at HEAD.
  const lockedImports = lock.sharedLibImports || {};
  const installedLib = join(resolve(args.installed), "memory-plugin-shared", "lib");
  const tmpRoot = mkdtempSync(join(tmpdir(), "check-upstream-"));
  let pinCheck;
  let headCheck;
  let installedCheck;
  let vendoredCheck;
  try {
    pinCheck = await checkLibAt({ git, label: "pin", commit: ctx.known(ctx.topPin) ? ctx.topPin : null, dir: pinDir, modules: lockedImports, tmpRoot });
    headCheck = await checkLibAt({ git, label: "head", commit: head, dir: headDir, modules: lockedImports, tmpRoot });
    installedCheck = await checkLibDir("installed", installedLib, scan.modules);
    vendoredCheck = await checkLibDir("vendored", join(args.project, "lib"), scan.modules);
  } finally {
    removeOwnTmp(tmpRoot);
  }
  const importDelta = [];
  for (const [mod, syms] of Object.entries(scan.modules)) {
    for (const s of syms) if (!(lockedImports[mod] || []).includes(s)) importDelta.push(`${mod}:${s}`);
  }
  // Installed-lib comparison is pinned: the installed tree against the runtime at the top pin.
  const pinnedMap = pinDir && ctx.known(ctx.topPin)
    ? new Map([...libFilesAt(git, ctx.topPin, pinDir)].map(([rel, bytes]) => [rel, sha256Hex(lfNormalize(bytes))]))
    : null;
  report.imports = {
    modules: scan.modules,
    symbolCount: Object.values(scan.modules).reduce((n, s) => n + s.length, 0),
    notInLock: importDelta,
    upstream: pinCheck,
    head: headCheck,
    installed: installedCheck,
    vendored: vendoredCheck,
  };
  report.libCompare = compareLibs(pinnedMap, installedLib);
  report.updates = updatesSinceLock({ git, lock, head, ctx, modules: Object.keys(lockedImports).sort(), sharedDirs: [pinDir, headDir].filter(Boolean).filter((d, i, a) => a.indexOf(d) === i), pinCheck });
  report.remote = args.remote
    ? checkRemote({ git, cloneHead: head, remoteUrl: args.remoteUrl })
    : { ...report.remote, cloneHead: head };

  // Errors (exit 1), warnings, informational notes, and I/O problems (exit 2).
  for (const r of results) {
    if (r.status === "PIN-NOT-IN-CLONE") continue; // reported once under io
    for (const e of r.lockErrors) report.errors.push(`lock: ${e}`);
    if (r.class === "A" && r.status !== "IDENTICAL") report.errors.push(`class A ${r.path}: ${r.status} (against pin ${r.pin.slice(0, 12)})`);
    if (r.class === "A" && (r.headStatus === "DRIFTED_HEAD" || r.headStatus === "GONE_HEAD")) {
      report.warnings.push(headWarning(r, head));
    }
    if (r.class !== "A" && r.status === "CHANGED") report.warnings.push(`class ${r.class} ${r.path}: upstream changed since it was last reviewed`);
    if (r.class !== "A" && (r.status === "UPSTREAM-MISSING" || r.status === "LOCAL-MISSING")) report.errors.push(`class ${r.class} ${r.path}: ${r.status}`);
  }
  for (const d of scan.missingLocal) report.errors.push(`${d.file} imports ${d.specifier}, which does not exist locally (a new upstream sibling? add it to ${LOCK_NAME} as class A and copy it)`);
  if (Object.keys(lockedImports).length) {
    if (!ctx.known(ctx.topPin)) {
      // Reported under io.
    } else if (!pinCheck.found) {
      report.errors.push(`BREAKING upstream lib at pin ${ctx.topPin.slice(0, 12)}: no ${RUNTIME_PROBE} in ${SHARED_LAYOUTS.join(" or ")}`);
    }
  }
  for (const b of brokenIn(pinCheck)) report.errors.push(`BREAKING upstream lib at pin ${ctx.topPin.slice(0, 12)}: ${b.module}${b.symbol ? ` ${b.symbol}` : ""} ${b.status}${b.detail ? ` (${b.detail})` : ""}`);
  for (const b of brokenIn(vendoredCheck)) report.errors.push(`vendored lib (lib/) cannot provide: ${b.module}${b.symbol ? ` ${b.symbol}` : ""} ${b.status}${b.detail ? ` (${b.detail})` : ""}`);
  if (headCheck.found) {
    for (const b of brokenIn(headCheck)) report.info.push(`HEAD ${head.slice(0, 12)} (informational): ${b.module}${b.symbol ? ` ${b.symbol}` : ""} ${b.status}${b.detail ? ` (${b.detail})` : ""}`);
  } else if (Object.keys(lockedImports).length) {
    report.info.push(`HEAD ${head.slice(0, 12)} has no ${RUNTIME_PROBE} in ${SHARED_LAYOUTS.join(" or ")} (informational; the layout is reported above)`);
  }
  if (!installedCheck.found) report.info.push(`installed shared lib not found (${installedLib}); the installed comparison and import check were skipped`);
  for (const b of brokenIn(installedCheck)) report.info.push(`installed lib (informational): ${b.module}${b.symbol ? ` ${b.symbol}` : ""} ${b.status}${b.detail ? ` (${b.detail})` : ""}`);
  if (report.libCompare && (report.libCompare.differing.length || report.libCompare.onlyUpstream.length || report.libCompare.onlyInstalled.length)) {
    report.info.push("installed shared lib differs from the pinned upstream runtime; informational, Kiro runs from its own lib/");
  }
  if (importDelta.length) report.warnings.push(`imports not recorded in the lock: ${importDelta.join(", ")} (run --update-lock after review)`);
  if (report.upstream.pluginVersionChanged) report.warnings.push(`upstream plugin version at HEAD ${headPluginVersion} differs from the lock (${lock.upstream.pluginVersion})`);
  if (dirty) report.warnings.push("the clone's working tree has uncommitted changes; the pinned comparison does not read them");
  if (kiroFiles.length) report.warnings.push(`upstream now mentions "kiro" in ${kiroFiles.length} tracked file(s): check whether official support exists`);
  const remote = report.remote;
  if (remote.state === "UNREACHABLE") report.io.push(`--remote: ${remote.error}`);
  else if (remote.state === "CLONE-BEHIND" || remote.state === "DIVERGED" || remote.state === "CLONE-AHEAD") {
    report.warnings.push(remoteWarning(remote));
  }
  if (args.strict) {
    for (const r of results) {
      if (r.class !== "A" && r.status === "CHANGED") report.errors.push(`strict: class ${r.class} ${r.path} changed upstream`);
      if (r.class === "A" && (r.headStatus === "DRIFTED_HEAD" || r.headStatus === "GONE_HEAD")) {
        report.errors.push(`strict: class A ${r.path} is ${r.headStatus} at the clone HEAD`);
      }
    }
    if (remote.behind) report.errors.push(`strict: the clone is behind the official main (${remote.state})`);
  }
  report.errors.push(...report.io);
  report.exitCode = report.errors.length ? 1 : 0;
  // An unreadable pin or remote makes part of the check impossible, so it gets its own code.
  if (report.io.length) report.exitCode = 2;
  return { args, report };
}

// ---------------------------------------------------------------- output

function headWarning(r, head) {
  if (r.headStatus === "GONE_HEAD") {
    return `class A ${r.path}: ${r.headPath} is not in the clone HEAD ${head.slice(0, 12)} (GONE_HEAD). If upstream moved the file, set upstreamPathAtHead; if it removed the file, mark the entry status "own"`;
  }
  return `class A ${r.path}: the clone HEAD ${head.slice(0, 12)} differs from the pin (DRIFTED_HEAD). The local copy still matches its pin; review the upstream change before moving the pin`;
}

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

function renderPins(pins) {
  if (!pins?.length) return [];
  const out = ["", "Pins (a file's upstreamCommit, else the lock's upstream.commit)"];
  for (const p of pins) {
    const state = p.known
      ? `in clone, ${p.isAncestorOfHead ? "ancestor of HEAD" : "NOT an ancestor of HEAD"}, ${p.commitsToHead} commit(s) to HEAD`
      : "NOT in clone";
    out.push(`  ${p.commit.slice(0, 12)}  ${p.date || "?"}  ${p.files} file(s)  ${state}`);
  }
  return out;
}

function renderSharedLib(s, installedMessage) {
  if (!s) return [];
  const pinLine = s.pin.known
    ? `  at pin ${s.pin.commit.slice(0, 12)}  ${s.pin.dir || "NOT FOUND in any layout"}`
    : `  at pin ${s.pin.commit.slice(0, 12)}  NOT CHECKED (pin not in clone)`;
  const headLine = `  at HEAD ${s.head.commit.slice(0, 12)}  ${s.head.dir || "no shared runtime in any layout"}${s.head.layoutChanged ? "  (layout differs from the pin; informational)" : ""}`;
  return ["", "Shared runtime location", pinLine, headLine];
}

function renderUpdates(u) {
  if (!u) return [];
  const base = u.baseline.commit ? ` since lock ${u.baseline.commit.slice(0, 12)}${u.baseline.date ? ` (${u.baseline.date.slice(0, 10)})` : ""}` : "";
  const out = [
    "",
    `Updates${base} (moved since pin, informational): ${u.commits.length} upstream commit(s) touch ${u.trackedPaths} tracked path(s)`,
  ];
  if (!u.baseline.known) {
    out.push("  the lock pin is not in this clone; see the pins section and the I/O error");
  } else if (u.baseline.isAncestorOfHead === false) {
    out.push("  the lock commit is NOT an ancestor of the clone HEAD; the list below is pin..HEAD, which may not be the history a lock-based update means");
  }
  out.push("  by class:");
  for (const [label, c] of Object.entries(u.byClass)) {
    out.push(`    ${label.padEnd(11)} ${c.paths} path(s), ${c.changedPaths} with commits, ${c.commits} commit(s)`);
  }
  const bySha = new Map(u.commits.map((c) => [c.sha, c]));
  const changed = Object.entries(u.byPath).filter(([, v]) => v.commits.length);
  out.push("  by path:");
  for (const [path, v] of changed) {
    out.push(`    ${path}  [${v.classes.join(", ")}]  ${v.commits.length} commit(s)${v.inHead ? "" : "  (not in clone HEAD)"}`);
    for (const sha of v.commits) {
      const c = bySha.get(sha);
      out.push(`      ${c.sha} ${c.date} ${c.subject}`);
    }
  }
  const quiet = Object.entries(u.byPath).filter(([, v]) => !v.commits.length);
  out.push(`    ${quiet.length} tracked path(s) with no commits since the pin`);
  for (const [path] of quiet.filter(([, v]) => !v.inHead)) out.push(`    ${path}  not in clone HEAD`);
  out.push("  by imported module (at the pin):");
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
    out.push(`  plugin    upstream HEAD ${u.pluginVersion || "?"}  lock ${u.lockPluginVersion || "?"}  ${u.pluginVersionChanged ? "CHANGED" : "same"}`);
    out.push(`  kiro      upstream mentions kiro in ${u.mentionsKiro.count} tracked file(s)`);
  }
  out.push(...renderPins(report.pins));
  for (const cls of ["A", "B", "C"]) {
    const rows = report.files.filter((f) => f.class === cls);
    if (!rows.length) continue;
    out.push("");
    out.push(cls === "A" ? "Class A: verbatim copies (pin status; HEAD status is a warning when not IDENTICAL_HEAD)" : cls === "B" ? "Class B: adapted copies (human review when CHANGED)" : "Class C: pattern-mirrored (human review when CHANGED)");
    for (const f of rows) {
      const headCol = cls === "A" ? ` HEAD ${(f.headStatus || "-").padEnd(14)}` : "";
      out.push(`  ${f.status.padEnd(16)}${headCol} ${f.path}  <- ${f.upstreamPath}  @${f.pin.slice(0, 12)}`);
      if (cls === "A" && f.headPath !== f.upstreamPath) out.push(`      HEAD path: ${f.headPath}`);
      if (f.commits.length) out.push(`      moved since pin: ${f.commits.length} commit(s), latest ${f.commits[0].sha} ${f.commits[0].date}`);
      for (const n of f.notes) out.push(`      note: ${n}`);
    }
  }
  out.push(...renderRemote(report.remote));
  if (report.sync.requested) {
    out.push("");
    out.push(`Sync: ${report.sync.refused ? "REFUSED" : report.sync.copied.length ? `restored from pin: ${report.sync.copied.join(", ")}` : "nothing to copy"}`);
  }
  if (report.updateLock.updated) out.push(`Lock: pins moved to ${report.updateLock.commit.slice(0, 12)} (plugin ${report.updateLock.pluginVersion})`);
  if (report.imports) {
    out.push("");
    out.push(`Imports from lib/ (vendored runtime): ${report.imports.symbolCount} symbol(s) in ${Object.keys(report.imports.modules).length} module(s) (parsed from source)`);
    const rows = [
      ["vendored", report.imports.vendored, "BREAKING"],
      ["at pin", report.imports.upstream, "BREAKING"],
      ["at HEAD", report.imports.head, "informational"],
      ["installed", report.imports.installed, "informational"],
    ];
    for (const [name, lib, kind] of rows) {
      if (!lib || !lib.found) { out.push(`  ${name.padEnd(10)} lib not found, skipped`); continue; }
      if (lib.checked === false) { out.push(`  ${name.padEnd(10)} not checked`); continue; }
      const bad = brokenIn(lib);
      out.push(`  ${name.padEnd(10)} ${bad.length ? `${bad.length} not OK (${kind})` : `all ${lib.results.length} present`}`);
      for (const b of bad) out.push(`      ${b.status} ${b.module}${b.symbol ? ` ${b.symbol}` : ""}${b.detail ? ` (${b.detail})` : ""}`);
    }
  }
  if (report.libCompare) {
    const c = report.libCompare;
    out.push(`  installed vs pinned lib: ${c.identical}/${c.upstreamFiles} files identical, ${c.differing.length} differ, ${c.onlyUpstream.length} only pinned, ${c.onlyInstalled.length} only installed`);
  }
  out.push(...renderSharedLib(report.sharedLib));
  out.push(...renderUpdates(report.updates));
  if (report.info.length) { out.push(""); out.push("Info:"); for (const i of report.info) out.push(`  - ${i}`); }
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
