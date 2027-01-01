// Read one immutable transcript snapshot, retaining whether it was complete.
import { readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { canonicalMinskyToolName } from "./types";

// ---------------------------------------------------------------------------
// Transcript JSONL types (minimal subset the detectors use)
// ---------------------------------------------------------------------------

export interface TranscriptLine {
  payload?: Record<string, unknown>;
  type?: string;
  message?: {
    role?: string;
    content?: unknown;
  };
  // tool_use lines may carry name/input at top level OR inside message.content
  name?: string;
  tool_name?: string;
  input?: Record<string, unknown>;
  /**
   * ISO-8601 wall-clock timestamp Claude Code stamps on every transcript
   * line (user/assistant/tool_result alike). Optional here because not
   * every caller-constructed synthetic TranscriptLine in tests sets it, but
   * real on-disk transcripts always carry it. Added for mt#2824 (silent-
   * stretch detector) — the first consumer that needs wall-clock gap
   * measurement rather than just line-order/content.
   */
  timestamp?: string;
  /**
   * Harness-synthetic-message marker (mt#2357). Claude Code stamps
   * `isMeta: true` on user-role lines it synthesizes itself — Skill-tool
   * invocation bodies ("Base directory for this skill: ..."), skill
   * re-invocation notices, and some local-command caveat lines. Verified
   * across recent live transcripts (2026-07-21): all 31 skill-body lines
   * sampled carry `isMeta: true`; typed and queued human prompts never do.
   * Excluded from {@link isRealUserPrompt} so a skill launch does not split
   * the logical turn.
   */
  isMeta?: boolean;
  /**
   * Auto-compaction-boundary marker (mt#4289). Claude Code stamps
   * `isCompactSummary: true` on the ~15KB model-written summary it appends as a
   * `user`-role line when it compacts a conversation.
   *
   * It is a SEPARATE marker from `isMeta`, not a special case of it: the
   * boundary record carries no `isMeta` at all (verified 2026-08-19 — its key
   * set is `cwd, entrypoint, gitBranch, isCompactSummary, isSidechain,
   * isVisibleInTranscriptOnly, message, parentUuid, promptId, sessionId,
   * session_id, slug, timestamp, type, userType, uuid, version`). And its
   * `message.content` is a plain STRING, so it takes {@link isRealUserPrompt}'s
   * string branch, which until mt#4289 excluded only interrupt-marker and
   * skill-body text — meaning every detector downstream read a compaction
   * boundary as an operator prompt, i.e. as a turn boundary the operator never
   * created.
   */
  isCompactSummary?: boolean;
  /** Line identity stamped by Claude Code; used for stable turn keying (mt#2357). */
  uuid?: string;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/**
 * Gives the calls of Minsky tools in `line` the names that `readInput` gives them. Without this, a
 * guard that asks whether a tool ran would miss a call made under another server name, and refuse
 * somebody who did what it asks for.
 */
function canonicalizeToolCalls(line: TranscriptLine | null): void {
  if (line?.type === "tool_use") {
    if (typeof line.name === "string") line.name = canonicalMinskyToolName(line.name);
    if (typeof line.tool_name === "string")
      line.tool_name = canonicalMinskyToolName(line.tool_name);
  }
  const content = line?.message?.content;
  if (!Array.isArray(content)) return;
  for (const block of content as Array<Record<string, unknown> | null>) {
    if (block?.["type"] === "tool_use" && typeof block["name"] === "string") {
      block["name"] = canonicalMinskyToolName(block["name"]);
    }
  }
}

/**
 * True for a line that holds a `message` but is not part of the conversation. The line's type
 * decides that; a role alone proves nothing.
 *
 * Claude Code also logs a copy of each message it sends to the API, as a line of type
 * `api-request-blob` (first seen 2026-11-15, version 2.1.322). A copy has the role user, assistant
 * or system and the full content, but no uuid and no timestamp. Taken by role, it passed for a
 * typed prompt, so the turn seemed to start after it, and its tool calls and results counted twice.
 * The two types that count are named here, so a type added later stays out as well.
 */
function holdsForeignMessage(line: TranscriptLine | null): boolean {
  return line?.message !== undefined && line.type !== "user" && line.type !== "assistant";
}

/**
 * Parse a JSONL transcript file. Returns one object per non-blank line,
 * skipping malformed lines and copies of messages ({@link holdsForeignMessage}).
 * Never throws — returns [] on any read error.
 * Calls of Minsky tools carry the name `mcp__minsky__<tool>`, whatever the server is called.
 */
export function parseTranscript(transcriptPath: string): TranscriptLine[] {
  // Legacy readers keep every parsed value, including a JSON null placeholder.
  return readTranscriptSnapshot(transcriptPath, true).lines;
}

interface TranscriptSnapshot {
  lines: TranscriptLine[];
  complete: boolean;
}

export function readTranscriptSnapshot(
  transcriptPath: string,
  retainValues = false
): TranscriptSnapshot {
  try {
    return parseTranscriptRecords(readFileSync(transcriptPath, "utf8"), retainValues);
  } catch {
    return { lines: [], complete: false };
  }
}

/** Keep usable records for positive matches. An incomplete read cannot prove absence. */
export function parseTranscriptRecords(raw: string, retainValues = false): TranscriptSnapshot {
  const lines: TranscriptLine[] = [];
  let complete = true;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const item: unknown = JSON.parse(trimmed);
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        complete = false;
        if (!retainValues) continue;
      }
      const parsed = item as TranscriptLine;
      if (holdsForeignMessage(parsed)) continue;
      canonicalizeToolCalls(parsed);
      lines.push(parsed);
    } catch {
      complete = false;
    }
  }
  return { lines, complete };
}

// ---------------------------------------------------------------------------
// Transcript-candidate resolution (subagent-aware, mt#2637)
// ---------------------------------------------------------------------------

/**
 * Resolve the ordered list of transcript files that may record the ACTIVE
 * agent's tool calls, from the hook-input `transcript_path` and (for subagent
 * calls) `agent_id`.
 *
 * Background-Agent-dispatched subagents receive a `transcript_path` pointing
 * at the PARENT session's top-level `<session-id>.jsonl`, while their own
 * tool_use lines are recorded at
 * `<dir>/<session-id>/subagents/agent-<agentId>.jsonl` (mt#2637 — confirmed
 * by natural experiment across the mt#2607 burndown waves). The upstream
 * hooks reference documents `agent_id` ("present only when the hook fires
 * inside a subagent call") but is silent on per-agent transcript_path
 * semantics, so hooks must resolve the candidates themselves.
 *
 * Candidates, in scan order:
 *   1. the given `transcript_path` — main-thread behavior, and also covers
 *      the orchestrator-pre-read pattern (the PARENT surfaced the content);
 *   2. when the given path is itself a per-agent file, the PARENT session's
 *      top-level transcript (tree semantics in the other direction);
 *   3. when `agentId` is provided, the precise per-agent file;
 *   4. every sibling `agent-*.jsonl` under the session's `subagents/` dir —
 *      a fallback that does not depend on the (undocumented) correspondence
 *      between the hook-input agent_id and the on-disk filename id. The
 *      session is treated as one conversation TREE: content surfaced by the
 *      parent or any dispatched agent counts for the whole tree.
 *
 * Nonexistent candidates are harmless — {@link parseTranscript} returns []
 * on any read error. Never throws.
 */
export function resolveTranscriptCandidates(transcriptPath: string, agentId?: string): string[] {
  return discoverTranscriptCandidates(transcriptPath, agentId).candidates;
}

/** A failed directory read cannot rule out a sibling that recorded the missing evidence. */
export function discoverTranscriptCandidates(
  transcriptPath: string,
  agentId?: string,
  list: (dir: string) => string[] = readdirSync
) {
  const candidates: string[] = [transcriptPath];
  if (!transcriptPath.endsWith(".jsonl")) return { candidates, complete: true };

  const pushUnique = (p: string): void => {
    if (!candidates.includes(p)) candidates.push(p);
  };

  // Derive the session's subagents/ dir from either input shape:
  //   - top-level `<dir>/<session-id>.jsonl` (main thread; also what
  //     background subagents currently receive) -> `<dir>/<session-id>/subagents`
  //   - already a per-agent file `<dir>/<session-id>/subagents/agent-<id>.jsonl`
  //     -> its own directory; also add the parent `<dir>/<session-id>.jsonl`
  let subagentsDir: string;
  const base = basename(transcriptPath);
  if (base.startsWith("agent-") && basename(dirname(transcriptPath)) === "subagents") {
    subagentsDir = dirname(transcriptPath);
    pushUnique(`${dirname(subagentsDir)}.jsonl`); // parent session transcript
  } else {
    subagentsDir = join(transcriptPath.slice(0, -".jsonl".length), "subagents");
  }

  if (agentId) {
    pushUnique(join(subagentsDir, `agent-${agentId}.jsonl`));
  }

  try {
    for (const entry of list(subagentsDir)) {
      if (!entry.startsWith("agent-") || !entry.endsWith(".jsonl")) continue;
      pushUnique(join(subagentsDir, entry));
    }
  } catch (error) {
    // A conversation without background dispatches normally has no directory.
    const absent = error instanceof Error && "code" in error && error.code === "ENOENT";
    return { candidates, complete: absent };
  }

  return { candidates, complete: true };
}
