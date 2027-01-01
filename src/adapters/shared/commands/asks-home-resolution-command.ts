/**
 * `asks.create` / `asks.edit` wiring for {@link ASK_HOME_RESOLUTION_PATH_KEY}.
 */
import { z } from "zod";
import { ValidationError } from "@minsky/domain/errors/index";
import {
  HOME_RESOLUTION_PATH_PARAM,
  HOME_RESOLUTION_PATH_PARAM_DESCRIPTION,
  askHasWorkspaceDestination,
  readAskHomeResolutionPath,
  withHomeResolutionMetadata,
  type AskHomeResolutionPath,
} from "@minsky/shared/ask-home-resolution";

export { HOME_RESOLUTION_PATH_PARAM };

const homeResolutionPathSchema = z.enum(["inline", "workspace"] as const).optional();

export const homeResolutionPathCreateParam = {
  [HOME_RESOLUTION_PATH_PARAM]: {
    schema: homeResolutionPathSchema,
    description: HOME_RESOLUTION_PATH_PARAM_DESCRIPTION,
    required: false,
  },
};

export const homeResolutionPathEditParam = {
  [HOME_RESOLUTION_PATH_PARAM]: {
    schema: homeResolutionPathSchema,
    description: HOME_RESOLUTION_PATH_PARAM_DESCRIPTION,
    required: false,
  },
};

export function mergeHomeResolutionIntoEditMetadata(
  params: Record<string, unknown>
): Record<string, unknown> | undefined {
  return withHomeResolutionMetadata(
    params.metadata as Record<string, unknown> | undefined,
    params[HOME_RESOLUTION_PATH_PARAM] as AskHomeResolutionPath | undefined
  );
}

export function stampCreateHomeResolution(
  metadata: Record<string, unknown> | undefined,
  params: Record<string, unknown>
): Record<string, unknown> | undefined {
  return withHomeResolutionMetadata(
    metadata,
    params[HOME_RESOLUTION_PATH_PARAM] as AskHomeResolutionPath | undefined
  );
}

const WORKSPACE_NEEDS_DESTINATION =
  "homeResolutionPath 'workspace' needs parentSessionId or a session in contextRefs so Home can open that workspace.";

/** Refuse a workspace path that names nowhere to go. */
export function validateHomeResolutionDestination(input: {
  path?: AskHomeResolutionPath | "unknown";
  parentSessionId?: string | null;
  contextRefs?: Array<{ kind?: string; ref?: string }> | null;
}): void {
  if (input.path !== "workspace") return;
  if (askHasWorkspaceDestination(input)) return;
  throw new ValidationError(WORKSPACE_NEEDS_DESTINATION);
}

export function validateCreateHomeResolution(params: Record<string, unknown>): void {
  const pathParam = params[HOME_RESOLUTION_PATH_PARAM] as AskHomeResolutionPath | undefined;
  validateHomeResolutionDestination({
    path: pathParam ?? readAskHomeResolutionPath(params.metadata),
    parentSessionId: params.parentSessionId as string | undefined,
    contextRefs: params.contextRefs as Array<{ kind?: string; ref?: string }> | undefined,
  });
}

export function validateEditHomeResolution(
  params: Record<string, unknown>,
  existing: {
    parentSessionId?: string | null;
    contextRefs?: Array<{ kind?: string; ref?: string }> | null;
    metadata?: unknown;
  }
): void {
  const pathParam = params[HOME_RESOLUTION_PATH_PARAM] as AskHomeResolutionPath | undefined;
  const metadataPath = readAskHomeResolutionPath(params.metadata ?? existing.metadata);
  const path =
    pathParam ??
    (metadataPath !== "unknown" ? metadataPath : readAskHomeResolutionPath(existing.metadata));
  const contextRefs =
    (params.contextRefs as Array<{ kind?: string; ref?: string }> | undefined) ??
    existing.contextRefs;
  validateHomeResolutionDestination({
    path,
    parentSessionId: existing.parentSessionId,
    contextRefs,
  });
}
