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
 *     recorded as a crash: the tray sees a child that died and cannot tell who
 *     sent the signal.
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

/**
 * Build the reader over a log directory. The rotated file is read first so the
 * lines stay in the order they were written.
 */
export function createTrayLogReader(
  dir: string = join(process.env["HOME"] || homedir(), TRAY_LOG_DIR),
  readText: ReadTextFile = async (path) => String(await readFile(path, "utf8"))
): TrayLogReader {
  return async () => {
    const parts: string[] = [];
    let found = false;
    for (const name of [TRAY_LOG_ROTATED_FILE, TRAY_LOG_FILE]) {
      try {
        parts.push(await readText(join(dir, name)));
        found = true;
      } catch (err) {
        if (isMissingFile(err)) continue;
        return {
          state: "unreadable",
          reason: `could not read ${join(dir, name)}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
    return found ? { state: "read", text: parts.join("\n") } : { state: "absent" };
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

function timestampOf(record: Record<string, unknown>): number | null {
  const tsMs = record["tsMs"];
  return typeof tsMs === "number" && Number.isFinite(tsMs) ? tsMs : null;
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
 * A restart is a recorded exit that the tray follows with a new process (so
 * not the tray quitting, a menu Stop, or a spawn that found the service
 * already running), or an adopted daemon coming back as a new process. A crash
 * is an exit the supervisor classed `crash` that no tray-menu action is behind;
 * a menu Restart and a clean exit onto new code are restarts and not crashes.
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
    if (event !== EVENT_EXIT) continue;

    const exitClass = typeof record["exitClass"] === "string" ? record["exitClass"] : "unknown";
    const cause = typeof record["cause"] === "string" ? record["cause"] : "unknown";
    const operator = record["operator"] === true;
    if (tsMs >= lastExitMs) {
      lastExitMs = tsMs;
      lastExit = { exitClass, cause, operator, at: new Date(tsMs).toISOString() };
    }
    if (tsMs < sinceMs) continue;
    if (!EXIT_CLASSES_NOT_A_RESTART.has(exitClass) && !EXIT_CAUSES_NOT_A_RESTART.has(cause)) {
      count++;
    }
    if (exitClass === EXIT_CLASS_CRASH && !operator) crashCount++;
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
