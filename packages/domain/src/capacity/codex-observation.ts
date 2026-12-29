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
// Facts carried across page boundaries are comparisons only, never a current balance.
const reference = z.discriminatedUnion("field", [
  z.strictObject({ field: z.literal("plan"), at: stamp, value: tier }),
  z.strictObject({ field: z.literal("credits"), at: stamp, value: count }),
  z.strictObject({
    field: z.literal("period"),
    at: stamp,
    value: stamp,
    durationMinutes: z.int().positive().max(WEEK_MINUTES),
  }),
]);
type Reference = z.infer<typeof reference>;
const page = z.strictObject({
  references: z.array(reference),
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

export type CodexDirect =
  | Omit<ResetMeter, "passive">
  | { kind: "unavailable"; reason: "changed" | "invalid" | "client" }
  | null;

export function codexObservation(
  owner: string,
  data: CodexDirect,
  checkedAt: number
): CodexObservation {
  const failed = (reason: z.infer<typeof unavailable>["reason"]): CodexObservation => ({
    kind: "unavailable",
    binding: reason === "changed" ? null : owner,
    checkedAt,
    reason,
  });
  if (!data) return failed("client");
  if ("kind" in data) return failed(data.reason);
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

function fieldKey(ref: Reference) {
  return ref.field === "period" ? ref.durationMinutes : ref.field;
}

function knownFields(record: z.infer<typeof observed>): Reference[] {
  const at = record.observedAt;
  const entries: Reference[] = record.windows.map(({ durationMinutes, resetAt }) => ({
    field: "period",
    at,
    durationMinutes,
    value: resetAt,
  }));
  if (record.plan !== null) entries.push({ field: "plan", at, value: record.plan });
  if (record.availableResetCredits !== null)
    entries.push({ field: "credits", at, value: record.availableResetCredits });
  return entries;
}

/** Validate the same window bounds on the live path and on every private read. */
function coherent(value: CodexPage): boolean {
  const keys = new Set(value.prior ? knownFields(value.prior).map(fieldKey) : []);
  for (const ref of value.references) {
    const key = fieldKey(ref);
    if (!value.prior || keys.has(key) || ref.at >= value.prior.observedAt) return false;
    if (
      ref.field === "period" &&
      (ref.value <= ref.at || ref.value - ref.at > ref.durationMinutes * 60_000)
    )
      return false;
    keys.add(key);
  }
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

const size = (value: CodexPage) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

/** The enrolled tick is the sole writer. Archive before replacing the head. After interruption
 * an identical archive is already safe, but a different page must never be overwritten. */
export async function recordCodexObservation(
  store: CodexObservations,
  previous: CodexPage | null,
  sample: CodexObservation
) {
  const current = previous ?? { index: 0, prior: null, references: [], records: [] };
  const last = current.records.at(-1);
  if (last && sample.checkedAt < last.checkedAt) throw new Error("Codex clock moved backwards");
  if (last && Bun.deepEquals(sample, last)) return;
  const { previous: prior, references } = comparePage(current);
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
  const fresh = { index: current.index + 1, prior, references, records: [record] };
  if (!previous || size(fresh) > store.limit) throw new Error("Oversized Codex observation");
  if (!sealed) await store.write(current, current.index);
  else if (!Bun.deepEquals(sealed, current))
    throw new Error("Conflicting Codex observation archive");
  await store.write(fresh);
}

/** A sealed page and its successor must agree on the exact comparison basis. */
export function continuesCodexPage(previous: CodexPage, next: CodexPage): boolean {
  if (next.index !== previous.index + 1) return false;
  const last = previous.records.at(-1);
  const first = next.records[0];
  if (!last || !first || last.checkedAt > first.checkedAt) return false;
  const carried = comparePage(previous);
  return (
    Bun.deepEquals(next.prior, carried.previous) &&
    Bun.deepEquals(next.references, carried.references)
  );
}

export interface CodexChange {
  from: number;
  to: number;
  planChanged: boolean;
  resetCountChanged: boolean;
  periods: { durationMinutes: number; previousResetAt: number; resetAt: number }[];
}

/** Group changes only when their preceding observations were simultaneous. */
function comparePage(history: CodexPage) {
  const changes: CodexChange[] = [];
  const refs = new Map<string | number, Reference>();
  let previous = history.prior;
  for (const ref of history.references) refs.set(fieldKey(ref), ref);
  if (previous) for (const ref of knownFields(previous)) refs.set(fieldKey(ref), ref);
  for (const record of history.records) {
    if (
      record.binding !== previous?.binding ||
      (record.kind === "unavailable" && record.reason === "changed")
    ) {
      refs.clear();
      previous = null;
      changes.length = 0;
    }
    if (record.kind !== "observed") continue;
    const at = record.observedAt;
    const changed = new Map<number, CodexChange>();
    for (const ref of knownFields(record)) {
      const key = fieldKey(ref);
      const old = refs.get(key);
      refs.set(key, ref);
      if (!old || old.value === ref.value) continue;
      const delta: CodexChange = changed.get(old.at) ?? {
        from: old.at,
        to: at,
        planChanged: false,
        resetCountChanged: false,
        periods: [],
      };
      if (ref.field === "plan") delta.planChanged = true;
      if (ref.field === "credits") delta.resetCountChanged = true;
      if (ref.field === "period" && old.field === "period")
        delta.periods.push({
          durationMinutes: ref.durationMinutes,
          previousResetAt: old.value,
          resetAt: ref.value,
        });
      changed.set(old.at, delta);
    }
    changes.push(...[...changed.values()].sort((a, b) => a.from - b.from));
    previous = record;
  }
  // The preceding sample already holds every field that was known at its time.
  const latest = previous?.observedAt;
  const references = [...refs.values()].filter((ref) => ref.at !== latest);
  return { references, previous, changes };
}

/** Private, read-only view. Period boundaries changed between samples. Nothing here
 * establishes a cause, an exact time, independent corroboration or a right to start work. */
export function codexObservationView(history: CodexPage | null, owner: string, now: number) {
  const missing = { current: null, ageMs: null, changes: [] as CodexChange[] };
  const last = history?.records.at(-1);
  // A verified account conflict deliberately has no owner. Expose only its category.
  if (last?.kind === "unavailable" && last.binding === null && last.reason === "changed")
    return { ...missing, reason: "changed" };
  if (!history || !last || last.binding !== owner) return { ...missing, reason: "account" };
  if (!Number.isSafeInteger(now) || now < last.checkedAt) return { ...missing, reason: "clock" };
  const { previous, changes } = comparePage(history);
  const ageMs = previous ? now - previous.observedAt : null;
  if (last.kind === "unavailable") return { ...missing, ageMs, reason: last.reason };
  if (ageMs === null || ageMs >= CODEX_FRESH_MS || last.windows.some((w) => w.resetAt <= now))
    return { ...missing, ageMs, reason: "stale" };
  const { source, checkedAt, observedAt, plan, availableResetCredits, windows } = last;
  const current = { source, checkedAt, observedAt, plan, availableResetCredits, windows };
  return { current, ageMs, reason: null, changes };
}
