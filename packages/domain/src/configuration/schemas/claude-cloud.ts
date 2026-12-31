import { z } from "zod";

/**
 * Claude cloud machines.
 *
 * A top-level section of its own: older code reports and drops an unknown
 * top-level name, but refuses to start over an unknown name inside a section.
 */
export const claudeCloudConfigSchema = z
  .strictObject({
    /** The Tailnet tag, with `tag:`, of the keys made for machines that ask. */
    workerTag: z
      .string()
      .regex(/^tag:[A-Za-z][A-Za-z0-9-]*$/)
      .optional(),
    /**
     * The cockpit answering machines that ask for a Tailnet key by themselves
     * (`packages/domain/src/session/cloud/enrollment.ts`).
     */
    enrollment: z
      .strictObject({
        /** The cockpit answers only while this is true. Default false. */
        enabled: z.boolean().optional(),
        /**
         * Whether the request branch must have been created by an allowed login and
         * not changed since: `enforce` (default), `log` (report, refuse nothing) or `off`.
         */
        actorCheck: z.enum(["enforce", "log", "off"]).optional(),
        /** GitHub logins that may ask. Default: the owner of `origin`. */
        allowedActors: z.array(z.string().min(1)).optional(),
        /** Ceiling of keys for one machine within an hour. Default 6. */
        perDevicePerHour: z.number().int().positive().optional(),
        /** Ceiling of keys in all within an hour. Default 30. */
        totalPerHour: z.number().int().positive().optional(),
      })
      .optional(),
  })
  .optional();

export type ClaudeCloudConfig = z.infer<typeof claudeCloudConfigSchema>;
