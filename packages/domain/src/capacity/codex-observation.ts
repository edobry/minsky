/** Verified observations from the enrolled client. They never supply passive corroboration. */
import { z } from "zod";
import { PLAN_TYPES_BY_PROVIDER } from "./plan-evidence";
import { CODEX_FRESH_MS, codexWindows, type ResetMeter } from "./reset-meters";
import { WEEK_MINUTES } from "./reset-use";

const stamp = z.int().positive().max(8.64e15);
const binding = z.string().regex(/^[a-f0-9]{64}$/);
const tier = z.enum([...PLAN_TYPES_BY_PROVIDER.openai, "promax"]);
const count = z.int().nonnegative();
const window = z.strictObject({
  durationMinutes: z.int().positive().max(WEEK_MINUTES),
  usedPercent: z.number().min(0).max(100),
  resetAt: stamp,
});

const observed = z.strictObject({
  kind: z.literal("observed"),
  binding,
  source: z.literal("codex-app-server"),
  checkedAt: stamp,
  observedAt: stamp,
  plan: tier.nullable(),
  availableResetCredits: count.nullable(),
  windows: z.array(window).min(1).max(16),
});
const unavailable = z.strictObject({
  kind: z.literal("unavailable"),
  binding: binding.nullable(),
  checkedAt: stamp,
  reason: z.enum(["account", "changed", "client", "invalid", "conflict", "stale"]),
});
const entry = z.discriminatedUnion("kind", [observed, unavailable]);
const page = z.strictObject({
  index: count,
  prior: observed.nullable(),
  records: z.array(entry).min(1),
});

export type CodexObservation = z.infer<typeof entry>;
export type CodexPage = z.infer<typeof page>;
export interface CodexObservations {
  readonly limit: number;
  read(index?: number): Promise<CodexPage | null>;
  write(value: CodexPage, index?: number): Promise<void>;
}

export function parseCodexPage(raw: unknown): CodexPage {
  const result = page.safeParse(raw);
  if (!result.success || !coherent(result.data)) throw new Error("Invalid Codex observations");
  return result.data;
}

type Direct = Omit<ResetMeter, "passive">;

export function codexObservation(
  owner: string,
  data: Direct | null,
  checkedAt: number
): CodexObservation {
  const failed = (reason: z.infer<typeof unavailable>["reason"]): CodexObservation => ({
    kind: "unavailable",
    binding: owner,
    checkedAt,
    reason,
  });
  if (!data) return failed("client");
  if (!data.matched) return failed("changed");
  const plan = tier.safeParse(data.plan).data ?? null;
  if (plan && data.localPlan && plan !== data.localPlan) return failed("conflict");
  if (data.direct.some((row) => checkedAt - row.observedAt >= CODEX_FRESH_MS))
    return failed("stale");
  const valid = codexWindows(data.direct, checkedAt);
  const week = valid?.get(WEEK_MINUTES);
  if (!valid || !week) return failed("invalid");
  const windows = [...valid.values()].map(({ durationMinutes, resetAt, usedPercent }) =>
    window.parse({ durationMinutes, resetAt, usedPercent })
  );
  windows.sort((a, b) => b.durationMinutes - a.durationMinutes);
  return {
    kind: "observed",
    source: "codex-app-server",
    binding: owner,
    checkedAt,
    observedAt: week.observedAt,
    plan,
    availableResetCredits: count.safeParse(data.availableResetCredits).data ?? null,
    windows,
  };
}

/** Validate the same window bounds on the live path and on every private read. */
function coherent(value: CodexPage): boolean {
  let last = 0;
  let observedAt = 0;
  for (const record of [value.prior, ...value.records]) {
    if (!record) continue;
    if (record.checkedAt < last) return false;
    last = record.checkedAt;
    if (record.kind !== "observed") continue;
    if (record.observedAt <= observedAt) return false;
    observedAt = record.observedAt;
    const rows = record.windows.map((w) => ({
      ...w,
      observedAt,
      receivedAt: observedAt,
      limitId: "codex",
      scope: "none",
    }));
    if (!codexWindows(rows, record.checkedAt)) return false;
  }
  return true;
}

type Reading = z.infer<typeof observed>;

/** A failed read is not a new balance. An identity discontinuity ends the comparison. */
function advance(previous: Reading | null, sample: CodexObservation): Reading | null {
  if (sample.kind === "observed") return sample;
  if (sample.reason === "changed" || !sample.binding || previous?.binding !== sample.binding)
    return null;
  return previous;
}

const size = (value: CodexPage) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

/** The enrolled tick is the sole writer. Archive before replacing the head. After interruption
 * an identical archive is already safe, but a different page must never be overwritten. */
export async function recordCodexObservation(
  store: CodexObservations,
  previous: CodexPage | null,
  sample: CodexObservation
) {
  const current = previous ?? { index: 0, prior: null, records: [] };
  const last = current.records.at(-1);
  if (last && sample.checkedAt < last.checkedAt) throw new Error("Codex clock moved backwards");
  if (last && Bun.deepEquals(sample, last)) return;
  const prior = current.records.reduce<Reading | null>(advance, current.prior);
  let record = sample;
  if (sample.kind === "observed" && prior && sample.observedAt <= prior.observedAt) {
    record = {
      kind: "unavailable",
      checkedAt: sample.checkedAt,
      binding: sample.binding,
      reason: sample.observedAt === prior.observedAt ? "conflict" : "stale",
    };
  }
  const next = { ...current, records: [...current.records, record] };
  // A previous attempt may already have sealed this page before its head write failed.
  const sealed = await store.read(current.index);
  if (!sealed && size(next) <= store.limit) {
    await store.write(next);
    return;
  }
  const fresh = { index: current.index + 1, prior, records: [record] };
  if (!previous || size(fresh) > store.limit) throw new Error("Oversized Codex observation");
  if (!sealed) await store.write(current, current.index);
  else if (!Bun.deepEquals(sealed, current))
    throw new Error("Conflicting Codex observation archive");
  await store.write(fresh);
}

export interface CodexChange {
  from: number;
  to: number;
  planChanged: boolean;
  resetCountChanged: boolean;
  periods: { durationMinutes: number; previousResetAt: number; resetAt: number }[];
}

function difference(before: Reading, after: Reading): CodexChange | null {
  const planChanged = !!before.plan && !!after.plan && before.plan !== after.plan;
  const resetCountChanged =
    before.availableResetCredits !== null &&
    after.availableResetCredits !== null &&
    before.availableResetCredits !== after.availableResetCredits;
  const periods = after.windows.flatMap(({ durationMinutes, resetAt }) => {
    const old = before.windows.find((w) => w.durationMinutes === durationMinutes);
    return old && old.resetAt !== resetAt
      ? [{ durationMinutes, previousResetAt: old.resetAt, resetAt }]
      : [];
  });
  if (!planChanged && !resetCountChanged && !periods.length) return null;
  return { from: before.observedAt, to: after.observedAt, planChanged, resetCountChanged, periods };
}

/** Private, read-only view. Period boundaries changed between samples. Nothing here
 * establishes a cause, an exact time, independent corroboration or a right to start work. */
export function codexObservationView(history: CodexPage | null, owner: string, now: number) {
  const changes: CodexChange[] = [];
  const missing = { current: null, ageMs: null, changes };
  const last = history?.records.at(-1);
  if (!history || !last || last.binding !== owner) return { ...missing, reason: "account" };
  if (!Number.isSafeInteger(now) || now < last.checkedAt) return { ...missing, reason: "clock" };
  let previous = history.prior?.binding === owner ? history.prior : null;
  for (const record of history.records) {
    if (
      record.binding !== owner ||
      (record.kind === "unavailable" && record.reason === "changed")
    ) {
      previous = null;
      changes.length = 0;
      continue;
    }
    if (record.kind !== "observed") continue;
    const change = previous && difference(previous, record);
    if (change) changes.push(change);
    previous = record;
  }
  const ageMs = previous ? now - previous.observedAt : null;
  if (last.kind === "unavailable") return { ...missing, ageMs, reason: last.reason };
  if (ageMs === null || ageMs >= CODEX_FRESH_MS || last.windows.some((w) => w.resetAt <= now))
    return { ...missing, ageMs, reason: "stale" };
  const { source, checkedAt, observedAt, plan, availableResetCredits, windows } = last;
  const current = { source, checkedAt, observedAt, plan, availableResetCredits, windows };
  return { current, ageMs, reason: null, changes };
}
