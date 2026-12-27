/** Shared with the handover tool. Reading this file grants no permission to act. */
import { isRegisterLabel } from "@minsky/shared/area-priorities";
import { z } from "zod";

export const ownerApp = z.enum(["claude", "antigravity", "codex"]);
export const ownerLabel = z.string().refine(isRegisterLabel);
const successor = z.object({ id: ownerLabel, app: ownerApp });
const areaSchema = z
  .object({
    holder: ownerLabel.nullable(),
    app: ownerApp.nullable(),
    phase: z.enum(["active", "preparing", "released"]),
    next: successor.optional(),
    note: ownerLabel.optional(),
    since: ownerLabel,
    log: z.array(z.string()),
  })
  .refine((area) => {
    if (area.phase === "released") {
      return area.holder === null && area.app === null && !!area.next && !!area.note;
    }
    if (!area.holder || !area.app) return false;
    if (area.phase === "active") return !area.next;
    return !!area.next && area.next.id !== area.holder;
  });

export type Area = z.infer<typeof areaSchema>;

export function readRegister(contents: string): Record<string, Area> {
  let data: unknown;
  try {
    data = JSON.parse(contents);
  } catch {
    throw new Error("Invalid ownership register JSON.");
  }
  if (
    !data ||
    typeof data !== "object" ||
    Array.isArray(data) ||
    !Object.keys(data).length ||
    Object.entries(data).some(
      ([key, row]) => !ownerLabel.safeParse(key).success || !areaSchema.safeParse(row).success
    )
  ) {
    throw new Error("Invalid ownership register. Check the holder, successor and phase.");
  }
  // Validate in place so older or newer writers' additional fields survive a round trip.
  return data as Record<string, Area>;
}
