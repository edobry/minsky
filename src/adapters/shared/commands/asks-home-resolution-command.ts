/**
 * `asks.create` / `asks.edit` wiring for {@link ASK_HOME_RESOLUTION_PATH_KEY}.
 */
import { z } from "zod";
import {
  HOME_RESOLUTION_PATH_PARAM,
  HOME_RESOLUTION_PATH_PARAM_DESCRIPTION,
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
