// Reuse of a PASSED type check (library for typecheck-on-stop.ts and typecheck-on-edit.ts).
//
// A full `tsgo --noEmit` costs 1 to 2 GB and several seconds. The Stop hook ran it at the end
// of every turn of every chat, mostly against a checkout nobody had touched. This module lets
// a pass be reused while nothing that decides the result has changed:
//
//   1. `fingerprintRoot` — one hash over everything the checker reads (see the function).
//   2. A proof file per root, OUTSIDE the repository (`<state dir>/typecheck-proofs/`), holding
//      the fingerprint of the last tree that passed. Shared by every chat on the machine.
//   3. A lock file per root, so that of many turns ending together one checks and the rest
//      wait for its proof.
//
// Safety rules, each of which degrades to "run the check, as before":
//   - Only a PASS is stored. A failure, a timeout, a missing/damaged proof all lead to a check.
//   - The fingerprint is taken BEFORE the check and again AFTER it; a proof is written only
//     when both agree, so a file edited mid-check leaves no proof for an unchecked state.
//     (One gap: an UNCHANGED tracked file altered and restored, both within the check.)
//   - No fingerprint (git missing, slow, not a repository, unreadable file) means no proof is
//     read or written. The lock is still used, so such checks run one at a time.
//   - The lock only saves work. Nothing passes because of a lock; a waiter passes only on a
//     proof whose fingerprint equals its own, and otherwise checks for itself.

import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  machineTypecheckPlaces,
  takeMachineSlotSync,
  type MachinePlaces,
  type WithoutPlace,
} from "../../src/utils/machine-slots";
import { execSync, TSGO_EXECUTABLE } from "./types";
import type { ExecOptions, ExecResult } from "./types";
import { getFireLogStateDir } from "./fire-log";

/** Bump when the fingerprint's meaning changes; old proofs then stop matching. */
export const FINGERPRINT_VERSION = 1;

/** Each of the two git commands gets this long; slower means "no fingerprint". */
const GIT_TIMEOUT_MS = 3_000;
/** Two git calls per fingerprint. Reserve the full checker time after waiting. */
export const FINGERPRINT_BUDGET_MS = 2 * GIT_TIMEOUT_MS;
export const STOP_CHECK_TIMEOUT_MS = 15_000;
/** Changed files up to this size are hashed; larger ones are identified by their stat. */
const MAX_HASH_BYTES = 4 * 1024 * 1024;
/** More changed files than this and no fingerprint is made (the check runs as before). */
const MAX_CHANGED_FILES = 5_000;
/** Directory entries visited inside ignored directories before giving up on a fingerprint. */
const MAX_WALK_ENTRIES = 20_000;
/** How often a waiter looks for the holder's proof. */
const POLL_MS = 200;
/** Immediate re-tries of the lock after finding it gone or stale. */
const MAX_LOCK_RETRIES = 5;
/** Added to a holder's check limit: two fingerprints (two git commands each) and slack. */
const LOCK_MARGIN_MS = 2 * FINGERPRINT_BUDGET_MS + 3_000;
/** What a holder without a check limit (typecheck-on-edit) may hold the lock for. */
const UNLIMITED_CHECK_HOLD_MS = 30_000;
/** The run log is moved aside once it reaches this size. */
const MAX_LOG_BYTES = 5 * 1024 * 1024;

/** Files the checker parses as source: TypeScript and (allowJs) JavaScript, any module flavor. */
const SCRIPT_FILE = /\.[cm]?[jt]sx?$/i;
/**
 * Changed or new files that count: sources, JSON (tsconfig, package.json, resolveJsonModule)
 * and lockfiles. Nothing else is read by the checker.
 */
const COUNTED_FILE =
  /(?:\.[cm]?[jt]sx?|\.json|(?:^|\/)(?:bun\.lockb?|yarn\.lock|pnpm-lock\.yaml))$/i;

type Exec = (cmd: string[], options?: ExecOptions) => ExecResult;

export type Fingerprint =
  | { ok: true; value: string; during: string }
  | { ok: false; reason: string };

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function errorCode(err: unknown): string | undefined {
  return err && typeof err === "object" && "code" in err ? String(err.code) : undefined;
}

/** Size, both change times and inode, without following a link. Throws when unreadable. */
function statLine(path: string): string {
  const st = lstatSync(path, { bigint: true });
  return `${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.ino}`;
}

/**
 * What identifies one changed file: a hash of its content, so an edit that keeps the size and
 * the modification time is still seen. `missing` for a deleted file. Any other read error
 * throws, which leaves the root without a fingerprint.
 */
function contentLine(path: string): string {
  try {
    const st = statSync(path, { bigint: true });
    if (st.isDirectory()) return "dir";
    if (st.size > BigInt(MAX_HASH_BYTES)) return `stat:${statLine(path)}`;
    return `sha256:${sha256(readFileSync(path))}`;
  } catch (err) {
    if (errorCode(err) === "ENOENT") return "missing";
    throw err;
  }
}

/** The text after the first `skip` space-separated fields of a porcelain v2 record. */
function pathField(record: string, skip: number): string {
  let at = 0;
  for (let i = 0; i < skip; i++) {
    at = record.indexOf(" ", at) + 1;
    if (at === 0) throw new Error(`unparseable status record: ${record.slice(0, 40)}`);
  }
  return record.slice(at);
}

/**
 * Split `git status --porcelain=v2 -z` into the paths whose working-tree content may differ
 * from HEAD (changed, staged, renamed, unmerged, untracked) and the ignored entries.
 */
export function parseStatus(z: string): { changed: string[]; ignored: string[] } {
  const changed: string[] = [];
  const ignored: string[] = [];
  const records = z.split("\0");
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (!record) continue;
    const kind = record[0];
    if (kind === "1") changed.push(pathField(record, 8));
    else if (kind === "2") {
      changed.push(pathField(record, 9));
      // A rename/copy record is followed by its original path as a separate NUL field.
      const original = records[++i];
      if (original) changed.push(original);
    } else if (kind === "u") changed.push(pathField(record, 10));
    else if (kind === "?") changed.push(record.slice(2));
    else if (kind === "!") ignored.push(record.slice(2));
    else if (kind !== "#") throw new Error(`unknown status record: ${record.slice(0, 40)}`);
  }
  return { changed, ignored };
}

/**
 * One line per installed package: name, inode, modification time and size of its directory
 * (or link), one level into `@scope` directories. An installer adds, removes or replaces
 * package directories, and each of those changes a line here; a half-finished install
 * therefore differs from both the state before it and the state after it.
 */
function packageLines(dir: string, label: string): string[] {
  const lines = [`modules ${label} ${realpathSync(dir)}`];
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    const st = lstatSync(path, { bigint: true });
    lines.push(`m ${label}/${name} ${st.ino}:${st.mtimeNs}:${st.size}`);
    if (name.startsWith("@") && st.isDirectory()) {
      for (const child of readdirSync(path).sort()) {
        const cst = lstatSync(join(path, child), { bigint: true });
        lines.push(`m ${label}/${name}/${child} ${cst.ino}:${cst.mtimeNs}:${cst.size}`);
      }
    }
  }
  return lines;
}

/** Stat lines for every source file under an ignored directory, within a shared budget. */
function walkLines(dir: string, label: string, budget: { left: number }): string[] {
  const lines: string[] = [];
  const stack: Array<[string, string]> = [[dir, label.replace(/\/$/, "")]];
  for (let next = stack.pop(); next; next = stack.pop()) {
    const [abs, rel] = next;
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      if (--budget.left < 0) throw new Error("ignored directories hold too many entries");
      const childAbs = join(abs, entry.name);
      const childRel = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== ".git")
          stack.push([childAbs, childRel]);
      } else if (SCRIPT_FILE.test(entry.name)) {
        lines.push(`i ${childRel} ${statLine(childAbs)}`);
      }
    }
  }
  return lines.sort();
}

/** Absolute path segments of the tsconfig `include` and (wildcard-free) `exclude` entries. */
interface Reach {
  include: string[][];
  exclude: string[][];
}

/**
 * Where the root's `tsconfig.json` can take root files from. Null when that cannot be told
 * (no readable tsconfig, `extends`, a `${...}` variable): every directory then counts.
 *
 * Only files under `include` enter the program unasked. A file elsewhere enters it only when
 * a program file imports it, and tracked code that passes in CI cannot import a file from an
 * ignored directory, because a fresh clone does not have it.
 */
function readReach(root: string): Reach | null {
  try {
    // A tsconfig is JSON with comments. Bun parses that, but its type package does not say
    // so yet; a Bun without the parser means "every directory counts".
    const jsonc: unknown = Reflect.get(Bun, "JSONC");
    if (!jsonc || typeof jsonc !== "object" || !("parse" in jsonc)) return null;
    if (typeof jsonc.parse !== "function") return null;
    const parsed: unknown = jsonc.parse(readFileSync(join(root, "tsconfig.json"), "utf-8"));
    if (!parsed || typeof parsed !== "object" || "extends" in parsed) return null;
    const list = (key: "include" | "exclude"): string[] | null | undefined => {
      if (!(key in parsed)) return undefined;
      const value: unknown = (parsed as Record<string, unknown>)[key];
      const ok =
        Array.isArray(value) && value.every((v) => typeof v === "string" && !v.includes("${"));
      return ok ? (value as string[]) : null;
    };
    const include = list("include");
    const exclude = list("exclude");
    if (include === null || exclude === null) return null;
    const segments = (pattern: string) => resolve(root, pattern).split("/");
    return {
      // Without `include`, TypeScript takes everything, or nothing but `files` when given.
      include: (include ?? ("files" in parsed ? [] : ["**"])).map(segments),
      exclude: (exclude ?? []).filter((p) => !/[*?]/.test(p)).map(segments),
    };
  } catch {
    // intentional-swallow: an unreadable tsconfig means "every directory counts"
    return null;
  }
}

/** Can a file below `dir` be matched by an `include` entry and by no plain `exclude` entry? */
function reachable(reach: Reach | null, dir: string): boolean {
  if (!reach) return true;
  const d = dir.replace(/\/$/, "").split("/");
  if (reach.exclude.some((p) => p.length <= d.length && p.every((s, i) => s === d[i]))) {
    return false;
  }
  return reach.include.some((p) => {
    for (const [i, segment] of p.entries()) {
      if (i >= d.length || segment === "**") return true; // the entry lies below `dir`
      if (/[*?]/.test(segment)) continue;
      if (segment !== d[i]) return false;
    }
    // The entry names `dir` or a directory above it. TypeScript reads a last segment without
    // an extension or wildcard as a directory, which includes everything below it.
    const last = p[p.length - 1] ?? "";
    return /[*?]/.test(last) || !/\.[^./]+$/.test(last);
  });
}

/** Mirror tsgoCheckArgs without pulling application dependencies into the hook. */
function checkArgs(checker: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const args = ["--noEmit"];
  if (checker.endsWith(TSGO_EXECUTABLE) && env.CI !== "true" && env.CI !== "1") {
    args.push("--checkers", "2");
  }
  return args;
}

/** Identify the actual invocation, including the options used to obtain this pass. */
function checkerLine(checker: string, args: readonly string[]): string {
  const real = realpathSync(checker);
  let version = "";
  try {
    const pkg: unknown = JSON.parse(
      readFileSync(join(dirname(real), "..", "package.json"), "utf-8")
    );
    if (pkg && typeof pkg === "object" && "version" in pkg) version = String(pkg.version);
  } catch {
    // intentional-swallow: a checker with no package.json beside it is identified by its stat
  }
  return `checker ${real} ${statLine(real)} ${version} ${args.join(" ")}`;
}

/**
 * A hash of everything that decides the result of `<checker> --noEmit` in `root`:
 *
 *   - the checker (real path, stat, package version) and its arguments;
 *   - the commit (`HEAD`), which fixes the content of every unchanged tracked file — sources,
 *     tsconfig files, package.json files and the lockfile included;
 *   - every path git reports as differing from that commit or as new (staged, unstaged,
 *     deleted, renamed, unmerged, untracked), with a hash of its content when it is a source,
 *     JSON or lockfile. Other kinds (logs, markdown, images) are not read by the checker;
 *   - ignored files and directories, which git does not report as changes but the checker may
 *     read: each `node_modules` by its package list (`packageLines`), every ignored source
 *     file by content, and source files inside other ignored directories by stat — but only
 *     directories the root's tsconfig can take files from (`readReach`). Build output and
 *     nested checkouts outside `include` are neither walked nor counted.
 *
 * `during` is a second hash, over the stat of every listed file. It is compared between the
 * fingerprint before a check and the one after it, and never stored: it catches a listed
 * file that was changed and changed back while the checker ran.
 *
 * Two short git commands, both read-only and run with `--no-optional-locks` so they neither
 * wait for nor take the index lock. Any failure returns `ok: false` and the caller checks.
 *
 * Not covered, and why it cannot matter here: a file edited in place INSIDE a package
 * directory (only an installer writes there, and it replaces directories); ignored JSON
 * (a program that passes in CI cannot import a file a fresh clone lacks); files marked
 * `assume-unchanged`/`skip-worktree` (git itself is told not to look).
 */
export function fingerprintRoot(
  root: string,
  checker: string,
  exec: Exec = execSync,
  maxWalkEntries: number = MAX_WALK_ENTRIES,
  args: readonly string[] = checkArgs(checker)
): Fingerprint {
  try {
    const rev = exec(["git", "--no-optional-locks", "rev-parse", "--show-toplevel", "HEAD"], {
      cwd: root,
      timeout: GIT_TIMEOUT_MS,
    });
    if (rev.timedOut) return { ok: false, reason: "git rev-parse timed out" };
    if (rev.exitCode !== 0) return { ok: false, reason: "not a git checkout with a commit" };
    const [top, head] = rev.stdout.split("\n");
    if (!top || !head) return { ok: false, reason: "git rev-parse gave no commit" };

    // Parallel index preload spent more CPU than it saved in elapsed time on a warm
    // checkout. Disable it for this scan only, keeping the full set of paths.
    const status = exec(
      [
        "git",
        "-c",
        "core.preloadIndex=false",
        "--no-optional-locks",
        "status",
        "--porcelain=v2",
        "-z",
        "--untracked-files=all",
        "--ignored=matching",
      ],
      { cwd: root, timeout: GIT_TIMEOUT_MS }
    );
    if (status.timedOut) return { ok: false, reason: "git status timed out" };
    if (status.exitCode !== 0) return { ok: false, reason: "git status failed" };
    const { changed, ignored } = parseStatus(status.stdout);

    const counted = [...new Set(changed)].filter((p) => p.endsWith("/") || COUNTED_FILE.test(p));
    if (counted.length > MAX_CHANGED_FILES) return { ok: false, reason: "too many changed files" };

    const realRoot = realpathSync(root);
    const reach = readReach(realRoot);
    const lines = [
      `v${FINGERPRINT_VERSION}`,
      checkerLine(checker, args),
      `root ${realRoot}`,
      `head ${head}`,
    ];
    // Stat of every listed file: compared before and after a check, never stored.
    const during: string[] = [];
    const budget = { left: maxWalkEntries };
    for (const path of counted.sort()) {
      const abs = join(top, path);
      // An untracked directory is listed whole only when it is a repository of its own.
      if (path.endsWith("/")) {
        if (reachable(reach, abs)) lines.push(...walkLines(abs, path, budget));
        continue;
      }
      lines.push(`f ${path} ${contentLine(abs)}`);
      try {
        during.push(`${path} ${statLine(abs)}`);
      } catch (err) {
        if (errorCode(err) !== "ENOENT") throw err;
        during.push(`${path} missing`);
      }
    }
    for (const path of ignored.sort()) {
      const abs = join(top, path);
      let isDir: boolean;
      try {
        isDir = statSync(abs).isDirectory();
      } catch (err) {
        if (errorCode(err) === "ENOENT") continue; // a dangling link or a file gone since
        throw err;
      }
      if (isDir && basename(path) === "node_modules") lines.push(...packageLines(abs, path));
      else if (isDir) {
        if (reachable(reach, abs)) lines.push(...walkLines(abs, path, budget));
      } else if (SCRIPT_FILE.test(path)) lines.push(`f ${path} ${contentLine(abs)}`);
    }
    return { ok: true, value: sha256(lines.join("\n")), during: sha256(during.join("\n")) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: message };
  }
}

// ---------------------------------------------------------------------------
// Proof and lock files
// ---------------------------------------------------------------------------

/** Where the proof and the lock of one root live. Outside the repository, keyed by its real path. */
export function proofPaths(
  root: string,
  env: NodeJS.ProcessEnv = process.env
): { proof: string; lock: string } {
  let real = root;
  try {
    real = realpathSync(root);
  } catch {
    // intentional-swallow: a root that cannot be resolved keeps its given name as the key
  }
  const base = join(getFireLogStateDir(env), "typecheck-proofs", sha256(real).slice(0, 32));
  return { proof: `${base}.json`, lock: `${base}.lock` };
}

/** The fingerprint a proof file vouches for, or null when it is absent, damaged or foreign. */
export function readProof(file: string): string | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf-8"));
    if (
      parsed &&
      typeof parsed === "object" &&
      "v" in parsed &&
      parsed.v === FINGERPRINT_VERSION &&
      "fingerprint" in parsed &&
      typeof parsed.fingerprint === "string" &&
      /^[0-9a-f]{64}$/.test(parsed.fingerprint)
    ) {
      return parsed.fingerprint;
    }
  } catch {
    // intentional-swallow: no readable proof means the check runs
  }
  return null;
}

/** Write a proof through a temporary file and a rename, so a reader never sees half of one. */
function writeProof(file: string, root: string, fingerprint: string, nowMs: number): boolean {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      tmp,
      JSON.stringify({
        v: FINGERPRINT_VERSION,
        root,
        fingerprint,
        checkedAt: new Date(nowMs).toISOString(),
      })
    );
    renameSync(tmp, file);
    return true;
  } catch {
    // intentional-swallow: an unwritable state folder only means the next stop checks again
    try {
      unlinkSync(tmp);
    } catch {
      // intentional-swallow: nothing was written
    }
    return false;
  }
}

interface LockInfo {
  pid: number;
  token: string;
  /** When the holder itself expects to be done at the latest (ms since epoch). */
  expiresAt: number;
}

/**
 * Take the lock by hard-linking a fully written file into place: creation fails when the
 * lock exists, and a reader never sees a lock without its content.
 */
function acquireLock(lock: string, info: LockInfo): "held" | "busy" | "error" {
  const tmp = `${lock}.${info.token}.tmp`;
  try {
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(tmp, JSON.stringify(info));
  } catch {
    // intentional-swallow: without a writable state folder the caller checks unlocked
    return "error";
  }
  try {
    linkSync(tmp, lock);
    return "held";
  } catch (err) {
    return errorCode(err) === "EEXIST" ? "busy" : "error";
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      // intentional-swallow: a leftover temporary file is never read
    }
  }
}

function readLock(lock: string): LockInfo | "gone" | "damaged" {
  let raw: string;
  try {
    raw = readFileSync(lock, "utf-8");
  } catch (err) {
    return errorCode(err) === "ENOENT" ? "gone" : "damaged";
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === "object" &&
      "pid" in parsed &&
      typeof parsed.pid === "number" &&
      "token" in parsed &&
      typeof parsed.token === "string" &&
      "expiresAt" in parsed &&
      typeof parsed.expiresAt === "number"
    ) {
      return { pid: parsed.pid, token: parsed.token, expiresAt: parsed.expiresAt };
    }
  } catch {
    // intentional-swallow: falls through to "damaged"
  }
  return "damaged";
}

/** Remove the lock only while it is still the one that was examined. */
function removeLockIf(lock: string, token: string | "damaged"): void {
  const current = readLock(lock);
  const same =
    current === "damaged" ? token === "damaged" : current !== "gone" && current.token === token;
  if (!same) return;
  try {
    unlinkSync(lock);
  } catch {
    // intentional-swallow: a lock that cannot be removed is retried or waited out by the caller
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errorCode(err) === "EPERM";
  }
}

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

/** Test seams. Production passes none. */
export interface ProofDeps {
  places?: MachinePlaces;
  exec?: Exec;
  now?: () => number;
  sleep?: (ms: number) => void;
  isAlive?: (pid: number) => boolean;
  env?: NodeJS.ProcessEnv;
}

export interface ProofCheckParams {
  root: string;
  /** Absolute path of the checker binary. */
  checker: string;
  /** The checker is killed after this long. Absent: no limit. */
  timeoutMs?: number;
  /** Absolute deadline (ms since epoch) shared by proof and machine waits. */
  waitDeadlineMs: number;
  deps?: ProofDeps;
}

export interface ProofCheckResult {
  kind: "pass" | "fail" | "timeout";
  /** `check`: the checker ran here. `proof`: an earlier pass was reused, at once or after waiting. */
  via: "check" | "proof" | "proof-after-wait";
  /** Checker output of a failure; empty otherwise. */
  output: string;
  /** A pass of this run was stored for others. */
  proofWritten: boolean;
  /** Why no proof was used or stored, when one could have been. */
  note?: string;
  waitedMs: number;
  /** Absent on proof hits and CI, which request no machine place. */
  waitedForPlaceMs?: number;
  ranWithoutPlace?: WithoutPlace;
}

function proofHit(via: "proof" | "proof-after-wait", waitedMs: number): ProofCheckResult {
  return { kind: "pass", via, output: "", proofWritten: false, waitedMs };
}

/**
 * The 30s edit hook budget covers every root. There is no per-check limit to
 * subtract from it. Try a free place once and leave all remaining time for
 * diagnostics, including any subsequent roots.
 */
export function checkEditedRoot(root: string, checker: string, deps?: ProofDeps): ProofCheckResult {
  return checkRootWithProof({ root, checker, waitDeadlineMs: 0, deps });
}

/**
 * Type-check `root`, or reuse the stored pass for exactly this tree.
 *
 * With several callers at once and no proof: one takes the lock and checks; the others poll
 * for its proof until `waitDeadlineMs`. A waiter passes only on a proof that matches its own
 * fingerprint. When the holder fails, dies (its pid is gone, or the time it wrote into its
 * own lock has passed) or the deadline passes, a waiter takes the lock or simply checks for
 * itself. A caller without a fingerprint waits for the lock in the same way and then checks:
 * it can use nobody's proof, but it does not add a second checker beside a running one.
 */
export function checkRootWithProof(params: ProofCheckParams): ProofCheckResult {
  const deps = params.deps ?? {};
  const exec = deps.exec ?? execSync;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleepSync(ms));
  const isAlive = deps.isAlive ?? processIsAlive;
  const { proof, lock } = proofPaths(params.root, deps.env);
  const token = randomUUID();
  // After machine admission allow for the check, the fingerprints and a margin.
  const holdMs = (params.timeoutMs ?? UNLIMITED_CHECK_HOLD_MS) + LOCK_MARGIN_MS;

  // Resolve once so the proof always describes the command that ran, even after a wait.
  const args = checkArgs(params.checker, deps.env);
  const fingerprint = () =>
    fingerprintRoot(params.root, params.checker, exec, MAX_WALK_ENTRIES, args);
  let before = fingerprint();
  let note = before.ok ? undefined : `no fingerprint: ${before.reason}`;
  if (before.ok && readProof(proof) === before.value) {
    return proofHit("proof", 0);
  }

  // Without a fingerprint nobody's proof can be used, but the lock is still taken: checks of
  // one root then run one after the other instead of all at once.
  const waitStartedAt = now();
  let held = false;
  let waited = false;
  let needsRefresh = false;
  let retries = 0;
  for (;;) {
    const got = acquireLock(lock, {
      pid: process.pid,
      token,
      expiresAt: Math.max(now(), params.waitDeadlineMs) + holdMs,
    });
    if (got === "held") {
      held = true;
      break;
    }
    if (got === "error") {
      note ??= "lock not available; checked without it";
      break;
    }
    const other = readLock(lock);
    // Gone, unreadable, its process dead, or past the time the holder itself set.
    const free =
      other === "gone" || other === "damaged" || !isAlive(other.pid) || now() > other.expiresAt;
    if (free) {
      if (++retries > MAX_LOCK_RETRIES) {
        note ??= "lock contended; checked without it";
        break;
      }
      if (other !== "gone") removeLockIf(lock, other === "damaged" ? "damaged" : other.token);
      continue;
    }
    const remaining = params.waitDeadlineMs - now();
    if (remaining <= 0) {
      note ??= "another check held the lock past the wait limit; checked without it";
      break;
    }
    sleep(Math.min(POLL_MS, remaining));
    waited = true;
    needsRefresh = true;
    if (before.ok && readProof(proof) === before.value) {
      // A late proof may describe the old tree. If it does, return to the lock
      // with the refreshed inputs and the original deadline. A different
      // waiter may already be checking this new tree.
      const waitedMs = now() - waitStartedAt;
      before = fingerprint();
      needsRefresh = false;
      if (!before.ok) note = `no fingerprint: ${before.reason}`;
      else if (readProof(proof) === before.value) return proofHit("proof-after-wait", waitedMs);
    }
  }

  const waitedMs = waited ? now() - waitStartedAt : 0;
  try {
    if (needsRefresh) {
      // The tree may have moved while waiting: the proof must describe what is checked now.
      before = fingerprint();
      if (!before.ok) note = `no fingerprint: ${before.reason}`;
    }
    // The previous holder may have stored its proof between our look and our taking the lock.
    if (before.ok && (held || waited) && readProof(proof) === before.value) {
      return proofHit(waited ? "proof-after-wait" : "proof", waitedMs);
    }

    // Never spend a machine place on a proof hit, another holder's lock or publication.
    // As in validation and commit, exhausted admission still runs the full check.
    const places = deps.places ?? machineTypecheckPlaces(deps.env);
    const hold = places
      ? takeMachineSlotSync({ ...places, waitUntil: params.waitDeadlineMs, clock: { now, sleep } })
      : undefined;
    let result: ExecResult;
    try {
      result = exec([params.checker, ...args], {
        cwd: params.root,
        timeout: params.timeoutMs,
      });
    } finally {
      hold?.release();
    }
    const base = {
      via: "check" as const,
      proofWritten: false,
      waitedMs,
      note,
      ...(hold && { waitedForPlaceMs: hold.waitedMs, ranWithoutPlace: hold.without }),
    };
    if (result.timedOut) return { ...base, kind: "timeout", output: "" };
    if (result.exitCode !== 0) {
      return { ...base, kind: "fail", output: result.stdout || result.stderr };
    }
    if (!before.ok) return { ...base, kind: "pass", output: "" };

    const after = fingerprint();
    if (!after.ok || after.value !== before.value || after.during !== before.during) {
      return {
        ...base,
        kind: "pass",
        output: "",
        note: "tree changed during the check; no proof kept",
      };
    }
    const proofWritten = writeProof(proof, params.root, before.value, now());
    return {
      ...base,
      kind: "pass",
      output: "",
      proofWritten,
      note: proofWritten ? note : "proof could not be written",
    };
  } finally {
    if (held) removeLockIf(lock, token);
  }
}

// ---------------------------------------------------------------------------
// Run log
// ---------------------------------------------------------------------------

/** The log that says, per root and per hook run, whether the checker ran or a proof was used. */
export function typecheckRunLogPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getFireLogStateDir(env), "typecheck-runs.jsonl");
}

/** Append one line to the run log. Best-effort: logging never changes the hook's result. */
export function recordTypecheckRun(
  entry: {
    hook: string;
    event?: string;
    sessionId?: string;
    root: string;
    result: ProofCheckResult;
    durationMs: number;
  },
  env: NodeJS.ProcessEnv = process.env
): void {
  try {
    const path = typecheckRunLogPath(env);
    mkdirSync(dirname(path), { recursive: true });
    try {
      if (statSync(path).size > MAX_LOG_BYTES) renameSync(path, `${path}.1`);
    } catch {
      // intentional-swallow: no log yet, or it could not be moved aside; append anyway
    }
    const { result } = entry;
    const line = {
      timestamp: new Date().toISOString(),
      hook: entry.hook,
      ...(entry.event ? { event: entry.event } : {}),
      ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
      root: entry.root,
      outcome: result.via === "check" ? `checked-${result.kind}` : result.via,
      proofWritten: result.proofWritten,
      ...(result.note ? { note: result.note } : {}),
      waitedMs: result.waitedMs,
      waitedForPlaceMs: result.waitedForPlaceMs,
      ranWithoutPlace: result.ranWithoutPlace,
      durationMs: entry.durationMs,
    };
    appendFileSync(path, `${JSON.stringify(line)}\n`);
  } catch {
    // intentional-swallow: an unwritable state folder must not fail a type check
  }
}
