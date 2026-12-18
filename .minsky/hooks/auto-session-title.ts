#!/usr/bin/env bun
// UserPromptSubmit hook: consume a session-label file dropped by another
// tool (e.g. session_start) and set the session's display title.
//
// **Title rule (mt#5289).** A conversation is titled by this relay at most
// once, and only from a label file naming exactly one distinct task. Before
// mt#5289 every `session_start` overwrote the label and every next prompt
// re-titled the conversation, so an orchestrator dispatching subagents was
// renamed to each dispatched task in turn (one transcript recorded nine
// renames). `post-session-start.ts` now appends one line per started task and
// writes nothing for a subagent; this hook records an applied marker per
// conversation and discards later labels. The residual, accepted: a
// conversation whose FIRST labelling turn starts one workspace still takes that
// task's title, since nothing marks a task as "handed off" rather than "own".
//
// It also keeps a title the conversation already has (mt#5347), except the
// Claude desktop app's provisional title — the first prompt's leading words —
// which it replaces. See `hasDeliberateTitle`.
//
// **Generated titles (mt#5415).** The cockpit's conversation-title sweeper
// appends `{"conversationTitle": ...}` lines for conversations that never
// started a workspace. A task label in the same file wins. A generated title is
// applied verbatim, never over a task title or a rename, never to a conversation
// whose transcript shows `session_start` for two or more distinct tasks (the
// mt#5289 orchestrator rule), and it records a separate marker holding the
// title, so a later generated or task title can still replace it.
//
// @see .minsky/hooks/registry.ts — ADR-028 Phase 2b (mt#2687): `run()` below
//      is the dispatcher-compatible entry point invoked in-process by
//      `./dispatch-userpromptsubmit.ts`. The CLI entrypoint is gated on
//      `import.meta.main` (mt#2835): an ungated `main()` re-read the
//      dispatcher's already-drained stdin on dynamic import and killed the
//      whole dispatch loop. This guard's output is the one exception to the
//      family's `additionalContext` shape — a scalar `sessionTitle` (see
//      `GuardOutcome.sessionTitle` in `./registry.ts`).
// @see src/cockpit/harness-session-label.ts — a second writer of the label
//      file (single-object form); its drift test pins the path prefix and the
//      title template literals in this file.
import { readInput, writeOutput } from "./types";
import type { ClaudeHookInput, HookOutput } from "./types";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "fs";
import type { DispatchContext, GuardOutcome } from "./registry";

export interface SessionLabel {
  taskId: string;
  title: string;
}

export function sessionLabelPath(sessionId: string): string {
  return `/tmp/claude-session-label-${sessionId}.json`;
}

/** Marker recording that this conversation has already been titled by the relay. */
export function titleAppliedMarkerPath(sessionId: string): string {
  return `/tmp/claude-session-title-applied-${sessionId}`;
}

/** Marker holding the last generated title applied to this conversation (mt#5415). */
export function generatedTitleMarkerPath(sessionId: string): string {
  return `/tmp/claude-session-title-generated-${sessionId}`;
}

export interface ParsedLabelFile {
  taskLabels: SessionLabel[];
  /** `conversationTitle` values, in file order. */
  generatedTitles: string[];
}

/** Parse every line of a label file; lines of neither shape are skipped. */
export function parseLabelFile(contents: string): ParsedLabelFile {
  const taskLabels: SessionLabel[] = [];
  const generatedTitles: string[] = [];
  for (const line of contents.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // intentional-swallow: an unparseable line is not a label; the others still count
      continue;
    }
    // `null`, a number or an array parses but is not a label.
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
    const data = parsed as Partial<SessionLabel> & { conversationTitle?: unknown };
    if (typeof data.taskId === "string" && typeof data.title === "string") {
      taskLabels.push({ taskId: data.taskId, title: data.title });
    } else if (typeof data.conversationTitle === "string" && data.conversationTitle.trim()) {
      generatedTitles.push(data.conversationTitle.trim());
    }
  }
  return { taskLabels, generatedTitles };
}

/**
 * The single label a label file names, or null.
 *
 * The file holds one JSON object per line (`post-session-start.ts` appends);
 * a file holding one object — the cockpit writer's form — is one line. Returns
 * null when no line parses into a label, or when the parsed labels name more
 * than one distinct task: a turn that started several workspaces is
 * orchestrating, and none of those tasks is the conversation's own.
 */
export function selectSessionLabel(contents: string): SessionLabel | null {
  return selectTaskLabel(parseLabelFile(contents).taskLabels);
}

function selectTaskLabel(labels: SessionLabel[]): SessionLabel | null {
  const first = labels[0];
  if (!first) return null;
  const distinctTasks = new Set(labels.map((l) => l.taskId));
  return distinctTasks.size === 1 ? first : null;
}

export interface TranscriptTitleState {
  /** The last `custom-title` record's title — what the harness currently shows. */
  currentTitle: string | null;
  /** The first user prompt's text, skipping harness meta records. */
  firstPrompt: string | null;
}

function promptText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const first = content[0] as { type?: unknown; text?: unknown } | undefined;
    if (first?.type === "text" && typeof first.text === "string") return first.text;
  }
  return null;
}

/** Cheap prefilter for a user record, tolerant of whitespace in the JSON. */
const USER_RECORD_PATTERN = /"type"\s*:\s*"user"/;

/** Extract the current harness title and the first prompt from transcript JSONL. */
export function readTranscriptTitleState(contents: string): TranscriptTitleState {
  let currentTitle: string | null = null;
  let firstPrompt: string | null = null;
  for (const line of contents.split("\n")) {
    const isTitle = line.includes('"custom-title"');
    const isFirstPrompt = firstPrompt === null && USER_RECORD_PATTERN.test(line);
    if (!isTitle && !isFirstPrompt) continue;
    let record: {
      type?: unknown;
      isMeta?: unknown;
      customTitle?: unknown;
      message?: { content?: unknown };
    };
    try {
      record = JSON.parse(line) as typeof record;
    } catch {
      continue;
    }
    if (record.type === "custom-title" && typeof record.customTitle === "string") {
      currentTitle = record.customTitle;
    } else if (record.type === "user" && firstPrompt === null && record.isMeta !== true) {
      firstPrompt = promptText(record.message?.content);
    }
  }
  return { currentTitle, firstPrompt };
}

/** Cheap prefilter for a line that may carry a `session_start` tool call. */
const SESSION_START_TOOL_PATTERN = /(^|__)session_start$/;

/**
 * Distinct task ids this conversation passed to `session_start` (mt#5415).
 * Read from the transcript so it also covers turns whose label file was
 * consumed before generated titles existed.
 */
export function readStartedTaskIds(contents: string): Set<string> {
  const taskIds = new Set<string>();
  for (const line of contents.split("\n")) {
    if (!line.includes("session_start") || !line.includes("tool_use")) continue;
    let record: { type?: unknown; message?: { content?: unknown } };
    try {
      record = JSON.parse(line) as typeof record;
    } catch {
      continue;
    }
    if (record.type !== "assistant" || !Array.isArray(record.message?.content)) continue;
    for (const block of record.message.content as Array<Record<string, unknown>>) {
      if (block?.type !== "tool_use" || typeof block.name !== "string") continue;
      if (!SESSION_START_TOOL_PATTERN.test(block.name)) continue;
      const input = block.input as { task?: unknown; taskId?: unknown } | undefined;
      const taskId = input?.task ?? input?.taskId;
      if (typeof taskId === "string" && taskId.trim()) taskIds.add(taskId.trim());
    }
  }
  return taskIds;
}

/**
 * Whether the conversation already carries a title the relay must not replace
 * (mt#5347).
 *
 * The Claude desktop app writes the leading words of the first prompt as a
 * provisional `custom-title` when a conversation starts ("mt#5326", "do
 * mt#2842") — a placeholder, so it is replaceable. Any other current title
 * (a rename, a title from an earlier relay) is kept. If the app's placeholder
 * ever stops being a prefix of the first prompt, this answers "deliberate" and
 * keeps it: it fails toward not renaming.
 */
export function hasDeliberateTitle(
  state: TranscriptTitleState,
  generatedTitle: string | null = null
): boolean {
  const title = state.currentTitle?.trim();
  if (!title) return false;
  // A title this relay generated earlier is replaceable (mt#5415).
  if (generatedTitle !== null && title === generatedTitle.trim()) return false;
  const prompt = state.firstPrompt?.trim();
  return !(prompt && prompt.startsWith(title));
}

function readTranscript(transcriptPath: string | undefined): string | null {
  if (!transcriptPath) return null;
  try {
    return readFileSync(transcriptPath, "utf8");
  } catch {
    // intentional-swallow: an unreadable transcript gives no evidence of a title; titling proceeds as before mt#5347
    return null;
  }
}

function readGeneratedMarker(path: string): string | null {
  try {
    return readFileSync(path, "utf8").trim() || null;
  } catch {
    // intentional-swallow: no marker means no generated title has been applied
    return null;
  }
}

function removeQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // intentional-swallow: the file may already be gone; consumption is best-effort cleanup
  }
}

export interface SessionTitlePaths {
  label: string;
  marker: string;
  /** Generated-title marker; defaults to {@link generatedTitleMarkerPath}. */
  generatedMarker?: string;
  /** The conversation's transcript JSONL (`transcript_path`), read for its current title. */
  transcript?: string;
  /** Test seam: runs after the label is claimed and before it is read. */
  onClaimed?: () => void;
}

function defaultPaths(sessionId: string): SessionTitlePaths {
  return { label: sessionLabelPath(sessionId), marker: titleAppliedMarkerPath(sessionId) };
}

/**
 * Consume this conversation's label file and return the title to apply, or
 * null. Shared by the dispatcher entry point and the CLI entrypoint.
 *
 * The label is RENAMED to a private path before it is read, so a
 * `session_start` appending concurrently either lands in the batch read here
 * or creates a fresh file for the next prompt — never into a file deleted
 * unread. The marker is created exclusively (`wx`) and a title is returned only
 * when this call created it, so a marker that cannot be written yields no title
 * rather than a title with no at-most-once record behind it.
 */
export function consumeSessionTitle(
  sessionId: string,
  paths: SessionTitlePaths = defaultPaths(sessionId)
): string | null {
  if (!existsSync(paths.label)) return null;

  const claimed = `${paths.label}.consuming-${process.pid}`;
  try {
    renameSync(paths.label, claimed);
  } catch {
    // intentional-swallow: another consumer claimed it first, or it vanished
    return null;
  }
  paths.onClaimed?.();

  let contents: string;
  try {
    contents = readFileSync(claimed, "utf8");
  } catch {
    removeQuietly(claimed);
    return null;
  }
  removeQuietly(claimed);

  if (existsSync(paths.marker)) return null;

  const generatedMarker = paths.generatedMarker ?? generatedTitleMarkerPath(sessionId);
  const transcript = readTranscript(paths.transcript);
  const state = transcript === null ? null : readTranscriptTitleState(transcript);
  if (state && hasDeliberateTitle(state, readGeneratedMarker(generatedMarker))) return null;

  const parsed = parseLabelFile(contents);
  if (parsed.taskLabels.length > 0) {
    const label = selectTaskLabel(parsed.taskLabels);
    if (!label) return null;
    const { taskId, title } = label;

    try {
      writeFileSync(paths.marker, `${taskId}\n`, { encoding: "utf8", flag: "wx" });
    } catch {
      // intentional-swallow: EEXIST means a concurrent consumer titled first; any other error means the at-most-once record cannot be kept, so no title
      return null;
    }

    return `${taskId} — ${title}`;
  }

  const generated = parsed.generatedTitles[parsed.generatedTitles.length - 1];
  if (!generated) return null;
  // Unlike a task label, a generated title needs the transcript: without it
  // neither a rename nor an orchestrating conversation can be ruled out.
  if (transcript === null || state === null) return null;
  if (state.currentTitle?.trim() === generated) return null;
  if (readStartedTaskIds(transcript).size >= 2) return null;

  try {
    writeFileSync(generatedMarker, `${generated}\n`, "utf8");
  } catch {
    // intentional-swallow: without the marker a later task title could not tell this title from a rename, so apply none
    return null;
  }
  return generated;
}

/**
 * Dispatcher-compatible entry point (ADR-028 Phase 2b, mt#2687). Returns a
 * `GuardOutcome` instead of writing to stdout — the dispatcher owns stdout.
 * `ctx` is unused, matching the base `ClaudeHookInput` guard-module contract.
 */
export function run(input: ClaudeHookInput, _ctx: DispatchContext): GuardOutcome | null {
  const sessionTitle = consumeSessionTitle(input.session_id, {
    ...defaultPaths(input.session_id),
    transcript: input.transcript_path,
  });
  return sessionTitle ? { sessionTitle } : null;
}

async function main(): Promise<void> {
  const input = await readInput<ClaudeHookInput>();
  const sessionTitle = consumeSessionTitle(input.session_id, {
    ...defaultPaths(input.session_id),
    transcript: input.transcript_path,
  });
  if (sessionTitle) {
    const output: HookOutput = {
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        sessionTitle,
      } as HookOutput["hookSpecificOutput"] & { sessionTitle: string },
    };
    writeOutput(output);
  }
  process.exit(0);
}

// Entrypoint guard: only run main() when this file is invoked as a script.
// Dynamic imports (the dispatcher's `import("./auto-session-title")`) must
// NOT trigger this — see the header comment (mt#2835).
if (import.meta.main) {
  await main();
}
