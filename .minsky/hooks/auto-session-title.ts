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
  const labels: SessionLabel[] = [];
  for (const line of contents.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const data = JSON.parse(trimmed) as Partial<SessionLabel>;
      if (typeof data.taskId === "string" && typeof data.title === "string") {
        labels.push({ taskId: data.taskId, title: data.title });
      }
    } catch {
      // intentional-swallow: an unparseable line is not a label; the others still count
    }
  }
  const first = labels[0];
  if (!first) return null;
  const distinctTasks = new Set(labels.map((l) => l.taskId));
  return distinctTasks.size === 1 ? first : null;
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

  const label = selectSessionLabel(contents);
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

/**
 * Dispatcher-compatible entry point (ADR-028 Phase 2b, mt#2687). Returns a
 * `GuardOutcome` instead of writing to stdout — the dispatcher owns stdout.
 * `ctx` is unused, matching the base `ClaudeHookInput` guard-module contract.
 */
export function run(input: ClaudeHookInput, _ctx: DispatchContext): GuardOutcome | null {
  const sessionTitle = consumeSessionTitle(input.session_id);
  return sessionTitle ? { sessionTitle } : null;
}

async function main(): Promise<void> {
  const input = await readInput<ClaudeHookInput>();
  const sessionTitle = consumeSessionTitle(input.session_id);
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
