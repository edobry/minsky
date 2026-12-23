/**
 * Project skill selection.
 *
 * `disabled` names shipped skills this project leaves out. `minsky init --overwrite` does
 * not install a skill listed here and removes one it installed earlier, unless
 * the files were edited. A skill that a non-declinable rule names cannot be
 * left out; `init` says so and installs it. Read by
 * `init/skill-corpus-scaffold.ts`.
 */

import { z } from "zod";

export const skillsConfigSchema = z
  .object({
    disabled: z.array(z.string()).default([]),
  })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  .default(() => ({}) as any);

export type SkillsConfig = z.infer<typeof skillsConfigSchema>;
