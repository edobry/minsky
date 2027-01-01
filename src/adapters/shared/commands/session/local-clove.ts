import { isAbsolute } from "node:path";
import { z } from "zod";
import { ValidationError } from "@minsky/domain/errors";
import { readFallbackSetup, type FallbackFiles } from "@minsky/domain/session/clove/fallback";
import { verifyLocalCloveDependencies } from "@minsky/domain/session/clove/local";
import {
  CloveStartError,
  localClovePilot,
  type WorkspaceSetup,
} from "@minsky/domain/session/clove/workspace";
import { isManagedPath } from "@minsky/domain/utils/managed-workspace-path";

export const cloveBinaryParam = {
  schema: z.string().optional(),
  description:
    "Local macOS CLI only. Try the Clove pilot for this start using the absolute path " +
    "to the pinned executable. The ordinary checkout remains the default.",
  required: false,
  mcpHidden: true,
} as const;

/** The CLI supplies a capability separately from the domain's request data. */
export function requestedClovePilot(value: unknown, context?: { interface?: string }) {
  if (value === undefined) return undefined;
  if (context?.interface !== "cli") {
    throw new ValidationError("--clove-binary is available only on the local CLI.");
  }
  if (typeof value !== "string" || !isAbsolute(value) || value.includes("\0")) {
    throw new ValidationError("--clove-binary requires an absolute executable path.");
  }
  // The host validates ownership and the pinned digest before invoking the binary.
  return localClovePilot(value);
}

export function cloveFailure(error: unknown) {
  if (!(error instanceof CloveStartError)) throw error;
  return {
    success: false as const,
    sessionId: error.sessionId,
    status: error.status,
    reason: error.reason,
    error: error.message,
  };
}

export function workerSetupFailure(
  sessionId: string,
  taskId: string,
  reason: string,
  setup?: WorkspaceSetup
) {
  return {
    success: false as const,
    taskId,
    sessionId,
    reason,
    ...(setup && { setup }),
    error: `Verify workspace ${sessionId} for ${taskId} before retrying (${reason}).`,
  };
}

/** A retry has no start result and might not have opted in on this call. */
export async function verifyWorkerSetup(
  id: string,
  path: string,
  setup?: WorkspaceSetup,
  checks: {
    managed: typeof isManagedPath;
    verify: typeof verifyLocalCloveDependencies;
    fallbackFiles?: Pick<FallbackFiles, "read">;
  } = { managed: isManagedPath, verify: verifyLocalCloveDependencies }
): Promise<WorkspaceSetup | undefined> {
  if (setup?.ready === false) return setup;
  if (setup?.source !== "clove" && !checks.managed(path, id)) {
    const recorded = readFallbackSetup(id, path, checks.fallbackFiles);
    if (recorded || !setup) return recorded;
    // A fresh opted-in fallback must have published a result. Legacy copies have neither.
    return { source: "ordinary", ready: false, reason: "verification" };
  }
  try {
    await checks.verify(id, path);
    return setup?.source === "clove" ? setup : { source: "clove", ready: true, reason: "verified" };
  } catch {
    // intentional-swallow: expose the recovery reason without private mount or package details.
    return { source: "clove", ready: false, reason: "verification" };
  }
}
