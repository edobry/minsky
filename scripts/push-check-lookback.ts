#!/usr/bin/env bun
/** Read saved timings only. The commands that collected them have retired. */
import { existsSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { retirePushCheck } from "./check-push";
import { defaultState } from "./push-check/commit";
import { renderTimes, type Measured } from "./push-check/lookback";

const MEASURED = "lookback-times.jsonl";

function readMeasured(state: string): Measured[] {
  const path = join(state, MEASURED);
  if (!existsSync(path)) return [];
  return String(readFileSync(path))
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
}

/** Only an unambiguous report request may read the archive. */
export function reportState(args: string[]): string | undefined {
  try {
    const { positionals, values } = parseArgs({
      args,
      allowPositionals: true,
      options: { state: { type: "string" } },
    });
    if (positionals.length === 1 && positionals[0] === "report") {
      return values.state ?? `${defaultState()}-lookback`;
    }
  } catch {
    // intentional-swallow: flags from old launchers also get the retirement message.
  }
  return undefined;
}

if (import.meta.main) {
  const state = reportState(process.argv.slice(2));
  if (state === undefined) retirePushCheck();
  else console.log(renderTimes(readMeasured(state), availableParallelism()));
}
