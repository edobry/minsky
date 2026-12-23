/**
 * Dispatch-Intent Declaration Writer (mt#2865)
 *
 * The `src/`-side WRITE surface for the dispatch-intent store that
 * `.minsky/hooks/dispatch-intent-write-gate.ts` reads at PreToolUse time.
 * Called from `session.generate_prompt` (`src/adapters/shared/commands/
 * session/prompt-command.ts`) and `tasks.dispatch`
 * (`src/adapters/shared/commands/tasks/dispatch-command.ts`) whenever a
 * dispatch declares `intent: "read-only"`.
 *
 * This module does NOT import `.minsky/hooks/dispatch-intent-store.ts`
 * (the root `tsconfig.json`'s `include` does not cover `.minsky/`), but it
 * shares one definition with it of everything that has a shared home: the
 * declaration record, `MAX_REASON_LENGTH` and `sanitizeReason` come from
 * `../detectors/dispatch-intent-gate` (mt#4374, mt#4414), the state dir from
 * `@minsky/shared/paths`, and the lock from `@minsky/shared/sync-file-lock`
 * (mt#3651). What survives as a parallel implementation is the append
 * read-modify-write itself and the shape filter `isWellFormedDeclaration`
 * (see its comment). The on-disk JSON schema (`{ declarations: [...] }`)
 * is the contract between the two.
 *
 * PR #2033 R1 NON-BLOCKING #5: this module's fs access is unified behind
 * ONE injected `DispatchIntentWriterFsDeps` shape (read + write + mkdir),
 * matching `.minsky/hooks/dispatch-intent-store.ts`'s own
 * `DispatchIntentStoreFsDeps` pattern — a prior version used
 * `readTextFileSync` (unabstracted) for the read path and raw `node:fs`
 * calls for the write path, two different IO seams in one module.
 *
 * PR #2033 R1 NON-BLOCKING #6: the append read-modify-write is guarded by
 * the SAME exclusive-create sibling-lock-file mechanism as
 * `.minsky/hooks/ask-grant-store.ts`'s `withAskGrantStoreLock` (and this
 * module's own hooks-tree twin, `withDispatchIntentStoreLock`) — all of them
 * delegate to `@minsky/shared/sync-file-lock` rather than keep a copy.
 *
 * Only the WRITE path lives here — the READ + MATCH logic
 * (`readDispatchIntentStore`, `findLiveReadOnlyDeclaration`) is used only by
 * the guard, in the hooks tree and the gate module.
 *
 * @see .minsky/hooks/dispatch-intent-store.ts — the hooks-tree's store (reader + its own append)
 * @see packages/domain/src/detectors/dispatch-intent-gate.ts — the shared record + sanitizer
 * @see packages/shared/src/sync-file-lock.ts — the lock this module delegates to
 * @see mt#2865 — tracking task
 */

import * as fs from "fs";
import * as path from "path";
import { readTextFileSync } from "@minsky/shared/fs";
import { getMinskyStateDirWithOverride } from "@minsky/shared/paths";
import {
  defaultSyncFileLockDeps,
  withSyncFileLock,
  type SyncFileLockDeps,
} from "@minsky/shared/sync-file-lock";
import {
  MAX_REASON_LENGTH,
  sanitizeReason,
  type DispatchIntent,
  type DispatchIntentDeclaration,
} from "../detectors/dispatch-intent-gate";

// Re-exported so existing importers of this module keep their import path.
export type { DispatchIntent, DispatchIntentDeclaration };
export { MAX_REASON_LENGTH, sanitizeReason };

const DISPATCH_INTENT_STORE_FILENAME = "dispatch-intents.json";

/**
 * Default declaration lifetime: 30 minutes. Matches the ADR-028 D5
 * merge-grant default TTL order of magnitude ("the order of a typical
 * bounded subagent dispatch") — a bounded read-only lookup should complete
 * well inside this window; a dispatch that's still running past it has
 * already exceeded what "bounded" means for this mechanism.
 */
export const DEFAULT_DISPATCH_INTENT_TTL_MS = 30 * 60 * 1000;

/** Absolute path to the shared dispatch-intent store file. */
export function getDispatchIntentStorePath(): string {
  return path.join(getMinskyStateDirWithOverride(), DISPATCH_INTENT_STORE_FILENAME);
}

// ---------------------------------------------------------------------------
// Injectable fs dependency (PR #2033 R1 NON-BLOCKING #5 — ONE shape for
// both read and write, matching dispatch-intent-store.ts's
// DispatchIntentStoreFsDeps)
// ---------------------------------------------------------------------------

export interface DispatchIntentWriterFsDeps {
  readFileSync: (path: string) => string;
  writeFileSync: (path: string, content: string) => void;
  mkdirSync: (path: string) => void;
}

const defaultFsDeps: DispatchIntentWriterFsDeps = {
  readFileSync: (p: string): string => readTextFileSync(p),
  writeFileSync: (p: string, content: string): void => {
    fs.writeFileSync(p, content, "utf8");
  },
  mkdirSync: (p: string): void => {
    fs.mkdirSync(p, { recursive: true });
  },
};

// Shape-only filter, deliberately separate from the hook store's
// `validateDeclaration`: that one also checks `intent` and rewrites `reason`
// through `sanitizeReason` on read, whereas this writer must re-serialize the
// surviving records verbatim (byte-identical on-disk JSON).
function isWellFormedDeclaration(d: unknown): d is DispatchIntentDeclaration {
  if (!d || typeof d !== "object") return false;
  const rec = d as Record<string, unknown>;
  return (
    typeof rec.sessionId === "string" &&
    rec.sessionId.trim().length > 0 &&
    typeof rec.issuedAt === "string" &&
    !Number.isNaN(Date.parse(rec.issuedAt)) &&
    typeof rec.ttlMs === "number" &&
    Number.isFinite(rec.ttlMs) &&
    rec.ttlMs > 0
  );
}

/**
 * Best-effort read of whatever declarations already exist in the store.
 * Any failure (missing file, malformed JSON, wrong shape) resolves to an
 * empty array — this writer starts fresh rather than blocking issuance on
 * a corrupt read, mirroring `dispatch-intent-store.ts`'s
 * `appendDispatchIntentDeclaration` write-side tolerance (the READ side's
 * own fail-open posture is what protects guard invocations from a corrupt
 * file, not this function).
 */
function readExistingDeclarations(
  storePath: string,
  fsDeps: DispatchIntentWriterFsDeps
): DispatchIntentDeclaration[] {
  let raw: string;
  try {
    raw = fsDeps.readFileSync(storePath);
  } catch {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as { declarations?: unknown };
    if (!Array.isArray(parsed.declarations)) return [];
    return (parsed.declarations as unknown[]).filter(isWellFormedDeclaration);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Store lock (PR #2033 R1 NON-BLOCKING #6 — mirrors `.minsky/hooks/
// ask-grant-store.ts`'s `withAskGrantStoreLock` / this module's hooks-tree
// twin `withDispatchIntentStoreLock`; all delegate to
// `@minsky/shared/sync-file-lock`)
// ---------------------------------------------------------------------------

export type DispatchIntentWriterLockDeps = SyncFileLockDeps;

/**
 * Run `fn` holding the store's sibling lock file. Throws when the lock
 * cannot be acquired within the retry budget (~1s).
 */
export function withDispatchIntentWriterLock<T>(
  storePath: string,
  fn: () => T,
  lockDeps: DispatchIntentWriterLockDeps = defaultSyncFileLockDeps
): T {
  return withSyncFileLock(storePath, fn, { label: "dispatch-intent store" }, lockDeps);
}

/**
 * Append a dispatch-intent declaration, pruning already-expired
 * declarations along the way. Throws when the lock cannot be acquired
 * (surfaced to `declareReadOnlyIntent`'s try/catch, below, which is the
 * production caller's actual never-throws contract) — a state-dir write
 * failure must not block prompt generation, but a LOST concurrent write is
 * worse than a loud failure here. `declaration.reason` is sanitized
 * (newlines stripped, length capped) before being persisted, regardless of
 * what the caller passed in.
 *
 * @param nowMs — injectable clock for the expiry prune (tests only);
 *   defaults to `Date.now()`.
 * @param fsDeps — injectable fs functions (tests only); defaults to real IO.
 * @param lockDeps — injectable lock functions (tests only); defaults to real IO.
 */
export function appendDispatchIntentDeclaration(
  declaration: DispatchIntentDeclaration,
  nowMs: number = Date.now(),
  fsDeps: DispatchIntentWriterFsDeps = defaultFsDeps,
  lockDeps: DispatchIntentWriterLockDeps = defaultSyncFileLockDeps
): void {
  const storePath = getDispatchIntentStorePath();
  fsDeps.mkdirSync(path.dirname(storePath));

  const sanitized: DispatchIntentDeclaration = {
    ...declaration,
    reason: sanitizeReason(declaration.reason),
  };

  withDispatchIntentWriterLock(
    storePath,
    () => {
      const existing = readExistingDeclarations(storePath, fsDeps);
      const unexpired = existing.filter((d) => {
        const issuedMs = Date.parse(d.issuedAt);
        return !Number.isNaN(issuedMs) && nowMs < issuedMs + d.ttlMs;
      });

      unexpired.push(sanitized);
      fsDeps.writeFileSync(storePath, `${JSON.stringify({ declarations: unexpired }, null, 2)}\n`);
    },
    lockDeps
  );
}

/**
 * Convenience wrapper: build + append a `"read-only"` declaration for
 * `sessionId`. Swallows any error (fs failure, lock-acquisition failure)
 * and returns whether the write succeeded, so callers can log-and-continue
 * rather than let a declaration-store hiccup block prompt generation.
 */
export function declareReadOnlyIntent(
  sessionId: string,
  options?: {
    ttlMs?: number;
    issuedBy?: string;
    reason?: string;
    /** The session's task and `ws#N` short id, by which the write gate also knows it (mt#5870). */
    taskId?: string;
    shortId?: string;
    nowMs?: number;
    fsDeps?: DispatchIntentWriterFsDeps;
    lockDeps?: DispatchIntentWriterLockDeps;
  }
): boolean {
  try {
    const nowMs = options?.nowMs ?? Date.now();
    appendDispatchIntentDeclaration(
      {
        sessionId,
        intent: "read-only",
        issuedAt: new Date(nowMs).toISOString(),
        ttlMs: options?.ttlMs ?? DEFAULT_DISPATCH_INTENT_TTL_MS,
        issuedBy: options?.issuedBy,
        reason: options?.reason,
        taskId: options?.taskId,
        shortId: options?.shortId,
      },
      nowMs,
      options?.fsDeps,
      options?.lockDeps
    );
    return true;
  } catch {
    return false;
  }
}
