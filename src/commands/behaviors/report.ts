/**
 * What `minsky behaviors list` and `status` print, and the exit code they give.
 *
 * Kept apart from the command so that the exit code can be tested without
 * starting a process.
 */

import { join } from "path";
import {
  BEHAVIORS_SOURCE_DIR,
  allPartsFound,
  couldNotLook,
  loadBehaviors,
  resolveBehavior,
  type Behavior,
  type BehaviorFiles,
} from "@minsky/domain/rules/behaviors";
import { getErrorMessage } from "@minsky/domain/schemas/error";
import { noneFound, renderList, renderStatus } from "./render";

export type ReportKind = "list" | "status";

export interface BehaviorsReport {
  text: string;
  exitCode: 0 | 1;
  /** True when the text says why nothing could be reported, not a report. */
  isError: boolean;
}

const asJson = (value: unknown): string => JSON.stringify(value, null, 2);

const failure = (text: string): BehaviorsReport => ({ text, exitCode: 1, isError: true });

/**
 * `root` is the project folder the files were read from; it is used only to name
 * the folder that was looked in. Finding no behavior file is a failure: a mistyped
 * folder must not read as "every pointer resolves".
 */
export function behaviorsReport(
  kind: ReportKind,
  root: string,
  files: BehaviorFiles,
  json: boolean
): BehaviorsReport {
  let behaviors: Behavior[];
  try {
    behaviors = loadBehaviors(files);
  } catch (error) {
    // The loader's message names the file and what is wrong with it.
    return failure(`Cannot load the behavior files. ${getErrorMessage(error)}`);
  }
  if (behaviors.length === 0) return failure(noneFound(join(root, BEHAVIORS_SOURCE_DIR)));
  if (kind === "list") {
    return { text: json ? asJson(behaviors) : renderList(behaviors), exitCode: 0, isError: false };
  }
  const statuses = behaviors.map((behavior) => resolveBehavior(behavior, files));
  return {
    text: json ? asJson(statuses) : renderStatus(statuses),
    // A registration that could not be looked up exits 1, as the other "could not look" states
    // of this command do (behavior files that cannot be loaded, a folder that holds none).
    exitCode: statuses.every(allPartsFound) && !statuses.some(couldNotLook) ? 0 : 1,
    isError: false,
  };
}
