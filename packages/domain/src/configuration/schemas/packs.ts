/**
 * The project's `packs` list.
 *
 * A top-level list of pack names in `.minsky/config.yaml`. It is declared here
 * so that the loader keeps it instead of dropping it as an unknown key.
 * `config doctor` shows it; nothing applies it yet, so a project with or
 * without the key is given the same files.
 *
 * Any string is accepted here on purpose. The pack names are provisional and
 * are checked by the doctor (`doctor/packs-check.ts`), which reports a name
 * that is not a pack as a warning. Checking them in this schema would turn a
 * mistyped name into a configuration that does not load, and would make the
 * configuration code depend on the pack code.
 *
 * Optional with no default: a project that does not write the key has no
 * `packs` value at all.
 */

import { z } from "zod";

export const packsConfigSchema = z.array(z.string()).optional();

export type PacksConfig = z.infer<typeof packsConfigSchema>;
