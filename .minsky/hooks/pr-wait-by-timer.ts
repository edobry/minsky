#!/usr/bin/env bun
// PostToolUse observer: a wait for a pull request done with a timer (mt#6293).
//
// Two shapes, both read from tool-call state and never from message wording:
//   - a Bash `sleep` of 60 seconds or longer, in a turn that (or whose previous turn) holds a
//     pull request step by this conversation or its workers;
//   - a review wait called with a timeout under 60 seconds that ended in a timeout: a poll.
//
// Records each and tells the agent, once per turn. It never refuses.
//
// Not seen: a worker that runs as a separate chat, not as a subagent of this one.

import { readInput, writeOutput, isSubagentContext } from "./types";
import type { ToolHookInput } from "./types";
import {
  parseTranscript,
  resolveTranscriptCandidates,
  resolveWriterTranscriptLines,
  findRealPromptIndices,
  findToolCallsWithResults,
  readLogTailText,
  sessionHasLoggedKey,
} from "./transcript";
import type { TranscriptLine } from "./transcript";
import { calibrationLogPath, logCalibrationRecord } from "./dispatcher";
import { recordFireLogEntry } from "./fire-log";
import { splitPipeline, splitStatements } from "./command-shape";

export const GUARD_NAME = "pr-wait-by-timer";

/** At or above this a `sleep` is a wait; below it a review timeout is a poll. */
export const WAIT_FLOOR_SECONDS = 60;

const DRIVE_TOOL = "session_pr_drive";
const WAIT_TOOLS = ["session_pr_wait-for-review", "session_pr_wait_for_review"];
const MERGE_TOOL = "session_pr_merge";
const PR_STEP_TOOLS = [
  DRIVE_TOOL,
  ...WAIT_TOOLS,
  "session_commit",
  "git_push",
  "session_pr_create",
  "session_update",
];

const UNIT_SECONDS: Record<string, number> = { "": 1, s: 1, m: 60, h: 3600, d: 86400 };
/** Words that can stand before a command inside a loop, a conditional or a group. */
const LEADING_WORD = /^(?:do|then|else|while|until|if|time|!|\{|\(|[A-Za-z_][A-Za-z0-9_]*=\S*)$/;

export interface Sleep {
  seconds: number;
  /** The call as the command writes it, such as `sleep 2m`. */
  written: string;
}

/** The longest single `sleep` the command runs, or undefined when it runs none. */
export function longestSleep(command: string): Sleep | undefined {
  let longest: Sleep | undefined;
  for (const statement of splitStatements(command)) {
    for (const stage of splitPipeline(statement)) {
      const words = stage
        .trim()
        .replace(/^[({\s]+/, "")
        .split(/\s+/);
      while (words.length > 0 && LEADING_WORD.test(words[0] ?? "")) words.shift();
      if (words[0] !== "sleep" && words[0] !== "/bin/sleep") continue;

      let seconds: number | undefined;
      // Declared: the test above narrows `words[0]`, and the array would take that type.
      const written: string[] = [words[0]];
      for (const word of words.slice(1)) {
        const match = /^(\d+(?:\.\d+)?)([smhd]?)\)?$/.exec(word);
        if (!match) break;
        seconds = (seconds ?? 0) + Number(match[1]) * (UNIT_SECONDS[match[2] ?? ""] ?? 1);
        written.push(word.replace(/\)$/, ""));
      }
      if (seconds !== undefined && seconds >= (longest?.seconds ?? 0)) {
        longest = { seconds, written: written.join(" ") };
      }
    }
  }
  return longest;
}

function isTool(name: string, tool: string): boolean {
  return name.startsWith("mcp__") && name.endsWith(`__${tool}`);
}

function parsedResult(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    // intentional-swallow: a refusal is prose, not JSON, and reads as "did not succeed"
    return {};
  }
}

interface PrStep {
  at: number;
  /** A merge that went through, or the watch that follows one. */
  merged: boolean;
}

/** Whether the call happened: a refused or failed commit or push gives nothing to wait for. */
function tookPlace(name: string, result: Record<string, unknown>): boolean {
  if (isTool(name, "session_commit") || isTool(name, "git_push")) {
    return (
      result["pushed"] === true ||
      result["pushUnconfirmed"] === true ||
      result["pushState"] === "in-flight" ||
      result["pushState"] === "unknown"
    );
  }
  if (isTool(name, "session_pr_create") || isTool(name, "session_update")) {
    return result["success"] === true;
  }
  return true;
}

function prStepsIn(lines: TranscriptLine[], since: number): PrStep[] {
  const steps: PrStep[] = [];
  for (const call of findToolCallsWithResults(lines)) {
    const at = Date.parse(String(lines[call.index]?.timestamp ?? ""));
    if (Number.isNaN(at) || at < since) continue;
    const input = (call.input ?? {}) as Record<string, unknown>;
    if (isTool(call.toolName, MERGE_TOOL)) {
      steps.push({ at, merged: parsedResult(call.resultText ?? "")["success"] === true });
    } else if (
      PR_STEP_TOOLS.some((tool) => isTool(call.toolName, tool)) &&
      tookPlace(call.toolName, parsedResult(call.resultText ?? ""))
    ) {
      steps.push({ at, merged: input["postMerge"] === true });
    } else if (isTool(call.toolName, "session_pr_checks") && input["wait"] === true) {
      steps.push({ at, merged: false });
    }
  }
  return steps;
}

export interface RunDeps {
  env?: Record<string, string | undefined>;
  parseTranscriptFn?: (path: string) => TranscriptLine[];
  candidatesFn?: (path: string, agentId?: string) => string[];
  readLogFn?: () => string | undefined;
  writeRecordFn?: (row: Record<string, unknown>) => void;
}

export interface Finding {
  kind: "long-sleep" | "short-review-timeout";
  seconds: number;
  evidence: string;
}

function shortReviewTimeout(input: ToolHookInput): Finding | null {
  const isDrive = isTool(input.tool_name, DRIVE_TOOL);
  if (!isDrive && !WAIT_TOOLS.some((tool) => isTool(input.tool_name, tool))) return null;

  const param = isDrive ? "reviewTimeoutSeconds" : "timeoutSeconds";
  const seconds = input.tool_input?.[param];
  if (typeof seconds !== "number" || seconds >= WAIT_FLOOR_SECONDS) return null;

  const result = (input.tool_result ?? {}) as Record<string, unknown>;
  const timedOut = isDrive
    ? result["state"] === "REVIEW_TIMEOUT"
    : result["matched"] === false && !result["notFinished"] && result["state"] !== "NOT_FINISHED";
  if (!timedOut) return null;

  const tool = input.tool_name.split("__").pop() ?? input.tool_name;
  return { kind: "short-review-timeout", seconds, evidence: `${tool} ${param}: ${seconds}` };
}

interface Turn {
  key: string;
  /** When the previous turn began. */
  since: number;
}

function turnOf(lines: TranscriptLine[]): Turn {
  const prompts = findRealPromptIndices(lines);
  const current = lines[prompts[prompts.length - 1] ?? 0];
  const previous = lines[prompts[prompts.length - 2] ?? 0];
  const since = Date.parse(String(previous?.timestamp ?? ""));
  return {
    key: String(current?.uuid ?? current?.timestamp ?? prompts.length),
    since: prompts.length >= 2 && !Number.isNaN(since) ? since : 0,
  };
}

/** One directive and one legitimate case for each of the two shapes. */
const SHAPES = {
  "long-sleep": {
    what: "waited on a pull request with a fixed sleep",
    directive:
      "Wait with the tool for what you are waiting on: a review with `session_pr_drive` or " +
      "`session_pr_wait-for-review`, checks with `session_pr_checks` and `wait: true`, a " +
      "deploy with `deployment_wait-for-latest`.",
    stands: "A sleep for something that has no wait tool stands.",
  },
  "short-review-timeout": {
    what: "polled for a review with a timeout too short to wait",
    directive:
      "Wait with `session_pr_drive` or `session_pr_wait-for-review` at its default timeout.",
    stands: "One short call to re-read the state before reporting reviewer silence stands.",
  },
} as const;

function advisory(finding: Finding, inWorker: boolean): string {
  const shape = SHAPES[finding.kind];
  // A worker that ends its turn ends its run, so it is never offered the background form.
  const otherwise = inWorker
    ? "If waiting is not your job, report the pull request and stop."
    : "Use one wait, not two. Do not end the turn, unless you supervise other work and must " +
      "stay free: then run `minsky session pr drive --task '<id>' --review-timeout-seconds " +
      "1800 --checks-timeout-seconds 1800` with Bash run_in_background:true instead.";
  return (
    `[${GUARD_NAME}] This turn ${shape.what}: \`${finding.evidence}\`. ` +
    `${shape.directive} ${otherwise} ${shape.stands}`
  );
}

/** The advisory to inject, or null. Records what it finds. */
export function run(input: ToolHookInput, deps: RunDeps = {}): string | null {
  const env = deps.env ?? process.env;
  const overrides = (env["MINSKY_HOOK_OVERRIDE"] ?? "").split(",").map((s) => s.trim());
  if (overrides.includes(GUARD_NAME) || overrides.includes("all")) return null;

  let finding = shortReviewTimeout(input);
  let sleep: Sleep | undefined;
  if (!finding) {
    if (input.tool_name !== "Bash") return null;
    const command = input.tool_input?.["command"];
    if (typeof command !== "string") return null;
    sleep = longestSleep(command);
    if (!sleep || sleep.seconds < WAIT_FLOOR_SECONDS) return null;
  }
  if (!input.transcript_path) return null;

  const parse = deps.parseTranscriptFn ?? parseTranscript;
  const candidates = (deps.candidatesFn ?? resolveTranscriptCandidates)(
    input.transcript_path,
    input.agent_id
  );
  const inWorker = isSubagentContext(input);
  const lines = resolveWriterTranscriptLines(
    input.agent_id,
    candidates,
    inWorker ? [] : parse(input.transcript_path),
    parse
  ).lines;
  const turn = turnOf(lines);

  if (!finding && sleep) {
    const workers = inWorker ? [] : candidates.filter((path) => path.includes("/subagents/"));
    const steps = [
      ...prStepsIn(lines, turn.since),
      ...workers.flatMap((path) => prStepsIn(parse(path), turn.since)),
    ].sort((a, b) => a.at - b.at);
    const latest = steps[steps.length - 1];
    // Nothing to wait for, or the last thing done was a merge: the sleep precedes a server check.
    if (!latest || latest.merged) return null;
    finding = { kind: "long-sleep", seconds: sleep.seconds, evidence: sleep.written };
  }
  if (!finding) return null;

  const sessionId = input.session_id ?? "";
  const turnKey = input.agent_id ? `${input.agent_id}:${turn.key}` : turn.key;
  const log = deps.readLogFn
    ? deps.readLogFn()
    : readLogTailText(calibrationLogPath(GUARD_NAME, { fallbackCwd: input.cwd }));
  if (log && sessionHasLoggedKey(log, sessionId, "turnKey", turnKey)) return null;

  const row = {
    timestamp: new Date().toISOString(),
    session_id: sessionId,
    guardName: GUARD_NAME,
    turnKey,
    kind: finding.kind,
    seconds: finding.seconds,
    toolName: input.tool_name,
    phrase: finding.kind,
  };
  if (deps.writeRecordFn) deps.writeRecordFn(row);
  else logCalibrationRecord(GUARD_NAME, row, { fallbackCwd: input.cwd });

  return advisory(finding, inWorker);
}

async function main(): Promise<void> {
  // Malformed stdin rejects here; there is then no call to record a fire against.
  const input = (await readInput()) as ToolHookInput;
  const startedAt = Date.now();
  let told: string | null = null;
  let crashed = false;
  try {
    told = run(input);
  } catch (err) {
    crashed = true;
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[${GUARD_NAME}] ${message}\n`);
  }
  recordFireLogEntry({
    guardName: GUARD_NAME,
    event: "PostToolUse",
    decision: told ? "warn" : "allow",
    guardOutcome: crashed ? "crashed" : "decided",
    durationMs: Date.now() - startedAt,
    toolName: input.tool_name,
    sessionId: input.session_id,
  });
  writeOutput(
    told ? { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: told } } : {}
  );
}

if (import.meta.main) {
  void main();
}
