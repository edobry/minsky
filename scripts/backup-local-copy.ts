#!/usr/bin/env bun
/**
 * A dated copy, on this Mac, of what exists only on this Mac (mt#5827).
 *
 *   bun scripts/backup-local-copy.ts <destination>              dry run: what would happen
 *   bun scripts/backup-local-copy.ts <destination> --execute    make the copy
 *   bun scripts/backup-local-copy.ts <destination> --check      exit 1 if a day was missed
 *
 * It protects against a deleted or damaged file, not against losing the Mac.
 * What it takes and leaves out: scripts/lib/local-copy-sources.ts.
 *
 * Options: --keep N (good copies kept, default 7), --max-age-hours N (--check,
 * default 30), --home DIR. The database is dumped only when all four of
 * --dump-container, --dump-user, --dump-db and --dump-recipient-file (a gpg
 * public key) are given.
 */
import { homedir, setPriority } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { plan, run, type Options } from "./lib/local-copy";
import { staleness } from "./lib/local-copy-folders";

const DUMP_FLAGS = ["dump-container", "dump-user", "dump-db", "dump-recipient-file"] as const;

export async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      execute: { type: "boolean", default: false },
      check: { type: "boolean", default: false },
      keep: { type: "string", default: "7" },
      "max-age-hours": { type: "string", default: "30" },
      home: { type: "string" },
      "dump-container": { type: "string" },
      "dump-user": { type: "string" },
      "dump-db": { type: "string" },
      "dump-recipient-file": { type: "string" },
    },
  });
  const [destination] = positionals;
  if (!destination || positionals.length > 1) {
    console.error("usage: bun scripts/backup-local-copy.ts <destination> [--execute | --check]");
    return 2;
  }
  const dest = resolve(destination);

  if (values.check) {
    const reason = staleness(dest, Number(values["max-age-hours"]), new Date());
    console.log(reason ? `BACKUP MISSED: ${reason}` : "ok: a recent good copy exists");
    return reason ? 1 : 0;
  }

  const [container, user, database, recipientFile] = DUMP_FLAGS.map((flag) => values[flag]);
  const some = DUMP_FLAGS.some((flag) => values[flag] !== undefined);
  if (some && !(container && user && database && recipientFile)) {
    console.error(`the database step needs all of --${DUMP_FLAGS.join(", --")}`);
    return 2;
  }
  const options: Options = {
    home: resolve(values.home ?? homedir()),
    dest,
    keep: Number(values.keep),
    database:
      container && user && database && recipientFile
        ? { container, user, database, recipientFile: resolve(recipientFile) }
        : undefined,
    log: (line) => console.log(line),
  };

  // Other work on the Mac goes first. Child processes inherit this.
  setPriority(0, 10);
  const started = Date.now();
  const seconds = (): string => `${Math.round((Date.now() - started) / 1000)} s`;

  if (!values.execute) {
    console.log((await plan(options)).join("\n"));
    console.log(`\nDry run (${seconds()}). Nothing was written. Add --execute to make the copy.`);
    return 0;
  }

  const { status, folder } = await run(options);
  for (const note of status.notes) console.log(`note: ${note}`);
  for (const problem of status.problems) console.error(`PROBLEM: ${problem}`);
  console.log(["Left out:", ...status.leftOut.map((item) => `  ${item}`)].join("\n"));
  console.log(`${status.lastResult.toUpperCase()} (${seconds()}): ${folder ?? "no folder"}`);
  return status.lastResult === "good" ? 0 : 1;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(`FAILED: ${getLoggableErrorSummary(error)}`);
      process.exit(1);
    }
  );
}
