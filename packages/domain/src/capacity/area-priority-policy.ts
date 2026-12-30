import { z } from "zod";
import { label } from "../watch/supervisor-register";
import { areaOrderSchema } from "./area-priorities";

const peerGroup = z
  .strictObject({ areas: z.array(label), unresolved: z.array(label) })
  .refine((group) => group.areas.length + group.unresolved.length > 0);

export const areaGroupsSchema = z
  .strictObject({ groups: z.array(peerGroup), excluded: z.array(label) })
  .refine(({ groups, excluded }) => {
    const names = groups.flatMap(({ areas, unresolved }) => [...areas, ...unresolved]);
    names.push(...excluded);
    return names.length === new Set(names).size;
  });

export type AreaGroups = z.infer<typeof areaGroupsSchema>;

/** Preserve the operator's presentation separately from the sets used for comparison.
 * A label awaiting verification never becomes a registered preference by string equality.
 * This is a ranking only. Neither membership nor a position authorizes a start. */
export function previewAreaGroups(input: AreaGroups, registered: readonly string[]) {
  const { groups, excluded } = areaGroupsSchema.parse(input);
  const known = new Set(registered);
  const remaining = new Set(registered);
  const unresolved: string[] = [];
  for (const name of excluded) {
    if (!remaining.delete(name)) unresolved.push(name);
  }
  const ranked = groups.map((group) => {
    unresolved.push(...group.unresolved);
    // A matching register key remains an ordinary peer until explicitly ranked or excluded.
    return group.areas
      .filter((name) => {
        if (!known.has(name)) unresolved.push(name);
        return remaining.delete(name);
      })
      .sort();
  });
  if (remaining.size) ranked.push([...remaining].sort());
  return { groups, ranked, unresolved, excluded };
}

export function legacyAreaGroups(order: readonly string[]): AreaGroups {
  return {
    groups: areaOrderSchema.parse(order).map((key) => ({ areas: [key], unresolved: [] })),
    excluded: [],
  };
}

export const chatWeight = z.number().positive();

/** Given only the competing paced chats, allocate fractions of one already bounded share. */
export function splitAreaShare(weights: readonly (number | undefined)[]): number[] {
  if (!weights.length) return [];
  const values = weights.map((weight) => chatWeight.parse(weight === undefined ? 1 : weight));
  const largest = values.reduce((max, value) => Math.max(max, value), 0);
  const relative = values.map((value) => value / largest);
  const total = relative.reduce((sum, value) => sum + value, 0);
  const shares = relative.map((value) => value / total);
  // Scaling by the largest weight or dividing by the total can round a positive share to zero.
  if (shares.some((share) => !(share > 0))) {
    throw new RangeError("Cannot represent every positive chat share");
  }
  return shares;
}
