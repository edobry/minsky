/**
 * One running push per branch and clone (mt#3881).
 *
 * A push runs the local tests first, which takes minutes. A second push of the same branch starts
 * them again, and both slow each other and everybody else down. So a push claims its branch with a
 * marker file in the clone's git directory, which every process on the machine can read, and a
 * second push is told who holds it.
 *
 * The marker counts only while its owner or its push still runs. The owner removes it. An owner
 * that ended first leaves it behind. The local MCP server does that whenever it restarts for new
 * source. Then:
 *
 * - its push goes on, and can land. The marker keeps naming it until it ends;
 * - nobody enforces its limit any more, so the next push stops one that is past it;
 * - when nothing runs any more, the next push replaces the marker.
 *
 * Reading and replacing the marker happens under the repo's short file lock, so of two pushes that
 * start at the same instant, or that find the same left-over marker, one gets the branch.
 *
 * Confirmation-aware callers require a claim. Legacy callers can still opt out.
 */
import { z } from "zod";
import { createHash, randomUUID } from "crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "fs";
import { isAbsolute, join } from "path";
import { log } from "@minsky/shared/logger";
import { safeShellQuote } from "@minsky/shared/exec";
import {
  readProcesses,
  selectCommandProcesses,
  sendSignal,
  stopCommand,
  type ProcessRow,
  type StartedCommand,
} from "@minsky/shared/process-tree";
import { sleep } from "@minsky/shared/sleep";
import { withSyncFileLock } from "@minsky/shared/sync-file-lock";
import { getLoggableErrorSummary } from "../errors/index";

/** Below the clone's git directory, so that it goes with the clone and is never committed. */
const MARKER_DIRECTORY = ".minsky-push";
/** Longer than the ten seconds after which the file lock gives up on a holder that was killed. */
const LOCK_PATIENCE_MS = 12_000;
const LOCK_RETRY_MS = 50;
/** A process that started this much later than the marker cannot have written it. */
const START_TOLERANCE_MS = 2_000;

/** A push that is running, as a second push reports it. */
export interface RunningPush {
  branch: string;
  remote: string;
  /** The commit it pushes. */
  commit: string;
  startedAt: string;
  /** When it is stopped for having run too long. */
  limitAt: string;
  /** The process that started it, or `null` when that one no longer looks after it. */
  ownerPid: number | null;
  /** The push itself; missing while it is still being prepared. */
  command?: StartedCommand;
}

interface PushMarker extends RunningPush {
  destinationId?: string;
  token: string;
}

export interface PushClaim {
  isOwner?(): boolean;
  /** Records the push's own process, so that the marker stays true if this process is killed. */
  started(command: StartedCommand): void;
  /** The push has ended. */
  release(result?: PushOutcome): void;
  /** The push still runs and nobody waits for it any more. The marker stays until it ends. */
  abandon(): void;
}

export type PushClaimResult =
  | { claimed: true; claim: PushClaim }
  | { claimed: false; running: RunningPush };

export interface PushClaimRequest {
  workdir: string;
  remote: string;
  branch: string;
  commit: string;
  /** How long the push may run. */
  limitMs: number;
  requireClaim?: boolean;
  destinationId?: string;
}

export type ClaimPush = (request: PushClaimRequest) => Promise<PushClaimResult>;

export interface PushClaimDeps {
  execAsync: (command: string) => Promise<{ stdout: string }>;
  readProcesses: () => ProcessRow[] | null;
  /** Signal 0, which only asks whether the process, or with a negative id the group, exists. */
  exists: (id: number) => boolean;
  /** Returns the pids that could not be stopped. */
  stopCommand: (command: StartedCommand) => Promise<number[]>;
  pid: number;
  now: () => number;
}

/** Tokens of the claims this process holds. Its own pid in a marker proves nothing else. */
const ownTokens = new Set<string>();

/**
 * What the marker stands for: a push that somebody looks after, one that goes on by itself, or none.
 */
export function readPushStatus(
  marker: PushMarker,
  deps: Pick<PushClaimDeps, "readProcesses" | "exists" | "pid">,
  heldHere: (token: string) => boolean
): "owned" | "alone" | "ended" {
  const { ownerPid, command, startedAt } = marker;
  if (ownerPid === deps.pid && heldHere(marker.token)) return "owned";

  const ownerExists = ownerPid !== null && ownerPid !== deps.pid && deps.exists(ownerPid);
  const commandExists =
    command !== undefined && deps.exists(command.ownGroup ? -command.pid : command.pid);
  if (!ownerExists && !commandExists) return "ended";

  // An id in use may belong to a later program. Without a list, believe the marker: a push that is
  // refused once too often is repeated, one that runs twice costs everybody minutes.
  const rows = deps.readProcesses();
  if (rows === null) return "owned";
  const owner = ownerExists ? rows.find((row) => row.pid === ownerPid) : undefined;
  if (owner && owner.startedAtMs <= Date.parse(startedAt) + START_TOLERANCE_MS) return "owned";
  return command !== undefined && selectCommandProcesses(rows, command).length > 0
    ? "alone"
    : "ended";
}

const outcome = z.enum([
  "pushed",
  "hook-failed",
  "failed",
  "cancelled",
  "timed-out",
  "unconfirmed",
]);
export type PushOutcome = z.infer<typeof outcome>;
const sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const receipt = z.object({
  destinationId: sha.optional(),
  generation: z.string().optional(),
  commit: sha,
  startedAt: z.string().datetime(),
  result: outcome,
});
const markerSchema = z.object({
  destinationId: sha.optional(),
  branch: z.string(),
  remote: z.string(),
  commit: sha,
  startedAt: z.string().datetime(),
  limitAt: z.string().datetime(),
  ownerPid: z.number().int().positive().nullable(),
  // Ownership uses an opaque token. Existing markers need not use UUID syntax.
  token: z.string().min(1),
  command: z
    .object({
      pid: z.number().int().positive(),
      ownGroup: z.boolean(),
      startedAtMs: z.number().finite(),
    })
    .optional(),
});
export interface PushActivity {
  activity: "running" | "idle" | "unknown";
  runningCommit: string | null;
  lastAttempt: z.infer<typeof receipt> | null;
}
export const UNKNOWN_ACTIVITY: PushActivity = {
  activity: "unknown",
  runningCommit: null,
  lastAttempt: null,
};

async function claimPaths(
  workdir: string,
  remote: string,
  branch: string,
  exec: PushClaimDeps["execAsync"]
) {
  const { stdout } = await exec(
    `git -C ${safeShellQuote(workdir)} rev-parse --path-format=absolute --git-common-dir`
  );
  const gitDirectory = stdout.trim();
  if (!isAbsolute(gitDirectory)) throw Error("git named no directory for this clone");
  const name = createHash("sha256").update(`${remote}\0${branch}`).digest("hex").slice(0, 16);
  const directory = join(gitDirectory, MARKER_DIRECTORY);
  return {
    directory,
    path: join(directory, `${name}.json`),
    resultPath: join(gitDirectory, `${MARKER_DIRECTORY}-${name}.result`),
  };
}
function readOptional(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
function loadActive(path: string, branch: string, remote: string): PushMarker | null {
  const data = readOptional(path);
  if (data === undefined) return null;
  const marker = markerSchema.parse(data);
  if (marker.branch !== branch || marker.remote !== remote) throw Error("Unexpected push marker");
  return marker;
}

export async function inspectPush(
  workdir: string,
  branch: string,
  commit: string,
  deps: PushClaimDeps,
  destinationId?: string
): Promise<PushActivity & { generation?: string }> {
  try {
    const { path, resultPath } = await claimPaths(workdir, "origin", branch, deps.execAsync);
    const marker = loadActive(path, branch, "origin");
    if (marker) {
      const status = readPushStatus(marker, deps, (t) => ownTokens.has(t));
      if (status === "ended" || !destinationId || marker.destinationId !== destinationId)
        return UNKNOWN_ACTIVITY;
      return {
        generation: marker.token,
        activity: "running",
        runningCommit: marker.commit,
        lastAttempt: null,
      };
    }
    const saved = readOptional(resultPath);
    const last = saved === undefined ? null : receipt.parse(saved);
    return {
      activity: "idle",
      runningCommit: null,
      generation: last?.generation ?? last?.startedAt,
      lastAttempt:
        destinationId && last?.destinationId === destinationId && last.commit === commit
          ? { commit: last.commit, startedAt: last.startedAt, result: last.result }
          : null,
    };
  } catch {
    // intentional-swallow: a malformed or inaccessible marker cannot establish idle.
    return UNKNOWN_ACTIVITY;
  }
}

function readMarker(path: string): PushMarker | null {
  try {
    const marker = JSON.parse(readFileSync(path, "utf8")) as PushMarker;
    return typeof marker.token === "string" && typeof marker.startedAt === "string" ? marker : null;
  } catch {
    // intentional-swallow: no marker, or one a crashed disk left unreadable, names no push.
    return null;
  }
}

/** Replaced in one step, so that a reader sees the old marker or the new one. */
function writeMarker(path: string, marker: PushMarker): void {
  const draft = `${path}.${marker.token}`;
  writeFileSync(draft, JSON.stringify(marker));
  renameSync(draft, path);
}

/** Runs `action` under the marker's file lock, waiting for it without blocking the process. */
async function underLock<T>(path: string, action: () => T, now: () => number): Promise<T> {
  const deadline = now() + LOCK_PATIENCE_MS;
  for (;;) {
    let entered = false;
    try {
      return withSyncFileLock(
        path,
        () => {
          entered = true;
          return action();
        },
        { label: "push marker", retries: 1, retryDelayMs: 0 }
      );
    } catch (error) {
      const isBusy = !entered && (error as NodeJS.ErrnoException).code === undefined;
      if (!isBusy || now() >= deadline) throw error;
      await sleep(LOCK_RETRY_MS);
    }
  }
}

function makeClaim(path: string, marker: PushMarker, resultPath: string): PushClaim {
  let current = marker;
  // While this process lives, nobody else replaces its marker, so it needs no lock to change it.
  const attempt = (what: string, change: () => void): void => {
    try {
      if (readMarker(path)?.token === marker.token) change();
    } catch (error) {
      log.warn(`[git.push] could not ${what} the push marker`, {
        path,
        error: getLoggableErrorSummary(error),
      });
    }
  };
  return {
    isOwner: () => readMarker(path)?.token === marker.token,
    started(command) {
      current = { ...current, command };
      attempt("update", () => writeMarker(path, current));
    },
    release(result) {
      // Keep the marker if a failed write would expose an older receipt as current.
      attempt("finalize", () => {
        if (result) {
          const draft = `${resultPath}.${marker.token}`;
          writeFileSync(
            draft,
            JSON.stringify({
              generation: marker.token,
              destinationId: marker.destinationId,
              commit: marker.commit,
              startedAt: marker.startedAt,
              result,
            }),
            { mode: 0o600 }
          );
          renameSync(draft, resultPath);
        }
        unlinkSync(path);
      });
      ownTokens.delete(marker.token);
    },
    abandon() {
      current = { ...current, ownerPid: null };
      attempt("update", () => writeMarker(path, current));
      ownTokens.delete(marker.token);
    },
  };
}

const NO_CLAIM: PushClaim = { started() {}, release() {}, abandon() {} };

export async function claimPush(
  request: PushClaimRequest,
  deps: PushClaimDeps
): Promise<PushClaimResult> {
  const { workdir, remote, branch, commit, limitMs } = request;
  try {
    const { directory, path, resultPath } = await claimPaths(
      workdir,
      remote,
      branch,
      deps.execAsync
    );
    mkdirSync(directory, { recursive: true });

    const take = (): PushClaimResult => {
      const held = request.requireClaim ? loadActive(path, branch, remote) : readMarker(path);
      const status = held ? readPushStatus(held, deps, (token) => ownTokens.has(token)) : "ended";
      if (held && status !== "ended") {
        const { token: _token, ...running } = held;
        const ownerPid = status === "owned" ? running.ownerPid : null;
        return { claimed: false, running: { ...running, ownerPid } };
      }
      const marker: PushMarker = {
        destinationId: request.destinationId,
        branch,
        remote,
        commit,
        startedAt: new Date(deps.now()).toISOString(),
        limitAt: new Date(deps.now() + limitMs).toISOString(),
        ownerPid: deps.pid,
        token: randomUUID(),
      };
      writeMarker(path, marker);
      ownTokens.add(marker.token);
      return { claimed: true, claim: makeClaim(path, marker, resultPath) };
    };

    const first = await underLock(path, take, deps.now);
    if (first.claimed || first.running.ownerPid !== null || first.running.command === undefined) {
      return first;
    }
    if (deps.now() <= Date.parse(first.running.limitAt)) return first;
    await deps.stopCommand(first.running.command);
    return await underLock(path, take, deps.now);
  } catch (error) {
    if (request.requireClaim) throw error;
    log.warn(
      "[git.push] pushing without a claim on the branch; a second push would not be noticed",
      {
        workdir,
        branch,
        error: getLoggableErrorSummary(error),
      }
    );
    return { claimed: true, claim: NO_CLAIM };
  }
}

/** {@link claimPush} for this process. */
export function localPushDeps(execAsync: PushClaimDeps["execAsync"]): PushClaimDeps {
  return {
    execAsync,
    readProcesses: () => readProcesses(),
    exists: (id) => sendSignal(id, 0),
    stopCommand: (command) => stopCommand(command),
    pid: process.pid,
    now: Date.now,
  };
}
export function createPushClaimer(execAsync: PushClaimDeps["execAsync"]): ClaimPush {
  return (request) => claimPush(request, localPushDeps(execAsync));
}
