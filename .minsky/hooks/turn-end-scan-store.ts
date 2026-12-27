// Per-session dedup store for the turn-end retrospective scan (mt#2357).
//
// Records which (turnKey, family, phrase) triples the Stop-event guard
// (`turn-end-retro-scan.ts`) has already flagged, so that:
//   (a) a Stop-hook continuation never re-flags the same admission — every
//       Stop-hook output (block OR additionalContext) continues the
//       conversation one beat and counts toward the harness's hard cap of 8
//       consecutive continuations, so an un-deduped advisory would ping-pong
//       a false positive toward that cap instead of costing one beat;
//   (b) the prompt-time `retrospective-trigger-scanner.ts` does not re-flag
//       a phrase the agent already saw (and disposed of) at turn end — the
//       prompt-time scan of "the last assistant turn" covers the SAME text
//       the Stop-time scan of "the final turn" covered, one prompt later.
//
// Turn identity: the turn's OPENING real-prompt line (`uuid`, falling back
// to `timestamp`). At Stop time that line is the transcript's LAST real
// prompt; at the next prompt-time scan it is the SECOND-TO-LAST — the same
// physical line, so the key is stable across both scans of the same turn.
//
// Layout: one small JSON file per session under
// `~/.local/state/minsky/turn-end-scan/<session_id>.json` — mirrors the
// skill-staleness-detector's per-session-file pattern, which sidesteps the
// read-modify-write race a shared file would have between concurrent
// sessions. All reads fail open (unreadable store = nothing flagged); a
// failed write logs to stderr and the advisory still fires — the 8-beat cap
// bounds the worst case.
//
// @see .minsky/hooks/turn-end-retro-scan.ts — the Stop-event writer
// @see .minsky/hooks/retrospective-trigger-scanner.ts — the prompt-time reader
// @see mt#2357 — originating task (ask#9 option B)

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getMinskyStateDirWithOverride } from "@minsky/shared/paths";
import type { TranscriptLine } from "./transcript";

/**
 * Looked up at each call, not at import: a canary run redirects the state folder after this module
 * may have been loaded, and used to write into the real one (mt#5859).
 */
const defaultStoreDir = (): string => join(getMinskyStateDirWithOverride(), "turn-end-scan");

/** Stable identity for a logical turn: its opening real-prompt line. */
export function turnKeyFor(openingPrompt: TranscriptLine | undefined): string {
  if (!openingPrompt) return "session-start";
  return openingPrompt.uuid ?? openingPrompt.timestamp ?? "session-start";
}

/** Composite dedup key for one flagged match within one turn. */
export function flagKey(turnKey: string, family: string, phrase: string): string {
  return `${turnKey}|${family}|${phrase}`;
}

/**
 * Family label for "a Stop-event guard already injected about this closing
 * sentence" (mt#3620). A prompt-time guard that would say the same thing about
 * the same text reads this and stays quiet, so one closing sentence still
 * produces one injection — the mt#3336 intent, with the yield inverted so the
 * guard that can speak BEFORE the principal reads the message is the one that
 * speaks.
 */
export const STOP_INJECTED_OVERLAP_FAMILY = "stop-injected-overlap";

/**
 * Number of trailing characters of a message that identify it across the
 * Stop/prompt boundary. A closing sentence is what both guards match on, and
 * the tail is the part both can reconstruct identically.
 */
const OVERLAP_TAIL_CHARS = 400;

/**
 * Turn key derived from message TEXT rather than a transcript line, so the two
 * sides of the handoff can agree without sharing a line reference.
 *
 * The Stop guard has `last_assistant_message`; the prompt-time guard has the
 * assistant text it extracts from the transcript. Those are not byte-identical
 * — the extracted text may join several assistant blocks — but they end with
 * the same closing sentence, so the key is the normalized TAIL.
 *
 * Fails open by construction: if the tails disagree the key misses, the
 * prompt-time guard does not suppress, and the result is two injections about
 * one sentence — the pre-mt#3336 behaviour. That is a noise regression, never a
 * missed warning, which is the right direction for a best-effort dedup to fail.
 */
export function overlapTurnKey(text: string, hash: (input: string) => string): string {
  const tail = text.replace(/\s+/g, " ").trim().slice(-OVERLAP_TAIL_CHARS);
  return hash(tail);
}

/** Short sha1 (first 16 hex chars) — the hash both overlap-key callers pass to `overlapTurnKey`. */
export function sha1Short(input: string): string {
  return createHash("sha1").update(input).digest("hex").slice(0, 16);
}

/**
 * Build a collision-resistant per-session store filename. A naive char-replace sanitization
 * can map two distinct session ids onto one string (`"sess/1"` and `"sess_1"` both become
 * `"sess_1"`), silently sharing one session's state with an unrelated one; appending a short
 * hash of the FULL, un-sanitized id keeps the filename unique whatever the readable prefix
 * collapsed to.
 */
export function storeFileName(sessionId: string): string {
  const raw = sessionId || "unknown-session";
  const safe = raw.replace(/[^A-Za-z0-9_-]/g, "_");
  const hash = createHash("sha256").update(raw).digest("hex").slice(0, 8);
  return `${safe}-${hash}`;
}

export function storePath(sessionId: string, dir: string): string {
  // session_id is a UUID in practice; sanitize defensively for path safety.
  const safe = sessionId.replace(/[^A-Za-z0-9_-]/g, "_");
  return join(dir, `${safe}.json`);
}

/** Read the flagged-key set for a session. Fails open to an empty set. */
export function readFlagged(sessionId: string, dir: string = defaultStoreDir()): Set<string> {
  try {
    const raw = readFileSync(storePath(sessionId, dir), "utf8");
    const parsed = JSON.parse(raw) as { flagged?: unknown };
    if (Array.isArray(parsed.flagged)) {
      return new Set(parsed.flagged.filter((k): k is string => typeof k === "string"));
    }
  } catch {
    // fail-open: unreadable/absent store = nothing flagged yet
  }
  return new Set();
}

/** Persist the flagged-key set. A failed write logs and is non-fatal. */
export function writeFlagged(
  sessionId: string,
  flagged: Set<string>,
  dir: string = defaultStoreDir()
): void {
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(storePath(sessionId, dir), JSON.stringify({ flagged: [...flagged] }), "utf8");
  } catch (err) {
    process.stderr.write(
      `[turn-end-scan-store] write failed: ${err instanceof Error ? err.message : String(err)}\n`
    );
  }
}

/** Remove a session's store file (canary/test hygiene). Never throws. */
export function clearFlagged(sessionId: string, dir: string = defaultStoreDir()): void {
  try {
    rmSync(storePath(sessionId, dir), { force: true });
  } catch {
    // best-effort cleanup only
  }
}
