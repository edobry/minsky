/**
 * The `packs` key.
 *
 * A top-level list of pack names, meant for a project's `.minsky/config.yaml`.
 * It is declared here so that the loader keeps it instead of dropping it as an
 * unknown key. `config doctor` shows it; nothing applies it yet, so a project
 * with or without the key is given the same files.
 *
 * Any value is accepted here on purpose, also one that is not a list: a key
 * left empty (`packs:`) or a single name (`packs: core`). A failed check in
 * this schema stops every command that loads the configuration, and a setting
 * that nothing applies must not be able to do that. The doctor
 * (`doctor/packs-check.ts`) reports a value that is not a list, and a name that
 * is not a pack, as a warning. Leaving the check there also keeps the
 * configuration code from depending on the pack code.
 *
 * Optional with no default: a configuration that does not write the key has no
 * `packs` value at all.
 */

import { z } from "zod";

export const packsConfigSchema = z.unknown().optional();

export type PacksConfig = z.infer<typeof packsConfigSchema>;
