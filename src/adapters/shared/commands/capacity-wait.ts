/**
 * `minsky observability capacity wait`: ends when Claude capacity is back.
 *
 * A chat at its limit starts this with Bash in the background and ends its turn. The command uses
 * no Claude: every 20 seconds it reads two local files that Conductor's jobs write, and it ends when
 * a used reset or the weekly renewal was seen in a stored reading, or when it can no longer tell.
 * The end of a background command starts a turn in the chat, so nobody has to report a reset.
 *
 * It opens no database connection, asks no provider, writes no file and prints levels and times
 * only. When to end is decided in `@minsky/domain/capacity/capacity-wait`.
 */
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { z } from "zod";
import {
  WAIT_EXIT,
  WAIT_LOOK_MS,
  WAIT_STOPPED_TICKS,
  waitLook,
  type WaitLook,
  type WaitState,
} from "@minsky/domain/capacity/capacity-wait";
import { defaultCapacityStateDir } from "@minsky/domain/capacity/live";
import { readNoticesForWait } from "@minsky/domain/capacity/notice-outbox";
import type { SampleOutcome } from "@minsky/domain/capacity/sampler";
import { CommandCategory, sharedCommandRegistry } from "../command-registry";
import type { SharedCommandRegistry } from "../command-registry";

export const CAPACITY_WAIT_COMMAND_ID = "capacity.wait";
/** What a chat is told to start. */
export const CAPACITY_WAIT_COMMAND = "minsky observability capacity wait";

const TICK_FILE_NAME = "sampler-health.sqlite";
const SQLITE_WAIT_MS = 2_000;
const MAX_MINUTES = 7 * 24 * 60;

type Files = Pick<WaitLook, "outbox" | "ticks">;

export interface WaitCommandDeps {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  /** One read of the two local files; a file that cannot be read is null, never an error. */
  readonly look: (stateDir: string) => Files;
  readonly exit: (code: number) => void;
}

function readTicks(stateDir: string): Files["ticks"] {
  const db = new Database(join(stateDir, TICK_FILE_NAME), { readonly: true });
  try {
    db.run(`PRAGMA busy_timeout = ${SQLITE_WAIT_MS}`);
    const rows = db
      .query<
        { id: number; claude: SampleOutcome },
        [number]
      >("SELECT rowid AS id, claude FROM ticks ORDER BY rowid DESC LIMIT ?")
      .all(WAIT_STOPPED_TICKS);
    return { last: rows[0]?.id ?? 0, claude: rows.map((r) => r.claude).reverse() };
  } finally {
    db.close(false);
  }
}

/** Reads both files read-only. Errors may carry paths, so only "unreadable" is kept of them. */
export function readWaitFiles(stateDir: string): Files {
  let outbox: Files["outbox"];
  let ticks: Files["ticks"];
  try {
    outbox = readNoticesForWait(stateDir) ?? "missing";
  } catch {
    // intentional-swallow: an unreadable file is a look without news; 45 of them end the wait.
    outbox = null;
  }
  try {
    ticks = readTicks(stateDir);
  } catch {
    // intentional-swallow: as above.
    ticks = null;
  }
  return { outbox, ticks };
}

const liveDeps = (): WaitCommandDeps => ({
  now: () => Date.now(),
  sleep: (ms) => Bun.sleep(ms),
  look: readWaitFiles,
  exit: (code) => {
    process.exitCode = code;
  },
});

const params = {
  maxMinutes: {
    schema: z.number().int().positive().max(MAX_MINUTES),
    description:
      "Give up after this many minutes (then 15 more awake minutes, so a Mac that just woke gets " +
      "its reading first). Default: no limit of its own.",
    required: false,
  },
  stateDir: {
    schema: z.string().min(1),
    description:
      "Another folder with copies of Conductor's two files, for a check by hand. Default: the " +
      "Conductor state folder of this Mac.",
    required: false,
  },
} as const;

const NOT_OVER_MCP =
  "This command holds its caller until capacity is back, so it is not served as a tool call: a " +
  `tool call would hold the turn it is meant to free. Start \`${CAPACITY_WAIT_COMMAND}\` with ` +
  "Bash and run_in_background: true, then end your turn. Its end wakes you.";

export function registerCapacityWaitCommand(
  registry: SharedCommandRegistry = sharedCommandRegistry,
  buildDeps: () => WaitCommandDeps = liveDeps
): void {
  registry.registerCommand({
    id: CAPACITY_WAIT_COMMAND_ID,
    category: CommandCategory.OBSERVABILITY,
    name: "wait",
    description:
      "Command line only. Waits without using Claude until Claude capacity is back (a used reset " +
      "or the weekly renewal seen in a stored reading), then prints the new levels and ends. It " +
      "also ends, with its own word and a nonzero exit code, when readings stopped, Conductor's " +
      "jobs do not run or the time is over. Start it with Bash and run_in_background: true. " +
      "Reads two local files; opens no database, asks no provider and writes nothing.",
    requiresSetup: false,
    parameters: params,
    async execute({ maxMinutes, stateDir }, context) {
      if (context.interface !== "cli") {
        return { kind: "refused" as const, reason: "command-line-only", message: NOT_OVER_MCP };
      }
      const deps = buildDeps();
      const dir = stateDir ?? defaultCapacityStateDir();
      let state: WaitState | null = null;
      for (;;) {
        const step = waitLook(state, { now: deps.now(), ...deps.look(dir) }, maxMinutes ?? null);
        if (step.outcome !== null) {
          const { end, lines } = step.outcome;
          const exitCode = WAIT_EXIT[end];
          deps.exit(exitCode);
          return { kind: "ended" as const, end, exitCode, message: lines.join("\n") };
        }
        state = step.state;
        await deps.sleep(WAIT_LOOK_MS);
      }
    },
  });
}
