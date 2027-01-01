/**
 * Parameter definitions shared by the commands that look up a record by artifact
 * (`provenance.get` and `authorship.get`).
 */

import { z } from "zod";
import { ARTIFACT_TYPES } from "@minsky/domain/provenance/types";

export const artifactTypeSchema = z.enum(ARTIFACT_TYPES);

export const artifactLookupParameters = {
  artifactId: {
    schema: z.string(),
    description:
      "Artifact ID. For PRs use lowercase host/owner/repo#number, e.g. github.com/org/project#42. For commits use the SHA.",
    required: true,
  },
  artifactType: {
    schema: artifactTypeSchema,
    description: `Type of artifact. One of: ${ARTIFACT_TYPES.join(", ")}`,
    required: true,
  },
} as const;
