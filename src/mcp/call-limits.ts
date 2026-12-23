/**
 * How long a tool call may still run once the server has to restart for new code (mt#5927).
 *
 * The limit comes from what the call itself declares. Tools that wait take their time as an
 * argument whose name ends in `timeoutSeconds` or `timeoutMs`; a call's limit is the sum of those,
 * as passed or by default, because a tool with two of them waits twice. A call that declares less,
 * or nothing, gets the longest single wait any tool accepts.
 */

import { MAX_TOOL_WAIT_SECONDS, REQUEST_TIMEOUT_MARGIN_SECONDS } from "./shim/client";

/** `session_pr_drive` waits for the review and then for the checks. No tool chains more waits. */
const MOST_WAITS_IN_ONE_CALL = 2;

/** Half the shim's own margin, so the reply sent at the limit arrives before the shim gives up. */
const MARGIN_MS = (REQUEST_TIMEOUT_MARGIN_SECONDS / 2) * 1000;

const LONGEST_WAIT_MS = MAX_TOOL_WAIT_SECONDS * 1000;

const WAIT_ARGUMENT = /timeout(seconds|ms)$/i;

interface DeclaredArguments {
  properties?: Record<string, { default?: unknown } | undefined>;
}

export function callLimitMs(
  inputSchema: object | undefined,
  args: Record<string, unknown> | undefined
): number {
  let waitMs = 0;
  for (const [name, declared] of Object.entries(
    (inputSchema as DeclaredArguments | undefined)?.properties ?? {}
  )) {
    const unit = WAIT_ARGUMENT.exec(name)?.[1]?.toLowerCase();
    const value = args?.[name] ?? declared?.default;
    if (unit === undefined || typeof value !== "number" || !(value > 0)) continue;
    waitMs += unit === "ms" ? value : value * 1000;
  }
  // Some of these arguments have no maximum of their own, so a caller can pass any number.
  const bounded = Math.min(waitMs, MOST_WAITS_IN_ONE_CALL * LONGEST_WAIT_MS);
  return Math.max(bounded, LONGEST_WAIT_MS) + MARGIN_MS;
}
