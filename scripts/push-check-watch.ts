#!/usr/bin/env bun
import { availableParallelism } from "node:os";
import { retirePushCheck } from "./check-push";
import type { TypeChecker } from "./merge-combination/checks";
import type { WatchSettings } from "./push-check/watch";

type Values = Partial<
  Record<
    "types" | "nice" | "base" | "poll-seconds" | "processes" | "max-load" | "patience-minutes",
    string
  >
>;

/** A number that a setting needs, or a refusal that names the option. */
function numberOf(values: Values, name: keyof Values, least: number): number {
  const value = Number(values[name]);
  if (values[name]?.trim() === "" || !Number.isFinite(value) || value < least) {
    throw new Error(`--${name} needs a number of at least ${least}, not "${values[name]}"`);
  }
  return value;
}

/** Parse settings from the historical trial without starting a watcher. */
export function readSettings(values: Values): {
  types: TypeChecker;
  niceness: number;
  settings: Omit<WatchSettings, "until">;
} {
  if (values.types !== "tsgo" && values.types !== "bun") {
    throw new Error("--types is tsgo (as CI) or bun (Bun's own checker with saved results)");
  }
  return {
    types: values.types,
    niceness: numberOf(values, "nice", 0),
    settings: {
      pollMs: numberOf(values, "poll-seconds", 1) * 1000,
      baseBranch: values.base ?? "main",
      limits: {
        cores: availableParallelism(),
        processes: Math.floor(numberOf(values, "processes", 1)),
        maxLoad: numberOf(values, "max-load", 0),
        patienceMs: numberOf(values, "patience-minutes", 0) * 60_000,
      },
    },
  };
}

if (import.meta.main) retirePushCheck();
