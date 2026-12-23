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
  })
  .optional();

export type CompileConfig = z.infer<typeof compileConfigSchema>;
