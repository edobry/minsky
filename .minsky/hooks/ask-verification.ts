// Server-side verification of an approved `authorization.approve` Ask
// (mt#2823). Shared by the issuance surface (`scripts/grant-ask-action.ts`)
// and the bridge hook (`.minsky/hooks/ask-permission-bridge.ts`) — issuance
// verifies at mint time AND the hook re-verifies at decision time, so a
// hand-written store entry still fails at the hook (defense-in-depth; the
// store is never the authority, the Ask's DB state is).
//
// Mechanism: shell out to a `minsky tools asks list --id <id>` CLI read (the
// same reach-the-server mechanism as the mt#2813 standalone-duplicate probe)
// rather than importing `packages/domain`.
//
// mt#4373 note: the reason recorded here was `.minsky/hooks/SPEC.md`'s
// self-containment invariant ("no imports from `src/`"), which is retired — a
// hook MAY import `packages/domain` now. So the shell-out is no longer REQUIRED,
// and whether it is still preferable is an open question rather than a settled
// one: an in-process domain call would avoid a subprocess, but reaching
// persistence from a hook costs a full provider resolution (3.3–5.5s, mt#3090)
// and obliges `ensureHookDomainBootstrap`. Left as-is deliberately; revisit with
// a measurement, not a rule.
// The lookup is BY ID
// (mt#3007); it previously paged through `tools asks list --state ...`, which
// silently missed asks outside the page. An empty result array is a
// structured "absent" signal, so a missing ask is never confused with a
// broken read.
//
// What counts as an approval is judged in
// `packages/shared/src/ask-approval.ts`, which the migrate command
// shares (mt#6081). This file fetches the Ask. Anything the CLI cannot confirm
// is "unavailable", which callers treat as not-verified (never allow on
// unverifiable state).

import { execWithPath } from "./types";
import {
  evaluateAskRows,
  isApprovingPayload,
  type AskRow,
  type AskVerificationResult,
} from "@minsky/shared/ask-approval";

export { evaluateAskRows, isApprovingPayload };
export type { AskRow, AskVerificationResult };

const ASKS_CLI_TIMEOUT_MS = 20000;

type AskFetch =
  | { ok: true; row: AskRow }
  | { ok: false; reason: "not-found" }
  | { ok: false; reason: "error"; message: string };

export type ExecFn = (
  cmd: string[],
  options?: { timeout?: number }
) => { exitCode: number; stdout: string; stderr: string };

/**
 * Fetch a single Ask BY ID.
 *
 * mt#3007: this replaces a paged scan of `tools asks list --state responded`
 * plus `--state closed` at `--limit 200`. That approach rested on a documented
 * assumption — "a newest-first page of this size always contains the target" —
 * which is FALSE: the list is not ordered newest-first. Verified 2026-07-22
 * against the originating incident's own ask (`7fee3742`, closed 2026-07-21):
 * it did not appear anywhere in the 200-row page, whose entries were all from
 * 2026-07-13/14. A genuinely fresh, genuinely approved ask could therefore be
 * reported "not found among recent responded/closed authorization.approve
 * asks" — which is verbatim the error the originating incident hit and
 * attributed to a different cause.
 *
 * Uses the `--id` filter rather than `tools asks get` so that ABSENCE is a
 * structured signal: a nonexistent id returns exit 0 with an empty `asks`
 * array, which cannot be confused with an infrastructure failure. (Reviewer
 * R1: `asks get` reports absence only in prose, so telling "missing" from
 * "broken" would have depended on matching an error string.)
 */
function fetchAskById(askId: string, exec: ExecFn): AskFetch {
  const result = exec(["minsky", "tools", "asks", "list", "--id", askId], {
    timeout: ASKS_CLI_TIMEOUT_MS,
  });

  if (result.exitCode !== 0) {
    return {
      ok: false,
      reason: "error",
      message: `minsky tools asks list --id exited ${result.exitCode}: ${result.stderr.trim()}`,
    };
  }

  try {
    const parsed: unknown = JSON.parse(result.stdout);
    const asks = (parsed as { asks?: unknown })?.asks;
    if (!Array.isArray(asks)) {
      return { ok: false, reason: "error", message: "unexpected asks list shape" };
    }
    const row = asks.find((r) => (r as AskRow)?.id === askId) as AskRow | undefined;
    if (!row) return { ok: false, reason: "not-found" };
    return { ok: true, row };
  } catch (err) {
    return {
      ok: false,
      reason: "error",
      message: `unparseable asks list JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Verify `askId` is an operator-approved `authorization.approve` Ask.
 *
 * Reads the Ask directly by id, so there is no page window to fall outside of
 * and no partial-failure case to reconcile across two fetches (the mt#3007
 * predecessor read two state pages and had to decide what a not-found verdict
 * meant when one of them was unreadable — a single fetch removes that class
 * rather than handling it).
 *
 * Fail posture: a nonexistent id is "not-approved" (fail closed — a fabricated
 * id must never verify); anything the CLI could not confirm is "unavailable",
 * which callers treat as not-verified and never as permission.
 */
export function verifyApprovedAsk(
  askId: string,
  exec: ExecFn = execWithPath
): AskVerificationResult {
  const fetched = fetchAskById(askId, exec);

  if (!fetched.ok) {
    if (fetched.reason === "not-found") {
      return { verdict: "not-approved", detail: `ask ${askId} does not exist` };
    }
    return { verdict: "unavailable", detail: fetched.message };
  }

  return evaluateAskRows([fetched.row], askId);
}
