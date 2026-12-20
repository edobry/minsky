/**
 * Restart history of a tray-supervised daemon, read from the tray app's log.
 *
 * The tray app is the supervisor of the local daemons and the only component
 * that sees a daemon process end. It appends one JSON object per line to
 * `~/.local/state/minsky/logs/tray.log` (rotated once, to `tray.log.1`); the
 * lifecycle records among them carry an `event` field. The format is the one
 * `cockpit-tray/README.md` documents under "Tray log". This module reads the
 * typed fields of those records and never the human-readable `msg`.
 *
 * Limits a reader of the result must know:
 *
 *   - Nothing is recorded while the tray is not running, and a tray build
 *     without the log writes no file at all. An absent file is reported as
 *     unknown, never as zero restarts.
 *   - A daemon ended from outside the tray (`kill`, a CLI restart command) is
 *     not attributed: the tray cannot tell who sent the signal. For a daemon
 *     the tray spawned, the exit carries `cause: "unprompted"`, like a daemon
 *     restarting itself onto new code, and its class follows its exit code.
 *     The daemons exit 0 on SIGTERM, so it is `clean-stop` and counts as a
 *     restart. An exit with a non-zero code or none is `crash`; SIGKILL is one
 *     such case (no exit code, or 137 when a wrapper reports it). A daemon the
 *     tray adopted has no exit record; its return as a new process is a
 *     `daemon.external-restart`, a restart and never a crash.
 *   - The two files hold a bounded amount of history, so a window can reach
 *     back further than the log does. `since` on the result is the later of
 *     the window's start and the log's first line.
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { RestartCountResult } from "../types";

const TRAY_LOG_FILE = "tray.log";
const TRAY_LOG_ROTATED_FILE = "tray.log.1";
/** Where the tray writes, relative to the home directory. It does not read XDG_STATE_HOME. */
const TRAY_LOG_DIR = ".local/state/minsky/logs";

const EVENT_EXIT = "daemon.exit";
const EVENT_SPAWN = "daemon.spawn";
const EVENT_EXTERNAL_RESTART = "daemon.external-restart";
const EXIT_CLASS_CRASH = "crash";

/**
 * Exit classes that end a process without the running service going away: the
 * tray's own spawn lost a bind race to a daemon that is already serving, or
 * found a foreign listener on the port.
 */
const EXIT_CLASSES_NOT_A_RESTART: ReadonlySet<string> = new Set(["adopted-incumbent", "conflict"]);
/** Exit causes after which the tray starts nothing: the service was stopped, not restarted. */
const EXIT_CAUSES_NOT_A_RESTART: ReadonlySet<string> = new Set(["shutdown", "operator-stop"]);

const MS_PER_HOUR = 60 * 60 * 1000;

/**
 * How many times the pair of files is read before giving up on a log that
 * keeps rotating underneath the read. One rotation takes 5 MiB of writes, so a
 * second one inside a single read is already unexpected.
 */
const ROTATION_READ_ATTEMPTS = 3;

/** What reading the tray's log files returned. */
export type TrayLogRead =
  /** The rotated file's text (when there is one) followed by the current file's. */
  | { state: "read"; text: string }
  /** Neither file exists: the tray has never written a log on this machine. */
  | { state: "absent" }
  | { state: "unreadable"; reason: string };

/** Must resolve (never reject). */
export type TrayLogReader = () => Promise<TrayLogRead>;

/** Reads one file's text; rejects with an error carrying `code: "ENOENT"` when it does not exist. */
export type ReadTextFile = (path: string) => Promise<string>;

function isMissingFile(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "ENOENT";
}

type FileRead =
  | { state: "read"; text: string }
  | { state: "missing" }
  | { state: "failed"; reason: string };

async function readOne(readText: ReadTextFile, path: string): Promise<FileRead> {
  try {
    return { state: "read", text: await readText(path) };
  } catch (err) {
    if (isMissingFile(err)) return { state: "missing" };
    return {
      state: "failed",
      reason: `could not read ${path}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function sameFileRead(a: FileRead, b: FileRead): boolean {
  if (a.state === "read" && b.state === "read") return a.text === b.text;
  return a.state === b.state;
}

/**
 * Build the reader over a log directory. The rotated file is read first so the
 * lines stay in the order they were written.
 *
 * The tray rotates by renaming `tray.log` to `tray.log.1` and starting a new
 * file. A rotation between the two reads would drop the old current file's
 * lines from both, so the rotated file is read again after the current one: if
 * it changed, a rotation happened mid-read and the pair is read again.
 */
export function createTrayLogReader(
  dir: string = join(process.env["HOME"] || homedir(), TRAY_LOG_DIR),
  readText: ReadTextFile = async (path) => String(await readFile(path, "utf8"))
): TrayLogReader {
  const rotatedPath = join(dir, TRAY_LOG_ROTATED_FILE);
  const currentPath = join(dir, TRAY_LOG_FILE);
  return async () => {
    for (let attempt = 0; attempt < ROTATION_READ_ATTEMPTS; attempt++) {
      const rotated = await readOne(readText, rotatedPath);
      if (rotated.state === "failed") return { state: "unreadable", reason: rotated.reason };
      const current = await readOne(readText, currentPath);
      if (current.state === "failed") return { state: "unreadable", reason: current.reason };
      const rotatedAgain = await readOne(readText, rotatedPath);
      if (rotatedAgain.state === "failed") {
        return { state: "unreadable", reason: rotatedAgain.reason };
      }
      if (!sameFileRead(rotated, rotatedAgain)) continue;

      if (rotated.state === "missing" && current.state === "missing") return { state: "absent" };
      const parts: string[] = [];
      if (rotated.state === "read") parts.push(rotated.text);
      if (current.state === "read") parts.push(current.text);
      return { state: "read", text: parts.join("\n") };
    }
    return {
      state: "unreadable",
      reason: `the tray log in ${dir} rotated during each of ${ROTATION_READ_ATTEMPTS} reads`,
    };
  };
}

function parseLine(line: string): Record<string, unknown> | null {
  if (!line.startsWith("{")) return null;
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    // intentional-swallow: a torn or foreign line is skipped; the lines around it still count.
    return null;
  }
}

/**
 * The record's time, or null when the line is not a tray log record. Every
 * line the tray writes carries `ts`, `tsMs`, `level`, `target` and `msg`; an
 * object without all of them is some other format and is not evidence that
 * this file is one the counts below can be read from.
 */
function timestampOf(record: Record<string, unknown>): number | null {
  const tsMs = record["tsMs"];
  if (typeof tsMs !== "number" || !Number.isFinite(tsMs)) return null;
  for (const field of ["ts", "level", "target", "msg"]) {
    if (typeof record[field] !== "string") return null;
  }
  return tsMs;
}

/** A restart count that could not be established, with the reason. Never a zero. */
export function unknownRestartCount(
  windowHours: number,
  nowMs: number,
  unknownReason: string
): RestartCountResult {
  return {
    count: null,
    windowHours,
    since: new Date(nowMs - windowHours * MS_PER_HOUR).toISOString(),
    byStatus: {},
    crashCount: null,
    lastExit: null,
    unknownReason,
  };
}

/**
 * Count one daemon's restarts and crashes inside the trailing window. Pure.
 *
 * A restart is a recorded exit followed by a recorded spawn of the same daemon
 * before its next exit, or an adopted daemon coming back as a new process. An
 * exit the tray never follows with a spawn is not one: the tray quitting, a
 * menu Stop, a spawn that found the service already running, and a daemon the
 * tray failed to bring back. The restart is dated by its exit.
 *
 * A crash is an exit the supervisor classed `crash` that no tray-menu action
 * is behind, whether or not a spawn followed; a menu Restart and a clean exit
 * onto new code are restarts and not crashes.
 */
export function summarizeTrayRestarts(
  text: string,
  daemon: string,
  windowHours: number,
  nowMs: number
): RestartCountResult {
  const sinceMs = nowMs - windowHours * MS_PER_HOUR;
  let firstLineMs: number | null = null;
  let sawText = false;
  let count = 0;
  let crashCount = 0;
  let lastExit: RestartCountResult["lastExit"] = null;
  let lastExitMs = Number.NEGATIVE_INFINITY;
  /** Time of an exit that a spawn would turn into a restart; null when none is waiting. */
  let exitAwaitingSpawnMs: number | null = null;

  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    sawText = true;
    // Only the first line and the lifecycle records are parsed: the rest of
    // the log is diagnostics for a person.
    if (firstLineMs !== null && !line.includes('"event"')) continue;
    const record = parseLine(line);
    if (record === null) continue;
    const tsMs = timestampOf(record);
    if (tsMs === null) continue;
    firstLineMs ??= tsMs;
    if (record["daemon"] !== daemon) continue;

    const event = record["event"];
    if (event === EVENT_EXTERNAL_RESTART) {
      if (tsMs >= sinceMs) count++;
      continue;
    }
    if (event === EVENT_SPAWN) {
      if (exitAwaitingSpawnMs !== null && exitAwaitingSpawnMs >= sinceMs) count++;
      exitAwaitingSpawnMs = null;
      continue;
    }
    if (event !== EVENT_EXIT) continue;

    const exitClass = typeof record["exitClass"] === "string" ? record["exitClass"] : "unknown";
    const cause = typeof record["cause"] === "string" ? record["cause"] : "unknown";
    const operator = record["operator"] === true;
    if (tsMs >= lastExitMs) {
      lastExitMs = tsMs;
      lastExit = { exitClass, cause, operator, at: new Date(tsMs).toISOString() };
    }
    exitAwaitingSpawnMs =
      EXIT_CLASSES_NOT_A_RESTART.has(exitClass) || EXIT_CAUSES_NOT_A_RESTART.has(cause)
        ? null
        : tsMs;
    if (tsMs >= sinceMs && exitClass === EXIT_CLASS_CRASH && !operator) crashCount++;
  }

  if (firstLineMs === null) {
    return unknownRestartCount(
      windowHours,
      nowMs,
      sawText
        ? "the tray log holds no line in the documented format"
        : "the tray log is empty: the tray has recorded nothing yet"
    );
  }

  return {
    count,
    windowHours,
    since: new Date(Math.max(sinceMs, firstLineMs)).toISOString(),
    byStatus: {},
    crashCount,
    lastExit,
  };
}
