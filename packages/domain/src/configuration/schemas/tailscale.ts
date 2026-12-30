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
  })
  .optional();

export type TailscaleConfig = z.infer<typeof tailscaleConfigSchema>;
