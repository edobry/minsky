import { z } from "zod";

/** The longest a check command may run. All merges into the branch wait while one runs. */
export const MAX_COMBINATION_CHECK_SECONDS = 420;

/**
 * What Minsky does right before it merges a pull request (`docs/merge-check.md`).
 *
 * The project's part is read from `.minsky/config.yaml` of the commit that is merged into, not from
 * the checkout a server was started in, and the user's file is read again for each merge. See
 * `packages/domain/src/session/merge-turn/check-settings.ts`.
 */
export const mergeConfigSchema = z
  .strictObject({
    /** The check of a pull request together with the newest base branch. */
    combinationCheck: z
      .strictObject({
        /** `false` switches the check off. Merges then still run one after another. */
        enabled: z.boolean().optional(),
        /** Runs in a folder with the combined files. Exit 0: passed, 1: failed, other: no result. */
        command: z.string().trim().min(1).optional(),
        /** How long the command may run. */
        timeoutSeconds: z.number().int().min(1).max(MAX_COMBINATION_CHECK_SECONDS).optional(),
      })
      .optional(),
  })
  .optional();

export type MergeConfig = z.infer<typeof mergeConfigSchema>;
