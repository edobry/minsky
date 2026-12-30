import { z } from "zod";

/**
 * Tailscale configuration schema.
 *
 * `strictObject` so typos inside the slot fail loud at load time.
 */
export const tailscaleConfigSchema = z
  .strictObject({
    /**
     * Client secret of an OAuth client with the `auth_keys` scope and one tag.
     * Minsky creates one-time keys for cloud workers with it
     * (`packages/domain/src/tailscale/worker-keys.ts`). A secret; masked by
     * `src/utils/redaction.ts`.
     */
    oauthClientSecret: z.string().optional(),
    /** The Tailnet tag, with `tag:`, of the keys made for Claude cloud machines that ask. */
    claudeWorkerTag: z
      .string()
      .regex(/^tag:[A-Za-z][A-Za-z0-9-]*$/)
      .optional(),
    /**
     * The cockpit answering Claude cloud machines that ask for a key by
     * themselves (`packages/domain/src/session/cloud/enrollment.ts`).
     */
    claudeEnrollment: z
      .strictObject({
        /** The cockpit answers only when this is true. Read at its start. Default false. */
        enabled: z.boolean().optional(),
        /**
         * Whether the request branch must have been created by an allowed login:
         * `enforce` (default), `log` (report the login, refuse nothing) or `off`.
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

export type TailscaleConfig = z.infer<typeof tailscaleConfigSchema>;
