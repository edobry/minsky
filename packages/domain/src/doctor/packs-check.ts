/**
 * `config doctor`'s check of the `packs` setting.
 *
 * The setting is read and shown. It is NOT applied: no rule, skill or hook is
 * installed, left out or removed because of it. A setting that is accepted and
 * silently does nothing would mislead whoever writes it, so every message of
 * this check says so.
 *
 * ## Which status, and why
 *
 * Plain `config doctor` prints the rows that are not a pass, and the command
 * fails only on an error. So:
 *
 *   - no `packs` key: a pass. There is nothing the project wrote to answer,
 *     and the row is in `--verbose` and `--json`.
 *   - the key is set, whatever its value: a warning. That is the only status
 *     that is printed without failing the command, and a set key must be
 *     answered with "not applied yet" where its writer looks.
 *   - never an error.
 *
 * A name that is not a pack, and a value that is not a list, are reported in
 * the same row. The names are provisional (`../packs/pack-names.ts`).
 *
 * The value comes from the merged configuration, not from the project's file
 * alone: see {@link PACKS_SOURCE_NOTE}.
 */

import { PACK_NAMES, isPackName, type PackName } from "../packs/pack-names";
import {
  SHIPPED_ITEMS,
  countItemsByPack,
  type PackItemCount,
  type ShippedItem,
} from "../packs/shipped-items";
import { PROJECT_CHECKS, type ProjectDoctorDiagnostic, type ProjectDoctorInput } from "./types";

export const PACKS_NOT_APPLIED_NOTE =
  "The `packs` setting is not applied yet: it changes nothing that this project is given.";

export const PACKS_SOURCE_NOTE =
  "The list is read from the merged configuration: a `packs` key in your user configuration " +
  "replaces the one in the project's .minsky/config.yaml.";

export interface PacksSettingReport {
  /** The names the configuration lists, or `undefined` when it has no `packs` key. */
  readonly listed: readonly string[] | undefined;
  /** Listed names that are not packs. */
  readonly unknown: readonly string[];
  /** True when the key is there and its value is not a list of names: empty, a single name, a number. */
  readonly malformed: boolean;
  /** Shipped items per pack: for the listed packs, or for every pack when none is listed. */
  readonly counts: readonly PackItemCount[];
  /** Always false in this step. */
  readonly applied: false;
}

/** What a `packs` value says, checked against the names file. `undefined` is "no key". */
export function describePacksSetting(
  value: unknown,
  items: readonly ShippedItem[] = SHIPPED_ITEMS
): PacksSettingReport {
  if (value === undefined) {
    return {
      listed: undefined,
      unknown: [],
      malformed: false,
      counts: countItemsByPack(items),
      applied: false,
    };
  }
  // `null` is a key written with nothing after it. That is a wrong value, not an absent key.
  if (!Array.isArray(value) || value.some((name) => typeof name !== "string")) {
    return { listed: [], unknown: [], malformed: true, counts: [], applied: false };
  }
  const listed = [...new Set(value as string[])];
  const known: PackName[] = listed.filter(isPackName);
  return {
    listed,
    unknown: listed.filter((name) => !isPackName(name)),
    malformed: false,
    counts: countItemsByPack(items, known),
    applied: false,
  };
}

function describeCounts(counts: readonly PackItemCount[]): string {
  return counts
    .map((c) => {
      const total = c.rules + c.skills + c.hooks;
      const parts = `${c.rules} rule(s), ${c.skills} skill(s), ${c.hooks} hook(s)`;
      return total === 0 ? `${c.pack}: 0 items` : `${c.pack}: ${total} items (${parts})`;
    })
    .join("; ");
}

export function packsCheck(input: ProjectDoctorInput): ProjectDoctorDiagnostic {
  const check = PROJECT_CHECKS.packs;
  const scope = "project";
  const report = describePacksSetting(input.config.packs);
  const knownNames = PACK_NAMES.join(", ");

  if (report.listed === undefined) {
    return {
      check,
      status: "pass",
      scope,
      message: `This project lists no packs. Shipped items per pack: ${describeCounts(report.counts)}. ${PACKS_NOT_APPLIED_NOTE}`,
    };
  }

  // From here on the key is set, so the row is a warning: see the file header.
  const status = "warning";

  if (report.malformed) {
    return {
      check,
      status,
      scope,
      message: `\`packs\` is set, but its value is not a list of pack names. ${PACKS_NOT_APPLIED_NOTE}`,
      suggestion: `Write it as a list, for example \`packs: [${PACK_NAMES[0]}]\`, or remove the key. The packs are: ${knownNames}. ${PACKS_SOURCE_NOTE}`,
    };
  }

  if (report.listed.length === 0) {
    return {
      check,
      status,
      scope,
      message: `\`packs\` is an empty list. ${PACKS_NOT_APPLIED_NOTE}`,
    };
  }

  const shown =
    report.counts.length > 0
      ? `Shipped items in the listed packs: ${describeCounts(report.counts)}.`
      : "None of the listed names is a pack.";

  if (report.unknown.length > 0) {
    const names = report.unknown.map((name) => `"${name}"`).join(", ");
    return {
      check,
      status,
      scope,
      message: `\`packs\` lists ${names}, which ${report.unknown.length === 1 ? "is not a pack" : "are not packs"}. ${shown} ${PACKS_NOT_APPLIED_NOTE}`,
      suggestion: `Remove or correct ${names}. The packs are: ${knownNames}. ${PACKS_SOURCE_NOTE}`,
    };
  }

  return {
    check,
    status,
    scope,
    message: `\`packs\` lists ${report.listed.join(", ")}. ${shown} ${PACKS_NOT_APPLIED_NOTE}`,
  };
}
