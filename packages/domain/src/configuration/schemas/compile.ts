import { z } from "zod";

/** What `minsky compile` does in this project. */
export const compileConfigSchema = z
  .strictObject({
    /**
     * The targets a bare compile writes, whether or not their outputs exist yet. Read from the
     * committed `.minsky/config.yaml`; without it the targets are picked by what is on disk.
     * The names are checked by the compile (`packages/domain/src/compile/declared-targets.ts`).
     */
    targets: z.array(z.string()).min(1).optional(),
  })
  .optional();

export type CompileConfig = z.infer<typeof compileConfigSchema>;
