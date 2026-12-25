/** Read the quota fields only. agy supplies no tier and owns its sign-in. */
import { z } from "zod";

export const ANTIGRAVITY = "antigravity";
const GROUPS = [
  { id: "gemini", models: "Gemini" },
  { id: "3p", models: "Claude and GPT" },
] as const;

const usage = z.object({
  status: z.literal("SUCCESS"),
  command: z.object({
    name: z.literal("usage"),
    data: z.object({ groups: z.array(z.unknown()) }),
  }),
});
const group = z.object({ buckets: z.array(z.unknown()) });
const identity = z.object({ id: z.string() });
const quota = z.object({
  window: z.string(),
  remaining_fraction: z.number().min(0).max(1),
  reset_time: z.iso.datetime({ offset: true }).optional(),
});

interface Limit {
  readonly remainingFraction: number;
  readonly resetsAt: string | null;
}

type Availability = "headroom" | "exhausted" | "unknown";

interface Group {
  readonly models: (typeof GROUPS)[number]["models"];
  readonly availability: Availability;
  readonly weekly: Limit | null;
  readonly fiveHour: Limit | null;
}

function limit(
  buckets: readonly unknown[],
  id: string,
  window: "weekly" | "5h",
  now: number
): Limit | null {
  // Count by identity before validating the value. A malformed duplicate is still ambiguous.
  const expected = `${id}-${window}`;
  const matches = buckets.filter((b) => identity.safeParse(b).data?.id === expected);
  if (matches.length !== 1) return null;
  const parsed = quota.safeParse(matches[0]);
  if (!parsed.success || parsed.data.window !== window) return null;
  // A newly full window can have no renewal yet. Keep it distinct from an invalid date.
  if (parsed.data.reset_time === undefined) {
    return { remainingFraction: parsed.data.remaining_fraction, resetsAt: null };
  }
  const reset = Date.parse(parsed.data.reset_time);
  if (!Number.isFinite(reset) || reset <= now) return null;
  return {
    remainingFraction: parsed.data.remaining_fraction,
    resetsAt: new Date(reset).toISOString(),
  };
}

function readGroups(stdout: string | null, now: number): Group[] {
  if (stdout === null) return [];
  let input: unknown;
  try {
    input = JSON.parse(stdout);
  } catch {
    // intentional-swallow: parser messages may reproduce private input.
    return [];
  }
  const parsed = usage.safeParse(input);
  if (!parsed.success) return [];
  const buckets = parsed.data.command.data.groups.flatMap(
    (g) => group.safeParse(g).data?.buckets ?? []
  );
  return GROUPS.map(({ id, models }) => {
    const weekly = limit(buckets, id, "weekly", now);
    const fiveHour = limit(buckets, id, "5h", now);
    // Both windows must allow use. One known zero suffices to rule it out.
    const availability =
      weekly?.remainingFraction === 0 || fiveHour?.remainingFraction === 0
        ? "exhausted"
        : weekly?.resetsAt && fiveHour?.resetsAt
          ? "headroom"
          : "unknown";
    return { models, availability, weekly, fiveHour };
  });
}

function overall(groups: Group[]): Availability | "unavailable" {
  if (groups.length === 0) return "unavailable";
  if (groups.some((g) => g.availability === "headroom")) return "headroom";
  return groups.every((g) => g.availability === "exhausted") ? "exhausted" : "unknown";
}

const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumSignificantDigits: 4 });
function describe(limit: Limit | null): string {
  if (!limit) return "unknown";
  const renewal = limit.resetsAt ? `renews ${limit.resetsAt}` : "renewal not reported";
  return `${percent.format(limit.remainingFraction)} left, ${renewal}`;
}

function groupText({ models, availability, weekly, fiveHour }: Group): string {
  return `${models} (${availability}) — weekly ${describe(weekly)}, five-hour ${describe(fiveHour)}.`;
}

/** The local label is independent of the live reading, including when agy is missing. */
export function antigravityPlan(stdout: string | null, recorded: boolean, now: number) {
  const groups = readGroups(stdout, now);
  const label = recorded
    ? "The plan name comes from the local setting. agy reports only limits."
    : "No local plan name is recorded. agy reports only limits.";
  const reading = groups.length
    ? groups.map(groupText).join("\n  ")
    : "Conductor cannot read limits from agy usage.";
  return {
    program: ANTIGRAVITY,
    name: "Antigravity",
    provider: "google",
    ...(recorded
      ? ({ plan: "Google AI Pro", paidBy: "plan", basis: "local-record" } as const)
      : ({ plan: null, paidBy: "unknown", basis: "unrecorded", reason: "not-recorded" } as const)),
    namedAt: null,
    availability: overall(groups),
    groups,
    how: `${label}\n  ${reading}`,
  } as const;
}

export type AntigravityPlan = ReturnType<typeof antigravityPlan>;
