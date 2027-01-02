/**
 * A fixed number of places that all processes of one user on this machine share.
 *
 * About 30 workers in separate workspaces commit at the same time, and every type check takes 1 to
 * 2 GB. A limit inside one process does not help there: the processes do not know of each other.
 *
 * ## How a place is held
 *
 * Each place is a file, `place-<n>.db`, and its holder has a SQLite write transaction open on it
 * (`BEGIN IMMEDIATE`). Under it is a lock of the operating system on the file (`fcntl`), which the
 * system itself gives back when the holding process ends, however it ends. So a holder that was
 * killed leaves nothing behind, and nobody has to guess from an age or from a process number
 * whether a holder still lives. The transaction writes nothing, so no journal file appears.
 *
 * Why this one, of what Bun 1.5 on macOS offers:
 *
 * - A listening socket on a path: the file of a dead listener stays, and whoever removes it to
 *   take its place can remove the file of a live one that took the place a moment before.
 * - `flock`: Bun has no call for it. `/usr/bin/lockf` has, but only on macOS and BSD, and it needs
 *   a helper process for every place.
 * - `packages/shared/src/sync-file-lock.ts`: one place, a synchronous wait, and a lock that is
 *   broken by its age, which a type check of a minute would outlive.
 *
 * SQLite also refuses a second transaction on the same file from the same process, so one process
 * that runs several checks takes a place for each.
 *
 * ## Where the places are
 *
 * Under the home folder that the system's user database names, not `$HOME` and not the temporary
 * folder: a process with an isolated `HOME` or its own `TMPDIR` must meet the others.
 *
 * ## The number of places
 *
 * A file `limit` in the same folder holds the number for this machine; `0` means no limit. Without
 * the file the caller's default holds. An environment variable would have to be set in every one
 * of the processes.
 *
 * Waiters look again every {@link POLL_MS}. A queued merge has priority over ordinary lint.
 * The time limit of the caller bounds the wait.
 */
import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { lintTurn, type LintPriority } from "./lint-priority";

/** How often a waiting process looks again. A place of a dead holder is free at the next look. */
export const POLL_MS = 250;

/** Type checks at once on one machine, unless its `limit` file says otherwise. */
export const TYPECHECK_PLACES = 2;

/** Shared admission budget for full validation runs, separate from checker runtime. */
export const VALIDATE_PLACE_WAIT_MS = 300_000;

export interface MachinePlaces {
  /** Made if missing. Undefined if the system could not resolve a home directory. */
  dir: string | undefined;
  /** The number of places when the folder has no `limit` file. */
  defaultLimit: number;
}

export interface SlotClock {
  /** Milliseconds that only go forward. */
  now(): number;
  sleep(ms: number): Promise<void>;
}

const realClock: SlotClock = {
  now: () => performance.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export interface SlotRequest extends MachinePlaces {
  /**
   * The value of the clock after which nobody waits. A value in the past takes a place only if
   * one is free at once.
   */
  waitUntil: number;
  /** Called once, when no place was free at the first look. */
  onWait?: () => void;
  clock?: SlotClock;
  /** Only full ESLint runs participate in priority admission. */
  lint?: LintPriority;
  onPriorityUnavailable?: () => void;
}

/**
 * Why the work runs without a place: the machine has no limit, the folder cannot be used, or the
 * time limit for waiting passed.
 */
export type WithoutPlace = "not-limited" | "no-folder" | "wait-limit";

export interface SlotHold {
  held: boolean;
  /** Set when `held` is false. */
  without?: WithoutPlace;
  waitedMs: number;
  /** The number of places that was in force; absent when it could not be read. */
  limit?: number;
  /** Gives the place back. Safe to call more than once. */
  release(): void;
}

/**
 * CI never participates. An unavailable home directory reports a local admission failure.
 */
export function machineTypecheckPlaces(
  env: Record<string, string | undefined> = process.env,
  home?: () => string
): MachinePlaces | undefined {
  const places = machinePlaces("typecheck", TYPECHECK_PLACES, env, home);
  return places === "no-folder" ? { dir: undefined, defaultLimit: TYPECHECK_PLACES } : places;
}

export type LintPlaces = MachinePlaces | "no-folder" | undefined;

/** Two concurrent full lint runs used over three cores together. Keep their queue independent. */
export function machineLintPlaces(
  env: Record<string, string | undefined> = process.env,
  home?: () => string
): LintPlaces {
  return machinePlaces("lint", 1, env, home);
}

function machinePlaces(
  kind: "typecheck" | "lint",
  defaultLimit: number,
  env: Record<string, string | undefined>,
  resolveHome: () => string = () => userInfo().homedir
): LintPlaces {
  if (env.CI === "true" || env.CI === "1") return undefined;
  try {
    const home = resolveHome();
    if (!home) return "no-folder";
    return {
      dir: join(home, ".local", "state", "minsky", "machine-slots", kind),
      defaultLimit,
    };
  } catch {
    // intentional-swallow: a user without an entry in the user database has no shared folder.
    return "no-folder";
  }
}

function readLimit(dir: string, defaultLimit: number): number {
  let text: string;
  try {
    text = String(readFileSync(join(dir, "limit"), "utf8")).trim();
  } catch {
    // intentional-swallow: without the file the default holds.
    return defaultLimit;
  }
  return /^\d+$/.test(text) ? Number(text) : defaultLimit;
}

function closeQuietly(db: Database): void {
  try {
    db.close();
  } catch {
    // intentional-swallow: the system gives the lock back with the process in any case.
  }
}

/** Takes the write lock of one place file. `broken`: the file cannot be locked at all. */
function tryLock(db: Database): "held" | "taken" | "broken" {
  try {
    db.run("BEGIN IMMEDIATE");
    return "held";
  } catch (error) {
    const code = String((error as { code?: unknown }).code ?? "");
    return code.startsWith("SQLITE_BUSY") ? "taken" : "broken";
  }
}

/**
 * Waits for a place until `waitUntil`. Never throws and never waits longer: without a place the
 * result says why, and the caller runs its work all the same.
 */
export async function takeMachineSlot(request: SlotRequest): Promise<SlotHold> {
  const clock = request.clock ?? realClock;
  const polls = slotPolls(request, () => clock.now());
  let step = polls.next();
  while (!step.done) {
    try {
      await clock.sleep(step.value);
    } catch (error) {
      polls.throw(error);
      throw error;
    }
    step = polls.next();
  }
  return step.value;
}

/** Synchronous hooks use the same files and deadlines without starting another process. */
export function takeMachineSlotSync(
  request: Omit<SlotRequest, "clock"> & { clock?: { now(): number; sleep(ms: number): void } }
): SlotHold {
  const clock = request.clock ?? { now: realClock.now, sleep: (ms: number) => Bun.sleepSync(ms) };
  const polls = slotPolls(request, () => clock.now());
  let step = polls.next();
  while (!step.done) {
    try {
      clock.sleep(step.value);
    } catch (error) {
      polls.throw(error);
      throw error;
    }
    step = polls.next();
  }
  return step.value;
}

/** Keep SQLite handles open between polls. Only the sleeping strategy differs by caller. */
function* slotPolls(
  request: Omit<SlotRequest, "clock">,
  now: () => number
): Generator<number, SlotHold> {
  const started = now();
  const places: Database[] = [];
  let limit: number | undefined;
  const without = (reason: WithoutPlace): SlotHold => {
    return { held: false, without: reason, waitedMs: now() - started, limit, release() {} };
  };

  if (!request.dir) return without("no-folder");
  try {
    mkdirSync(request.dir, { recursive: true });
    limit = readLimit(request.dir, request.defaultLimit);
  } catch {
    // intentional-swallow: the result names it. A folder that cannot be written limits nothing.
    return without("no-folder");
  }
  if (limit === 0) return without("not-limited");
  for (let n = 0; n < limit; n++) {
    try {
      const db = new Database(join(request.dir, `place-${n}.db`), { create: true });
      places.push(db);
      // The wait is ours, with a time limit; SQLite must answer at once.
      db.run("PRAGMA busy_timeout = 0");
    } catch {
      // intentional-swallow: a file that cannot be opened is one place less, see below.
    }
  }

  const turn = request.lint
    ? lintTurn(
        request.dir,
        request.lint,
        () => now() >= request.waitUntil,
        request.onPriorityUnavailable
      )
    : undefined;
  let held: Database | undefined;
  try {
    if (turn?.timedOut) return without("wait-limit");
    for (let told = false; ; ) {
      let broken = 0;
      for (const db of places) {
        const state = tryLock(db);
        if (state === "broken") broken++;
        if (state !== "held") continue;
        // Check after reserving a place. An earlier probe could go stale while a
        // running job finishes and a merge announces itself.
        if (turn?.mustYield()) {
          try {
            db.run("ROLLBACK");
          } catch {
            // intentional-swallow: drop the broken connection and use the remaining places.
            closeQuietly(db);
          }
          break;
        }
        held = db;
        return {
          held: true,
          waitedMs: now() - started,
          limit,
          release: () => closeQuietly(db),
        };
      }
      if (broken === places.length) return without("no-folder");
      const remaining = request.waitUntil - now();
      if (remaining <= 0) return without("wait-limit");
      if (!told) request.onWait?.();
      told = true;
      yield Math.min(POLL_MS, remaining);
      // A retry must still be within budget, even after an oversleep.
      if (now() >= request.waitUntil) return without("wait-limit");
    }
  } finally {
    turn?.close();
    places.filter((db) => db !== held).forEach(closeQuietly);
  }
}

/** What to tell the reader about the wait, or undefined when there is nothing to tell. */
export function describeSlotWait(hold: SlotHold): string | undefined {
  const seconds = `${(hold.waitedMs / 1000).toFixed(1)}s`;
  const rule = `at most ${hold.limit ?? "a few"} type checks run at once on this machine`;
  if (hold.without === "wait-limit") {
    return `no place after waiting ${seconds} (${rule}), checking anyway`;
  }
  if (hold.without === "no-folder") {
    return "the folder of this machine's places for type checks cannot be used, checking without a limit";
  }
  return hold.held && hold.waitedMs >= 1000 ? `waited ${seconds} for a place (${rule})` : undefined;
}

export interface LintPlaceReport {
  waitedForPlaceMs: number;
  ranWithoutPlace?: WithoutPlace;
  /** The ordinary limit still applies if the separate priority file could not be used. */
  priorityUnavailable?: true;
}

/** Hold a place only while ESLint runs. As with type checks, contention must never skip a check. */
export async function runInLintPlace<T>(
  places: LintPlaces,
  lint: () => Promise<T>,
  clock: SlotClock = realClock,
  onWait?: () => void,
  priority: LintPriority = "ordinary"
): Promise<LintPlaceReport & { result: T }> {
  if (!places) return { result: await lint(), waitedForPlaceMs: 0 };
  if (places === "no-folder") {
    return { result: await lint(), waitedForPlaceMs: 0, ranWithoutPlace: places };
  }
  const priorityReport: Pick<LintPlaceReport, "priorityUnavailable"> = {};
  const hold = await takeMachineSlot({
    ...places,
    clock,
    lint: priority,
    onPriorityUnavailable: () => {
      priorityReport.priorityUnavailable = true;
    },
    onWait,
    waitUntil: clock.now() + VALIDATE_PLACE_WAIT_MS,
  });
  try {
    return {
      result: await lint(),
      waitedForPlaceMs: Math.round(hold.waitedMs),
      ...priorityReport,
      ...(hold.without && { ranWithoutPlace: hold.without }),
    };
  } finally {
    hold.release();
  }
}
