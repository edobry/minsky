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

export type WorkerRecordReading =
  | { kind: "none" }
  | { kind: "unreadable" }
  | { kind: "record"; record: WorkerRecord };

const HEADING = "## Cloud worker";
const NOT_YET = "not yet";
const IN_REVIEW_MARK = " · was IN-REVIEW";
const LINE =
  /^\s*[-*] Claude session (session_[A-Za-z0-9]+)\b.*? · machine (\S+) · workspace (\S+) · assigned (not yet|\S+) · reports before: (\d+)( · was IN-REVIEW)?\s*$/;

interface Section {
  /** The heading's line. */
  start: number;
  /** The first line behind the section. */
  end: number;
}

/** The sections of level 2 whose heading matches. A heading in a code block is none. */
function sections(lines: readonly string[], heading: RegExp): Section[] {
  const found: Section[] = [];
  let fence: string | undefined;
  let open: number | undefined;
  lines.forEach((line, index) => {
    const mark = /^\s*(```|~~~)/.exec(line)?.[1];
    if (mark) fence = fence === undefined ? mark : fence === mark ? undefined : fence;
    if (mark || fence !== undefined || !/^##? /.test(line)) return;
    if (open !== undefined) found.push({ start: open, end: index });
    open = heading.test(line.trimEnd()) ? index : undefined;
  });
  if (open !== undefined) found.push({ start: open, end: lines.length });
  return found;
}

const recordSection = (lines: readonly string[]) => sections(lines, /^## Cloud worker$/)[0];

function recordLineIndex(lines: readonly string[], { start, end }: Section): number | undefined {
  for (let index = start + 1; index < end; index++) {
    if (LINE.test(lines[index] ?? "")) return index;
  }
  return undefined;
}

function recordLine(record: WorkerRecord): string {
  const { sessionId, machine, workspaceId, assignedAt, reportsBefore, wasInReview } = record;
  return (
    `- Claude session ${sessionId} (${claudeSessionUrl(sessionId)}) · machine ${machine} · ` +
    `workspace ${workspaceId} · assigned ${assignedAt ?? NOT_YET} · ` +
    `reports before: ${reportsBefore}${wasInReview ? IN_REVIEW_MARK : ""}`
  );
}

export function readWorkerRecord(spec: string): WorkerRecordReading {
  const lines = spec.split("\n");
  const section = recordSection(lines);
  if (!section) return { kind: "none" };
  const index = recordLineIndex(lines, section);
  const match = index === undefined ? null : LINE.exec(lines[index] ?? "");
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

/** The text with this record: its line replaced, or a new section at the end. */
export function writeWorkerRecord(spec: string, record: WorkerRecord): string {
  const lines = spec.split("\n");
  const section = recordSection(lines);
  if (!section) {
    const gap = spec.endsWith("\n\n") ? "" : spec.endsWith("\n") ? "\n" : "\n\n";
    return `${spec}${gap}${HEADING}\n\n${recordLine(record)}\n`;
  }
  const index = recordLineIndex(lines, section);
  if (index === undefined) lines.splice(section.start + 1, 0, "", recordLine(record));
  else lines[index] = recordLine(record);
  return lines.join("\n");
}

/** Each `## Worker report` section with its heading, in the order of the text. */
export function workerReports(spec: string): string[] {
  const lines = spec.split("\n");
  return sections(lines, /^## Worker report\b/).map(({ start, end }) =>
    lines.slice(start, end).join("\n").trimEnd()
  );
}
