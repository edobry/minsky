/** What the quick check prints: a line for what happens while it runs, and the result at its end. */
import type { CommitCheck } from "./commit";
import type { CheckEvent } from "./run";
import type { FirstVerdict } from "./steps";

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

/**
 * Exit codes. For a whole check: 0 passed, 1 something fails, 2 no result. With `--first-only`
 * never 0 or 1, because nothing after step 1 ran: 3 when the first verdict is a pass, 4 when it is
 * a fail.
 */
export function exitCode(check: Pick<CommitCheck, "verdict" | "first" | "firstOnly">): number {
  if (!check.firstOnly) return { pass: 0, fail: 1, "no-result": 2 }[check.verdict];
  return { pass: 3, fail: 4, "no-result": 2 }[check.first?.verdict ?? "no-result"];
}

function firstFound({ verdict, failed, problem }: FirstVerdict): string {
  if (verdict === "no-result") return `no result: ${problem ?? ""}`;
  if (verdict === "pass") return "pass";
  const named = failed.map(({ check, file }) => `${check} ${file}`).join(", ");
  return `fail: ${named}`;
}

const files = (count: number): string => `${count} test ${count === 1 ? "file" : "files"}`;

/** One line for something that happened while the check runs. */
export function sayEvent(event: CheckEvent): string {
  if (event.kind === "failure") {
    const { step, zone, file, test, ms } = event;
    return `failed in step ${step} after ${seconds(ms)} (${zone}): ${file}: ${test}`;
  }
  const { first, left, everything } = event;
  const from = `${files(first.testFiles)} of step 1, types, lint, format`;
  const doubt =
    everything.length > 0
      ? " Every test runs, so the selection is in doubt and this says little."
      : "";
  const none =
    first.testFiles === 0
      ? " No test loads what changed, so this is from the type checks, lint and format alone."
      : "";
  const unsure =
    first.verdict === "fail" && left > 0
      ? " A failing test runs again alone, and what fails is compared with the base."
      : "";
  const then =
    left > 0
      ? ` ${files(left)} ${left === 1 ? "runs" : "run"} now for the final verdict.`
      : " Nothing ran after it.";
  const said = `first verdict after ${seconds(first.ms)}: ${firstFound(first)} (${from}).`;
  return `${said}${none}${doubt}${unsure}${then}`;
}

/** The result of a check, with the time of each part. `totalMs`: from its start to its end. */
export function describe(check: CommitCheck, totalMs?: number): string {
  const { selection, parts, failures, notes, first } = check;
  const tests = `${selection.tests.length} test files`;
  const why =
    selection.everything.length > 0
      ? `every test, because ${selection.everything.join("; ")}`
      : `${tests}: ${selection.reached} reach the change, ${selection.always} run always`;
  const after = totalMs === undefined ? "" : ` after ${seconds(totalMs)}`;
  const head = check.head.slice(0, 9);
  return [
    check.firstOnly
      ? `first verdict only for ${head}: ${first?.verdict ?? "no-result"}${after}. The other tests did not run.`
      : `${check.verdict} for ${head}${after}`,
    ...(check.problem === undefined ? [] : [`  no result: ${check.problem}`]),
    ...(check.firstOnly ? (first?.failed ?? []) : []).map(
      ({ check: name, file, details }) => `  ${name} ${file}: ${details[0] ?? ""}`
    ),
    ...failures.map(({ check: name, file, details, step }) => {
      const late = step === 2 ? " (found in step 2 only)" : "";
      return `  ${name} ${file}: ${details[0] ?? ""}${late}`;
    }),
    ...notes.map((note) => `  note: ${note}`),
    ...(first === undefined || check.firstOnly
      ? []
      : [`  first verdict: ${first.verdict} after ${seconds(first.ms)}`]),
    `  ${why}; lint ${selection.lint}, format ${selection.format} files`,
    ...parts.map(({ part, ms, busyMs, programs }) => {
      const sideBySide = programs > 1 ? ` (${programs} programs, ${seconds(busyMs)} together)` : "";
      return `  ${seconds(ms).padStart(8)}  ${part}${sideBySide}`;
    }),
  ].join("\n");
}
