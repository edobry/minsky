/** Shared by the handover writer and the standing-goal reader. */
import { join } from "node:path";
import { z } from "zod";
import { UUID_RE } from "@minsky/shared/constants";

export function registerPath(home: string, override?: string): string {
  return override ?? join(home, ".local", "share", "minsky", "supervisor-handover", "owners.json");
}

export const APP = z.enum(["claude", "antigravity", "codex", "grok"]);
export const GOAL_OWNER_APPS = ["claude", "codex", "grok"] as const;
export type GoalOwnerApp = (typeof GOAL_OWNER_APPS)[number];

export function isGoalOwnerApp(app: string | null | undefined): app is GoalOwnerApp {
  return app === "claude" || app === "codex" || app === "grok";
}
export const label = z
  .string()
  .min(1)
  .refine((s) => s.trim() === s && !/[\r\n\0]/.test(s));
const successor = z.object({ id: label, app: APP });
const areaSchema = z
  .object({
    holder: label.nullable(),
    app: APP.nullable(),
    phase: z.enum(["active", "preparing", "released"]),
    next: successor.optional(),
    note: label.optional(),
    since: label,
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
      ([key, row]) => !label.safeParse(key).success || !areaSchema.safeParse(row).success
    )
  ) {
    throw new Error("Invalid ownership register. Check the holder, successor and phase.");
  }
  // Validate in place so older or newer writers' additional fields survive a round trip.
  return data as Record<string, Area>;
}

// A mark carries the exact public chat name. Never infer an area from a partial name or slug.
// Keep every historical title that still appears in transcripts or standing-goal marks.
const areas = new Map([
  ["Rules supervisor", "rules"],
  ["Tests and CI supervisor", "tests-ci"],
  ["GitOps supervisor", "gitops"],
  ["Conductor supervisor", "conductor"],
  ["Conductor coordinator", "conductor-coordinator"],
  ["Conductor UI", "conductor-ui"],
  ["Conductor service planning — pace and priorities", "conductor-service-planning"],
  ["Local production supervisor", "local-production"],
  ["Database supervisor", "database"],
  ["Reviewer supervisor", "reviewer"],
  ["Benchmarks supervisor", "benchmarks"],
  ["Design supervisor", "design"],
  ["Product design supervisor", "product-design"],
  ["Product design experiment", "product-design"],
  ["Engineering review supervisor", "engineering-review"],
  ["Change provenance supervisor", "change-provenance"],
  ["Change provenance", "change-provenance"],
  ["Handover supervisor", "handover"],
  ["Remote supervisor", "remote"],
  ["Mesh Supervisor", "mesh"],
  ["Hooks supervisor", "hooks"],
  ["Asks supervisor", "asks"],
  ["Memory supervisor", "memory"],
  ["Token efficiency supervisor", "token-efficiency"],
  ["Supervisor supervisor", "supervisor-supervisor"],
  // Live Grok Build titles from ListSessions (emoji prefix), Jan 2027 fleet.
  ["📜 Rules supervisor", "rules"],
  ["🧪 Tests and CI supervisor", "tests-ci"],
  ["🐙 GitOps supervisor", "gitops"],
  ["🎼 Conductor supervisor", "conductor"],
  ["🧭 Conductor coordinator", "conductor-coordinator"],
  ["🖥️ Conductor UI", "conductor-ui"],
  ["📋 Conductor service planning — pace and priorities", "conductor-service-planning"],
  ["🚀 Local production supervisor", "local-production"],
  ["🗄️ Database supervisor", "database"],
  ["🔎 Reviewer supervisor", "reviewer"],
  ["⏱️ Benchmarks supervisor", "benchmarks"],
  ["🎨 Design supervisor", "design"],
  ["🧩 Product design experiment", "product-design"],
  ["📐 Engineering review supervisor", "engineering-review"],
  ["🧬 Change provenance", "change-provenance"],
  ["🤝 Handover supervisor", "handover"],
  ["☁️ Remote supervisor", "remote"],
  ["🕸️ Mesh Supervisor", "mesh"],
  ["🪝 Hooks supervisor", "hooks"],
  ["💬 Asks supervisor", "asks"],
  ["🧠 Memory supervisor", "memory"],
  ["🪙 Token efficiency supervisor", "token-efficiency"],
  ["🎛️ Supervisor supervisor", "supervisor-supervisor"],
]);

export interface GoalOwner {
  area: string;
  app: GoalOwnerApp;
  holder: string;
  since: string;
}

export function registeredChat(chat: string): boolean {
  return areas.has(chat);
}

/** A pending transfer, ambiguous holder or broken record grants neither side a pause. */
export function goalOwner(
  register: Record<string, Area>,
  chat: string,
  nowMs: number
): GoalOwner | undefined {
  const area = areas.get(chat);
  if (!area || !Object.hasOwn(register, area)) return undefined;
  const row = register[area];
  if (
    !row ||
    row.phase !== "active" ||
    !isGoalOwnerApp(row.app) ||
    !row.holder ||
    !UUID_RE.test(row.holder) ||
    !(Date.parse(row.since) <= nowMs) ||
    Object.values(register).some(
      (other) => other !== row && (other.holder === row.holder || other.next?.id === row.holder)
    )
  )
    throw new Error(`Cannot confirm one active holder of ${area}.`);
  return { area, app: row.app, holder: row.holder, since: row.since };
}

export function sameOwner(a: GoalOwner | undefined, b: GoalOwner | undefined): boolean {
  return (
    a === b ||
    (!!a &&
      !!b &&
      a.area === b.area &&
      a.app === b.app &&
      a.holder === b.holder &&
      a.since === b.since)
  );
}
