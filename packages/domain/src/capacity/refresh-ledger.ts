/**
 * The opt-in Claude refresh ledger's strict shape (mt#5583).
 *
 * One schema serves both the refresh worker, which refuses to tick on a ledger
 * that fails it, and the read-only assessment, so the assessment can never call
 * a ledger usable that the worker would reject.
 */
import { z } from "zod";
import { UNSETTLED_CLIENT_HALT, UNSUPPORTED_VERSION } from "./claude-client";
import { DAY_LIMIT } from "./claude-refresh";
import { isSupportedClaudeVersion } from "./claude-source";
import { UUID_SHAPE } from "./collector";

const stamp = z.int().nonnegative();

/** The fixed codes the worker halts with; the only halt text ever reported. */
export const REFRESH_HALT_CODES = [
  "incomplete",
  "account-changed",
  "clock",
  "client-changed",
  "auth",
  "unexpected-command",
  "invalid-cache",
  "unsafe-directory",
  // The program at the pinned path changed to a version outside the accepted range.
  UNSUPPORTED_VERSION,
] as const;

/**
 * Usage commands in a row that were killed at the deadline with no output at all, before the
 * checker stops itself. One such timeout shows only that the client did not answer in time, which
 * happens while the Mac is busy; it counts as a failed check with the normal backoff. The third in
 * a row stops the checker like every other unattested result does at once.
 */
export const SILENT_TIMEOUT_HALT = 3;

export const refreshLedgerSchema = z.strictObject({
  enabled: z.boolean(),
  // Path, file fingerprint and the version that file reported. The version is any accepted one:
  // the check follows the program at the path when it updates itself.
  pin: z.tuple([
    z.string().startsWith("/"),
    z.string(),
    z.string().refine(isSupportedClaudeVersion),
  ]),
  account: z.string().regex(UUID_SHAPE),
  attempts: z.array(stamp).max(DAY_LIMIT),
  checkedAt: stamp,
  clientPid: z.int().positive().optional(),
  observedAt: stamp,
  failures: z.int().min(0).max(10),
  /** Silent timeouts in a row; left out while there are none. */
  timeouts: z.int().min(1).max(SILENT_TIMEOUT_HALT).optional(),
  /**
   * Passes in a row that could not settle the version of a changed program; left out while
   * there are none, so a ledger that follows nothing has the form it always had.
   */
  unsettled: z.int().min(1).max(UNSETTLED_CLIENT_HALT).optional(),
  halted: z.enum(REFRESH_HALT_CODES).nullable(),
  outcome: z.enum(["enabled", "refreshed", "unchanged"]),
  gate: z.enum(["wait", "backoff", "cap", "heartbeat", "activity", "none"]),
});

export type RefreshLedger = z.infer<typeof refreshLedgerSchema>;
