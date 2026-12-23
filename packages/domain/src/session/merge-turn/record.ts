/**
 * One line per merge turn, also for those that ended without a merge: how long it waited, whether
 * the combination needed a check, how long that took and what came out. Counting these lines says
 * what taking turns costs, and how many broken combinations never reached the base branch.
 *
 * `docs/merge-check.md` shows how to count them.
 */
import { appendFileSync, mkdirSync } from "fs";
import { dirname, join } from "path";
import { log } from "@minsky/shared/logger";
import { getMinskyStateDirWithOverride } from "@minsky/shared/paths";
import { getLoggableErrorSummary } from "../../errors/index";
import type { CheckFailure, Verdict } from "./combination-check";
import type { RefusalKind } from "./patience";

export interface MergeTurnRecord {
  at: string;
  repository: string;
  pullRequest: number;
  base?: string;
  baseSha?: string;
  headSha?: string;
  waitedMs: number;
  /**
   * `process-only`: there is no database, so other processes could merge at the same time. Absent
   * when the turn never came.
   */
  lock?: "database" | "process-only";
  /** The last check of the turn. Absent when the turn never came that far. */
  check?: {
    outcome: Verdict["outcome"];
    why?: string;
    durationMs: number;
    failures?: Pick<CheckFailure, "check" | "what">[];
    notes?: string[];
  };
  /** 2 when the base moved during the first check. */
  rounds: number;
  /** From having the turn to giving it back, the merge included. */
  heldMs: number;
  /** `error` is a merge call that failed, for example in GitHub. */
  outcome: "merged" | RefusalKind | "error";
}

export type WriteRecord = (record: MergeTurnRecord) => void;

export function mergeTurnRecordPath(): string {
  return join(getMinskyStateDirWithOverride(), "merge-turns.jsonl");
}

/** Never throws: the merge has been decided, and a full disk must not turn that around. */
export const writeRecord: WriteRecord = (record) => {
  try {
    const path = mergeTurnRecordPath();
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${JSON.stringify(record)}\n`);
  } catch (error) {
    log.warn("merge turn: could not write its record", { error: getLoggableErrorSummary(error) });
  }
};
