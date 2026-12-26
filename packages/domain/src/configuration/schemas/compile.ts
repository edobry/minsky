import { z } from "zod";

/** What `minsky compile` does in this project. */
export const compileConfigSchema = z
  .strictObject({
    // The names are checked by the compile (`packages/domain/src/compile/declared-targets.ts`).
    targets: z
      .array(z.string())
      .min(1)
      .optional()
      .describe(
        "The targets a bare compile writes, whether or not their outputs exist yet. The compile " +
          "reads this key from the project's committed .minsky/config.yaml only; set in any " +
          "other configuration source, it is accepted and has no effect."
      ),
    // Read by `packages/domain/src/compile/short-text.ts`.
    shortText: z
      .union([z.boolean(), z.literal("codex")])
      .optional()
      .describe(
        'Use the short source for both guides (true), AGENTS.md only ("codex"), or neither ' +
          "(false or unset). With true, the listed rules also get file scopes under " +
          ".claude/rules/. Only the project's committed .minsky/config.yaml controls this."
      ),
  })
  .optional();

export type CompileConfig = z.infer<typeof compileConfigSchema>;
