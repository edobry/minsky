/**
 * Checks folders created with mkdtemp, including those outside the system temp directory.
 *
 * The temp folder belongs to every program on the machine, so "what is new since the run started"
 * also holds what other programs and other runs made. So a run writes down the folders it makes
 * itself: `tests/setup.ts` calls {@link recordTempFolders} in every test process, which notes each
 * `mkdtemp` in a file that the runner made for this run. The system picks those names at random and
 * never one that exists, so a folder on the list belongs to this run and to no other. At the end the
 * runner looks which of them still exist. A folder that a test removed and that a late child made
 * again has its old name, so it is found too.
 *
 * What the check cannot see:
 * - A run that is killed (Ctrl-C, SIGTERM, SIGKILL) never gets to the look. It leaves the runner's
 *   own folders (`test-temp-ledger-*`, `run-tests-sharded-*` or `bun-run-report-*`), one
 *   `minsky-test-state-*` per test process, and the folders of the cases that were running.
 * - A folder that a child process made for itself, unless that child loads `tests/setup.ts` too.
 * - A file or folder that a test made in the temp folder without `mkdtemp`, under a name it chose.
 * - What a child writes after the look.
 */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { readTextFileSync } from "@minsky/shared/fs";
import { enableSynchronousStdout } from "@minsky/shared/stdout-sync";

/** The file in which the test processes of one run note the folders they make. */
export const TEMP_LEDGER_VARIABLE = "MINSKY_TEST_TEMP_LEDGER";

/**
 * How much a run may leave. Measured on 2026-12-24 in an empty temp folder: the hook suite left
 * nothing, the full main suite 4 entries with 3 KB in them (20 KB on disk). The leak this check is
 * for left about 10 MB per folder. So the size is far above what a clean run leaves and a
 * hundredth of one such folder, and the number is for a test that leaves a small folder per case.
 */
export const MAY_LEAVE = { bytes: 100 * 1024, folders: 10 };

const SHOWN = 10;

export interface Leftover {
  path: string;
  bytes: number;
  /** The test file that was running when the folder was made. */
  madeIn: string;
}

/**
 * Notes every folder that this process makes with `mkdtemp`, however it imports that function.
 * Does nothing outside a run that keeps such a list.
 */
export function recordTempFolders(ledger = process.env[TEMP_LEDGER_VARIABLE]): void {
  if (!ledger) return;
  const { appendFileSync, mkdtemp, mkdtempSync } = fs;
  const { mkdtemp: mkdtempPromise } = fs.promises;

  const note = (made: unknown): void => {
    try {
      appendFileSync(ledger, `${JSON.stringify([resolve(String(made)), Bun.main])}\n`);
    } catch {
      // intentional-swallow: a process that outlives the run finds the list removed. A test must not
      // fail because of the list.
    }
  };
  Object.assign(fs, {
    mkdtempSync: (...args: Parameters<typeof mkdtempSync>) => {
      const made = mkdtempSync(...args);
      note(made);
      return made;
    },
    mkdtemp: (...args: unknown[]) => {
      const done = args.pop();
      const callback = (error: unknown, made: unknown) => {
        if (!error) note(made);
        if (typeof done === "function") done(error, made);
      };
      return Reflect.apply(mkdtemp, fs, [...args, callback]);
    },
  });
  Object.assign(fs.promises, {
    mkdtemp: async (...args: Parameters<typeof mkdtempPromise>) => {
      const made = await mkdtempPromise(...args);
      note(made);
      return made;
    },
  });
  // Without this, `import { mkdtempSync } from "node:fs"` keeps the original.
  syncBuiltinESMExports();
}

/** The size of everything in `path`. What disappears or cannot be read meanwhile counts as 0. */
function sizeOf(path: string): number {
  try {
    const entry = fs.lstatSync(path);
    if (!entry.isDirectory()) return entry.size;
    return fs.readdirSync(path).reduce((sum, name) => sum + sizeOf(join(path, name)), 0);
  } catch {
    // intentional-swallow: a child of the run may still be removing it
    return 0;
  }
}

/** The noted folders that still exist, largest first. One inside another counts once. */
export function findLeftovers(ledgerText: string): Leftover[] {
  const noted = new Map<string, string>();
  for (const line of ledgerText.split("\n")) {
    if (line === "") continue;
    const [path, madeIn] = JSON.parse(line) as [string, string];
    noted.set(path, madeIn);
  }
  const left = [...noted].filter(([path]) => fs.existsSync(path));
  return left
    .filter(([path]) => !left.some(([other]) => path.startsWith(other + sep)))
    .map(([path, madeIn]) => ({ path, madeIn, bytes: sizeOf(path) }))
    .sort((a, b) => b.bytes - a.bytes);
}

const kilobytes = (bytes: number): string => `${Math.ceil(bytes / 1024)} KB`;

/** What to say about `left`, and whether it fails the run. */
export function judgeLeftovers(left: readonly Leftover[], checkout = process.cwd()) {
  const bytes = left.reduce((sum, folder) => sum + folder.bytes, 0);
  const ok = bytes <= MAY_LEAVE.bytes && left.length <= MAY_LEAVE.folders;
  if (left.length === 0) return { ok, text: "" };
  const lines = left
    .slice(0, SHOWN)
    .map(
      (folder) =>
        `  ${kilobytes(folder.bytes).padStart(10)}  ${folder.path}  ` +
        `(made while ${folder.madeIn.replace(checkout + sep, "")} ran)`
    );
  if (left.length > SHOWN) lines.push(`  and ${left.length - SHOWN} more`);
  const amount = `${left.length} folder(s) with ${kilobytes(bytes)} created with mkdtemp`;
  const limit = `${MAY_LEAVE.folders} folders and ${kilobytes(MAY_LEAVE.bytes)}`;
  const text = ok
    ? `This run left ${amount}, within the limit of ${limit}:\n${lines.join("\n")}`
    : `::error::This run left ${amount}. The limit is ${limit}.\n${lines.join("\n")}\n` +
      "Remove each folder where the test ends, after its child processes ended. If the run also " +
      "failed because a process was killed, look at that first: it could not clean up.";
  return { ok, text };
}

/** Starts the list of one run. Give `env` to its test processes and call `finish` once, at the end. */
export function startLeftoverCheck(): { env: Record<string, string>; finish: () => boolean } {
  // These runners call process.exit. Flush even the test output preceding a broken ledger
  // synchronously, or diagnostics can overtake buffered text and the tail can be discarded.
  enableSynchronousStdout();
  const folder = fs.mkdtempSync(join(resolve(tmpdir()), "test-temp-ledger-"));
  const ledger = join(folder, "made.jsonl");
  fs.writeFileSync(ledger, "");
  return {
    env: { [TEMP_LEDGER_VARIABLE]: ledger },
    /** Says what the run left. Returns false if that fails the run. */
    finish: () => {
      try {
        const { ok, text } = judgeLeftovers(findLeftovers(readTextFileSync(ledger)));
        if (text) {
          process.stderr.write(`\n${text}\n`);
        }
        return ok;
      } finally {
        fs.rmSync(folder, { recursive: true, force: true });
      }
    },
  };
}

/** Return a final diagnostic for runners to print after the test verdict. */
export function finishLeftoverCheck(
  check: { finish(): boolean },
  testsPassed: boolean
): string | undefined {
  try {
    if (check.finish()) return undefined;
    return testsPassed
      ? "::error::Tests passed, but leftover folders exceeded the limit."
      : "::error::Leftover folders also exceeded the limit.";
  } catch (error) {
    return `::error::Leftover check failed: ${String(error)}`;
  }
}
