/**
 * The text `minsky behaviors list` and `minsky behaviors status` print.
 */

import {
  BEHAVIORS_SOURCE_DIR,
  CLAUDE_SETTINGS,
  CODEX_HOOK_LIST,
  partFound,
  type Behavior,
  type BehaviorStatus,
  type PartStatus,
} from "@minsky/domain/rules/behaviors";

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
  "that entry in Codex is not checked.";

const LINT_NOTE = " (a lint rule; the Codex list names hooks only)";
const INDENT = " ".repeat(12);

const word = (found: boolean): string => (found ? "found" : "NOT FOUND");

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
      ].join("\n")
    )
    .join("\n\n");
}

export function renderStatus(statuses: readonly BehaviorStatus[]): string {
  if (statuses.length === 0) return noneFound(BEHAVIORS_SOURCE_DIR);
  const blocks = statuses.map((status) =>
    [
      `${status.name}: guidance ${word(partFound(status.guidance))}, ` +
        `check ${word(partFound(status.checks))}, tests ${word(partFound(status.tests))}`,
      ...status.guidance.map((part) => partLine("guidance", part)),
      ...status.checks.flatMap((check) => [
        partLine("check", check),
        check.claude === null
          ? `${INDENT}codex: ${check.codex}${LINT_NOTE}`
          : `${INDENT}claude: ${check.claude}, codex: ${check.codex}`,
      ]),
      ...status.tests.map((part) => partLine("tests", part)),
      ...(status.coverage ? [line("coverage", status.coverage)] : []),
    ].join("\n")
  );
  return [...blocks, STATUS_NOTE].join("\n\n");
}
