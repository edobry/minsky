/**
 * Which of Minsky's launch jobs does macOS slow down? (mt#5968)
 *
 * A launch entry without `ProcessType` `Interactive` makes macOS hold the job, and everything it
 * starts, at a low priority. The menu bar app ran like that twice in the week of 2026-12-17 and
 * took every Minsky service with it (mt#5946). Entries are also typed by hand in chats, outside
 * this repository, so only the jobs that really run can tell.
 *
 * A job's details contain its environment, which can hold secrets. So the one line that is needed
 * is cut out before the text reaches this process, and only labels leave this module.
 */

import { execFile } from "child_process";

const COMMAND_TIMEOUT_MS = 10_000;
/** The type is fixed when a job is loaded. */
const MAX_AGE_MS = 60_000;

/** Short-lived pages that a chat puts up to show a design. No work runs in them. */
const PREVIEW_PREFIX = "local.minsky.preview.";

/** What a launch entry gets without the key (`daemon`), and a value that is as slow as background. */
const SLOWED_TYPES = ["daemon", "adaptive"];

export interface LaunchJobReading {
  /** `not-checked` is no verdict, and must never be shown as fine. */
  state: "ok" | "slowed" | "not-checked" | "not-applicable";
  /** Labels of the jobs that run slowed down although nobody chose that. */
  slowed: string[];
  checkedAt: string | null;
}

/** The running jobs that name Minsky, from `launchctl list`: PID, status and label. */
export function minskyJobLabels(listing: string): string[] {
  return listing.split("\n").flatMap((line) => {
    const [pid = "", , label = ""] = line.split("\t");
    const running = /^\d+$/.test(pid);
    // An app that was opened normally has a label too, and is never slowed down.
    const ours = /minsky/i.test(label) && !label.startsWith("application.");
    return running && ours && !label.startsWith(PREVIEW_PREFIX) ? [label] : [];
  });
}

export function parseSpawnType(line: string): string | null {
  return line.match(/^\s*spawn type = ([a-z ]+?) \(\d+\)/m)?.[1] ?? null;
}

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: COMMAND_TIMEOUT_MS }, (error, stdout) =>
      error ? reject(error) : resolve(String(stdout))
    );
  });
}

/** Only this line of the job's details. `grep` drops the rest, environment included. */
function spawnTypeLine(label: string): Promise<string> {
  const target = `gui/${process.getuid?.() ?? 0}/${label}`;
  return run("/bin/sh", [
    "-c",
    '/bin/launchctl print "$1" | /usr/bin/grep -E "^[[:space:]]*spawn type ="',
    "sh",
    target,
  ]);
}

export interface ReadLaunchJobsDeps {
  platform?: string;
  listJobs?: () => Promise<string>;
  spawnTypeLine?: (label: string) => Promise<string>;
  nowIso?: () => string;
}

export async function readLaunchJobs(deps: ReadLaunchJobsDeps = {}): Promise<LaunchJobReading> {
  const checkedAt = (deps.nowIso ?? (() => new Date().toISOString()))();
  if ((deps.platform ?? process.platform) !== "darwin") {
    return { state: "not-applicable", slowed: [], checkedAt };
  }
  let labels: string[];
  try {
    labels = minskyJobLabels(await (deps.listJobs ?? (() => run("/bin/launchctl", ["list"])))());
  } catch {
    // intentional-swallow: no listing is "not checked", which is shown as such.
    return { state: "not-checked", slowed: [], checkedAt };
  }
  const types = await Promise.all(
    labels.map(async (label) => {
      try {
        return parseSpawnType(await (deps.spawnTypeLine ?? spawnTypeLine)(label));
      } catch {
        // intentional-swallow: the job may have ended since the listing. Unknown, not fine.
        return null;
      }
    })
  );
  const slowed = labels.filter((_, i) => SLOWED_TYPES.includes(types[i] ?? ""));
  if (slowed.length > 0) return { state: "slowed", slowed, checkedAt };
  return { state: types.includes(null) ? "not-checked" : "ok", slowed, checkedAt };
}

export interface LaunchJobWatch {
  /** The last reading, at once. Starts a new check when it is older than a minute. */
  current(): LaunchJobReading;
}

/**
 * Checks when asked instead of on a timer: the menu bar app reads `/api/health` every few seconds,
 * so the answer is never much older than a minute, and nothing runs when nobody looks.
 */
export function createLaunchJobWatch(
  deps: { read?: () => Promise<LaunchJobReading>; nowMs?: () => number } = {}
): LaunchJobWatch {
  const read = deps.read ?? (() => readLaunchJobs());
  const nowMs = deps.nowMs ?? Date.now;
  let latest: LaunchJobReading = { state: "not-checked", slowed: [], checkedAt: null };
  let startedMs: number | null = null;

  return {
    current() {
      const now = nowMs();
      if (startedMs === null || now - startedMs >= MAX_AGE_MS) {
        startedMs = now;
        void read().then((reading) => {
          latest = reading;
        });
      }
      return latest;
    },
  };
}
