import { z } from "zod";
import { isAreaOrder } from "@minsky/shared/area-priorities";
import { readRegister, type Area } from "../watch/supervisor-register";

const TAG_PREFIX = "area:";
export const areaOrderSchema = z.custom<string[]>(isAreaOrder);

export interface AreaOrder {
  readonly order: string[];
  /** For conditional replacement only. It confers no access. */
  readonly token: string;
}

export interface RegisteredArea {
  readonly key: string;
  readonly phase: Area["phase"];
}

export function registeredAreas(contents: string): RegisteredArea[] {
  return Object.entries(readRegister(contents))
    .map(([key, { phase }]) => ({ key, phase }))
    .sort((a, b) => a.key.localeCompare(b.key));
}

/** A changed or absent register cannot invalidate an existing preference. */
export function canSaveAreaOrder(
  prior: readonly string[],
  next: readonly string[],
  areas: readonly RegisteredArea[] | null
): boolean {
  const allowed = new Set([...prior, ...(areas ?? []).map(({ key }) => key)]);
  return areaOrderSchema.safeParse(next).success && next.every((key) => allowed.has(key));
}

export interface AreaTask {
  readonly status: string;
  readonly tags?: readonly string[];
}

export interface AreaTaskCounts {
  readonly byArea: { key: string; ready: number; inProgress: number; blocked: number }[];
  readonly missing: number;
  readonly conflicting: number;
  readonly unknown: number;
}

export interface AreaPriorities extends AreaOrder {
  readonly areas: RegisteredArea[] | null;
  readonly coverage: AreaTaskCounts | null;
}

/** Count tasks, never workers. No topic, holder or historical plan infers a membership. */
export function countAreaTasks(
  areas: readonly RegisteredArea[],
  tasks: readonly AreaTask[]
): AreaTaskCounts {
  const byArea = areas.map(({ key }) => ({ key, ready: 0, inProgress: 0, blocked: 0 }));
  const counts = new Map(byArea.map((row) => [row.key, row]));
  let missing = 0;
  let conflicting = 0;
  let unknown = 0;
  for (const { tags, status } of tasks) {
    if (status !== "READY" && status !== "IN-PROGRESS" && status !== "BLOCKED") continue;
    const keys = new Set(tags?.filter((tag) => tag.startsWith(TAG_PREFIX)));
    if (!keys.size) {
      missing++;
      continue;
    }
    if (keys.size > 1) {
      conflicting++;
      continue;
    }
    const [tag = ""] = keys;
    const count = counts.get(tag.slice(TAG_PREFIX.length));
    if (!count) unknown++;
    else if (status === "READY") count.ready++;
    else if (status === "BLOCKED") count.blocked++;
    else count.inProgress++;
  }
  return { byArea, missing, conflicting, unknown };
}
