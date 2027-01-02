import { z } from "zod";

/**
 * Claude cloud machines.
 *
 * A top-level section of its own: older code reports and drops an unknown
 * top-level name, but refuses to start over an unknown name inside a section.
 */
export const claudeCloudConfigSchema = z
  .strictObject({
    /** The Tailnet tag, with `tag:`, of the keys made for Claude cloud machines. */
    workerTag: z
      .string()
      .regex(/^tag:[A-Za-z][A-Za-z0-9-]*$/)
      .optional(),
    /**
     * Read by nothing. It held the settings of an earlier way to a key, and a Mac's
     * configuration may still have them. This block is strict, so without this name
     * Minsky would refuse to start on such a Mac.
     */
    enrollment: z.unknown().optional(),
  })
  .optional();

export type ClaudeCloudConfig = z.infer<typeof claudeCloudConfigSchema>;
