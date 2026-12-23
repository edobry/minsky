/**
 * The opt-in Claude refresh ledger's strict shape (mt#5583).
 *
 * One schema serves both the refresh worker, which refuses to tick on a ledger
 * that fails it, and the read-only assessment, so the assessment can never call
 * a ledger usable that the worker would reject.
 */
import { z } from "zod";
import { DAY_LIMIT, REFRESH_VERSION } from "./claude-refresh";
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
] as const;

export const refreshLedgerSchema = z.strictObject({
  enabled: z.boolean(),
  pin: z.tuple([z.string().startsWith("/"), z.string(), z.literal(REFRESH_VERSION)]),
  account: z.string().regex(UUID_SHAPE),
  attempts: z.array(stamp).max(DAY_LIMIT),
  checkedAt: stamp,
  clientPid: z.int().positive().optional(),
  observedAt: stamp,
  failures: z.int().min(0).max(10),
  halted: z.enum(REFRESH_HALT_CODES).nullable(),
  outcome: z.enum(["enabled", "refreshed", "unchanged"]),
  gate: z.enum(["wait", "backoff", "cap", "heartbeat", "activity", "none"]),
});

export type RefreshLedger = z.infer<typeof refreshLedgerSchema>;
