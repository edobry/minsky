/**
 * What a task's text remembers about its Claude cloud worker: one line under
 * `## Cloud worker`, and the worker's `## Worker report` sections.
 *
 * A stopgap until the workspace's own record has a place for it (mt#7089,
 * mt#6958). Then the line goes. If it cannot be read for two tasks within
 * 30 days, ask to bring mt#6958 forward.
 */

import { claudeSessionUrl } from "./claude-session";

export interface WorkerRecord {
  /** Claude's `session_...`. */
  sessionId: string;
  /** The machine's name on the private network. */
  machine: string;
  /** The task's workspace on the Mac. */
  workspaceId: string;
  /** When the last assignment was sent; absent while none was. */
  assignedAt?: string;
  /** How many reports the text held then. */
  reportsBefore: number;
  /** The task was IN-REVIEW already then, so IN-REVIEW is no news. */
  wasInReview: boolean;
}

export type WorkerState =
  | { kind: "starting"; workspaceId: string; startedAt: string }
  | { kind: "not-started"; workspaceId: string }
  | { kind: "record"; record: WorkerRecord };

export type WorkerRecordReading = { kind: "none" } | { kind: "unreadable" } | WorkerState;

const HEADING = "## Cloud worker";
const NOT_YET = "not yet";
const IN_REVIEW_MARK = " · was IN-REVIEW";
const OUR_LINE = /^\s*[-*] Claude session\b/;
const STARTING_LINE = /^\s*[-*] Claude session starting · workspace (\S+) · since (\S+)\s*$/;
const NOT_STARTED_LINE = /^\s*[-*] Claude session not started · workspace (\S+)\s*$/;
const SESSION_LINE =
  /^\s*[-*] Claude session (session_[A-Za-z0-9]+)\b.*? · machine (\S+) · workspace (\S+) · assigned (not yet|\S+) · reports before: (\d+)( · was IN-REVIEW)?\s*$/;

interface Section {
  /** The heading's line. */
  start: number;
  /** The first line behind the section. */
  end: number;
}

interface Fence {
  char: "`" | "~";
  length: number;
}

/** Tracks fenced code blocks: a fence closes only with the same char, >= length, and no suffix. */
function stepFence(
  line: string,
  fence: Fence | undefined
): { fence: Fence | undefined; isFence: boolean } {
  if (fence !== undefined) {
    const close = /^\s*(`{3,}|~{3,})\s*$/.exec(line)?.[1];
    if (close && close[0] === fence.char && close.length >= fence.length) {
      return { fence: undefined, isFence: true };
    }
    return { fence, isFence: false };
  }
  const open = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
  if (!open) return { fence: undefined, isFence: false };
  const [, mark = "", info = ""] = open;
  if (mark[0] === "`" && info.includes("`")) return { fence: undefined, isFence: false };
  return { fence: { char: mark[0] as "`" | "~", length: mark.length }, isFence: true };
}

/** The sections of level 2 whose heading matches. A heading in a code block is none. */
function sections(lines: readonly string[], heading: RegExp): Section[] {
  const found: Section[] = [];
  let fence: Fence | undefined;
  let open: number | undefined;
  lines.forEach((line, index) => {
    const stepped = stepFence(line, fence);
    fence = stepped.fence;
    if (stepped.isFence || fence !== undefined || !/^##? /.test(line)) return;
    if (open !== undefined) found.push({ start: open, end: index });
    open = heading.test(line.trimEnd()) ? index : undefined;
  });
  if (open !== undefined) found.push({ start: open, end: lines.length });
  return found;
}

function recordLineIndices(lines: readonly string[], { start, end }: Section): number[] {
  const indices: number[] = [];
  let fence: Fence | undefined;
  for (let index = start + 1; index < end; index++) {
    const line = lines[index] ?? "";
    const stepped = stepFence(line, fence);
    fence = stepped.fence;
    if (stepped.isFence || fence !== undefined) continue;
    if (OUR_LINE.test(line)) indices.push(index);
  }
  return indices;
}

function formatState(state: WorkerState): string {
  if (state.kind === "starting") {
    return `- Claude session starting · workspace ${state.workspaceId} · since ${state.startedAt}`;
  }
  if (state.kind === "not-started") {
    return `- Claude session not started · workspace ${state.workspaceId}`;
  }
  const { sessionId, machine, workspaceId, assignedAt, reportsBefore, wasInReview } = state.record;
  return (
    `- Claude session ${sessionId} (${claudeSessionUrl(sessionId)}) · machine ${machine} · ` +
    `workspace ${workspaceId} · assigned ${assignedAt ?? NOT_YET} · ` +
    `reports before: ${reportsBefore}${wasInReview ? IN_REVIEW_MARK : ""}`
  );
}

function parseLine(line: string): WorkerRecordReading {
  const starting = STARTING_LINE.exec(line);
  if (starting) {
    const [, workspaceId = "", startedAt = ""] = starting;
    return Number.isFinite(Date.parse(startedAt))
      ? { kind: "starting", workspaceId, startedAt }
      : { kind: "unreadable" };
  }
  const notStarted = NOT_STARTED_LINE.exec(line);
  if (notStarted) {
    return { kind: "not-started", workspaceId: notStarted[1] ?? "" };
  }
  const match = SESSION_LINE.exec(line);
  if (!match) return { kind: "unreadable" };
  const [, sessionId = "", machine = "", workspaceId = "", assigned = "", before, mark] = match;
  if (assigned !== NOT_YET && !Number.isFinite(Date.parse(assigned))) return { kind: "unreadable" };
  return {
    kind: "record",
    record: {
      sessionId,
      machine,
      workspaceId,
      assignedAt: assigned === NOT_YET ? undefined : assigned,
      reportsBefore: Number(before),
      wasInReview: mark !== undefined,
    },
  };
}

export function readWorkerRecord(spec: string): WorkerRecordReading {
  const lines = spec.split("\n");
  const [section, second] = sections(lines, /^## Cloud worker$/);
  if (!section) return { kind: "none" };
  if (second) return { kind: "unreadable" };
  const [index, another] = recordLineIndices(lines, section);
  if (index === undefined || another !== undefined) return { kind: "unreadable" };
  return parseLine(lines[index] ?? "");
}

/** The text with this state: its line replaced, or a new section at the end. */
export function writeWorkerRecord(spec: string, entry: WorkerRecord | WorkerState): string {
  const state: WorkerState = "kind" in entry ? entry : { kind: "record", record: entry };
  const formatted = formatState(state);
  const lines = spec.split("\n");
  const [section, second] = sections(lines, /^## Cloud worker$/);
  if (!section) {
    const gap = spec.endsWith("\n\n") ? "" : spec.endsWith("\n") ? "\n" : "\n\n";
    return `${spec}${gap}${HEADING}\n\n${formatted}\n`;
  }
  if (second) {
    throw new Error(`Multiple "${HEADING}" sections cannot be updated safely.`);
  }
  const [index, another] = recordLineIndices(lines, section);
  if (another !== undefined) {
    throw new Error(`Multiple worker lines under "${HEADING}" cannot be updated safely.`);
  }
  if (index === undefined) lines.splice(section.start + 1, 0, "", formatted);
  else lines[index] = formatted;
  return lines.join("\n");
}

/** Each `## Worker report` section with its heading, in the order of the text. */
export function workerReports(spec: string): string[] {
  const lines = spec.split("\n");
  return sections(lines, /^## Worker report\b/).map(({ start, end }) =>
    lines.slice(start, end).join("\n").trimEnd()
  );
}

function reportHeadingTime(report: string): number | undefined {
  const heading = report.split("\n", 1)[0] ?? "";
  const rest = heading.replace(/^## Worker report\b[\s,:\u2014-]*/u, "").trim();
  // Require a 4-digit year so numbered headings like `## Worker report 2` are not parsed as dates.
  if (!/\d{4}/.test(rest)) return undefined;
  const direct = Date.parse(rest);
  if (Number.isFinite(direct)) return direct;
  const iso =
    /\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}|\s*UTC)?)?/.exec(
      rest
    )?.[0];
  if (!iso) return undefined;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** The report with the latest time in its heading, or the last one when times cannot be read. */
export function latestWorkerReport(reports: readonly string[]): string | undefined {
  if (reports.length === 0) return undefined;
  const times = reports.map(reportHeadingTime);
  if (times.some((time) => time === undefined)) return reports.at(-1);
  let best = 0;
  for (let index = 1; index < times.length; index++) {
    if ((times[index] as number) >= (times[best] as number)) best = index;
  }
  return reports[best];
}
