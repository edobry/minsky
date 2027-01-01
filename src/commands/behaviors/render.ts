/**
 * The text `minsky behaviors list` and `minsky behaviors status` print.
 */

import {
  BEHAVIORS_SOURCE_DIR,
  CLAUDE_SETTINGS,
  CODEX_HOOK_LIST,
  partFound,
  type Behavior,
  type BehaviorCheckStatus,
  type BehaviorStatus,
  type PartStatus,
} from "@minsky/domain/rules/behaviors";
import type { MeasuredResult } from "@minsky/domain/rules/behaviors-measures";

/** What is said when a folder holds no behavior file. Names the folder that was looked in. */
export const noneFound = (folder: string): string =>
  `No behavior files found in ${folder}. ` +
  "They are kept in Minsky's own repository; a project that uses Minsky has none. " +
  "Start the command in the top folder of the project, or pass --repo.";

const STATUS_NOTE =
  "Found: the file is there and, for a rule, holds the quoted sentence once. " +
  `Registered: ${CLAUDE_SETTINGS} holds the hook on the event it needs, and hooks are not ` +
  "switched off there. " +
  `Listed: ${CODEX_HOOK_LIST} holds the hook on that event; whether a person has approved ` +
  "that entry in Codex is not checked. " +
  "For a guard of a guard dispatcher, the file holds the dispatcher and the dispatcher's " +
  "table, in the same hook folder, names the guard on that event. " +
  "Pre-commit, registered: the pipeline file gives a step that name; that git is set up to " +
  "start the pipeline is not checked. " +
  "Scenario, found: the benchmark's list has the name and quotes one of the file's rule " +
  "sentences. Measured: results written in the file, printed as they are.";

const LINT_NOTE = " (a lint rule; the Codex list names hooks only)";
const STEP_NOTE = " (a step of the git pre-commit pipeline; no client's hook list names it)";
const INDENT = " ".repeat(12);

/** Where the check is registered: in the pipeline for a step, per client for the rest. */
function clientLine(check: BehaviorCheckStatus): string {
  if (check.preCommit !== null) return `${INDENT}pre-commit: ${check.preCommit}${STEP_NOTE}`;
  if (check.claude === null) return `${INDENT}codex: ${check.codex}${LINT_NOTE}`;
  const states = `${INDENT}claude: ${check.claude}, codex: ${check.codex}`;
  // "table not found" is no answer about the guard: say which file and which command.
  return check.notLooked === undefined ? states : `${states}\n${INDENT}${check.notLooked}`;
}

const word = (found: boolean): string => (found ? "found" : "NOT FOUND");

/** An empty part is "none" where a behavior may lack it, and missing where it may not. */
const summary = (parts: readonly PartStatus[], needed: boolean): string =>
  parts.length === 0 && !needed ? "none" : word(partFound(parts));

const measuredLine = (result: MeasuredResult): string =>
  line(
    "measured",
    `${result.date}  ${result.client} ${result.model}, guide ${result.guide}: ` +
      `${result.passed}/${result.total} (${result.counted})`
  );

const line = (part: string, rest: string): string => `  ${part.padEnd(9)} ${rest}`;

function partLine(part: string, status: PartStatus): string {
  const head = line(part, `${word(status.found).padEnd(9)} ${status.label}  ${status.file}`);
  return status.found ? head : `${head}\n${INDENT}${status.detail}`;
}

export function renderList(behaviors: readonly Behavior[]): string {
  if (behaviors.length === 0) return noneFound(BEHAVIORS_SOURCE_DIR);
  return behaviors
    .map((behavior) =>
      [
        `${behavior.name}  (${behavior.location})`,
        `  ${behavior.description}`,
        ...behavior.guidance.map((pointer) =>
          line("guidance", `${pointer.kind} ${pointer.name}  ${pointer.file}`)
        ),
        ...behavior.checks.map((check) => {
          const kinds = check.fileKinds ? `  [${check.fileKinds.join(", ")}]` : "";
          return line("check", `${check.kind} ${check.entry}  ${check.file}${kinds}`);
        }),
        ...behavior.tests.map((file) => line("tests", file)),
        ...(behavior.coverage ? [line("coverage", behavior.coverage)] : []),
        ...(behavior.scenarios ?? []).map((name) => line("scenario", name)),
        ...(behavior.measured ?? []).map(measuredLine),
      ].join("\n")
    )
    .join("\n\n");
}

export function renderStatus(statuses: readonly BehaviorStatus[]): string {
  if (statuses.length === 0) return noneFound(BEHAVIORS_SOURCE_DIR);
  const blocks = statuses.map((status) => {
    // A check needs tests; a behavior without a check needs a scenario.
    const advice = status.checks.length === 0;
    const scenario =
      status.scenarios.length === 0 && !advice
        ? ""
        : `, scenario ${summary(status.scenarios, advice)}`;
    return [
      `${status.name}: guidance ${word(partFound(status.guidance))}, ` +
        `check ${summary(status.checks, false)}, ` +
        `tests ${summary(status.tests, !advice)}${scenario}`,
      ...status.guidance.map((part) => partLine("guidance", part)),
      ...status.checks.flatMap((check) => [partLine("check", check), clientLine(check)]),
      ...status.tests.map((part) => partLine("tests", part)),
      ...(status.coverage ? [line("coverage", status.coverage)] : []),
      ...status.scenarios.map((part) => partLine("scenario", part)),
      ...status.measured.map(measuredLine),
    ].join("\n");
  });
  return [...blocks, STATUS_NOTE].join("\n\n");
}
