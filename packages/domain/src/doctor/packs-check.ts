/**
 * `config doctor`'s check of the `packs` setting.
 *
 * The setting is read and shown. It is NOT applied: no rule, skill or hook is
 * installed, left out or removed because of it. A setting that is accepted and
 * silently does nothing would mislead whoever writes it, so every message of
 * this check says so, with the key present or absent.
 *
 * A name that is not a pack is a warning, not an error: the names are
 * provisional (`../packs/pack-names.ts`), and nothing acts on the list yet.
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

export interface PacksSettingReport {
  /** The names the project lists, or `undefined` when it has no `packs` key. */
  readonly listed: readonly string[] | undefined;
  /** Listed names that are not packs. */
  readonly unknown: readonly string[];
  /** True when the value is there and is not a list of names. */
  readonly malformed: boolean;
  /** Shipped items per pack: for the listed packs, or for every pack when none is listed. */
  readonly counts: readonly PackItemCount[];
  /** Always false in this step. */
  readonly applied: false;
}

/** What a project's `packs` value says, checked against the names file. */
export function describePacksSetting(
  value: unknown,
  items: readonly ShippedItem[] = SHIPPED_ITEMS
): PacksSettingReport {
  if (value === undefined || value === null) {
    return {
      listed: undefined,
      unknown: [],
      malformed: false,
      counts: countItemsByPack(items),
      applied: false,
    };
  }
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
  const report = describePacksSetting(input.config.packs);
  const knownNames = PACK_NAMES.join(", ");

  if (report.malformed) {
    return {
      check,
      status: "warning",
      scope: "project",
      message: `\`packs\` is not a list of pack names. ${PACKS_NOT_APPLIED_NOTE}`,
      suggestion: `Write it as a list in .minsky/config.yaml, for example \`packs: [${PACK_NAMES[0]}]\`. The packs are: ${knownNames}.`,
    };
  }

  if (report.listed === undefined) {
    return {
      check,
      status: "pass",
      scope: "project",
      message: `This project lists no packs. Shipped items per pack: ${describeCounts(report.counts)}. ${PACKS_NOT_APPLIED_NOTE}`,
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
      status: "warning",
      scope: "project",
      message: `\`packs\` lists ${names}, which ${report.unknown.length === 1 ? "is not a pack" : "are not packs"}. ${shown} ${PACKS_NOT_APPLIED_NOTE}`,
      suggestion: `Remove or correct ${names} under \`packs\` in .minsky/config.yaml. The packs are: ${knownNames}.`,
    };
  }

  if (report.listed.length === 0) {
    return {
      check,
      status: "pass",
      scope: "project",
      message: `\`packs\` is an empty list. ${PACKS_NOT_APPLIED_NOTE}`,
    };
  }

  return {
    check,
    status: "pass",
    scope: "project",
    message: `\`packs\` lists ${report.listed.join(", ")}. ${shown} ${PACKS_NOT_APPLIED_NOTE}`,
  };
}
