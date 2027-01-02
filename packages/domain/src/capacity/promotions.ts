/**
 * Temporary usage boosts and expiring reset grants (mt#5692).
 *
 * SOURCING: no provider usage field that names a promotion, its window or its factor is verified
 * (the Claude usage cache adapter reads only `utilization.limits` and shares; the Codex adapter
 * reads rate-limit lines). So every promotion here is an operator-entered record: a public
 * announcement is a CANDIDATE, and what the operator saw on their own account is a structured
 * confirmation. Nothing here reads a clock, a file, a credential or a provider.
 *
 * The model keeps three things apart that look alike in a popup:
 * - the base plan and its natural weekly renewal (observed by the sampler, never edited here);
 * - a usage boost: a dated "up to N x" period whose real factor, pools, peak exceptions and meter
 *   basis are usually unknown;
 * - a reset grant: an individually redeemable reset with its own use-by instant, separate from
 *   the natural renewal and from the operator-supplied reset-offer evidence (`reset-offers.ts`).
 *
 * Safety rules the evaluation enforces:
 * - an "up to" factor is never applied; only a confirmed, fully proven factor on a meter known to
 *   be pre-boost is reported usable, and even then the provider meter is never rescaled;
 * - unknown pools, overlapping boosts or a meter that already includes the boost exclude it;
 * - a grant confirmation holds only within the renewal window it was made in;
 * - nothing expires by operator action: status is derived from the instant.
 *
 * Observations taken inside a boost window are isolated from calibration (see
 * `promotionalIsolator`), and that isolation outlives the boost's expiry. A reading with no
 * receipt inside a window was imported, so the sampler never had the chance to mark it.
 */
import { createHash } from "node:crypto";
import { z } from "zod";

const WEEK_MS = 7 * 86_400_000;
const EARLIEST_MS = Date.UTC(2000, 0, 1);
const LATEST_MS = Date.UTC(2100, 0, 1);
const ISO_WITH_OFFSET =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** Epoch ms, or an ISO 8601 instant with an explicit offset. A zone-less time is rejected. */
export const promotionInstant = z
  .union([z.number().int(), z.string().regex(ISO_WITH_OFFSET)])
  .transform((value, ctx) => {
    const ms = typeof value === "number" ? value : Date.parse(value);
    if (!Number.isSafeInteger(ms) || ms < EARLIEST_MS || ms >= LATEST_MS) {
      ctx.addIssue({ code: "custom", message: "instant out of range" });
      return z.NEVER;
    }
    return ms;
  });

function isTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    // intentional-swallow: an unknown zone is a validation failure, reported by the schema
    return false;
  }
}

const idText = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,47}$/);
const token = z.string().regex(/^[a-z][a-z0-9.-]{0,31}$/);
const scopeToken = z.string().regex(/^(?:all|model:[a-z][a-z0-9.-]{0,31})$/);
const SURFACES = ["web-app", "desktop-app", "mobile-app", "cli", "ide", "api"] as const;
const distinct = <T extends z.ZodType<string>>(item: T) =>
  z
    .array(item)
    .min(1)
    .max(16)
    .refine((xs) => new Set(xs).size === xs.length, "duplicate entry")
    .nullable();
const timeZone = z.string().max(64).refine(isTimeZone, "unknown IANA time zone");
const factor = z.number().gt(1).max(10);

const startSchema = z
  .strictObject({
    /** The exact start, when it was stated. */
    exact: promotionInstant.nullable(),
    /** Bounds when only a date (or nothing) is known. Null = unbounded. */
    notBefore: promotionInstant.nullable(),
    notAfter: promotionInstant.nullable(),
  })
  .refine((s) => s.exact === null || (s.notBefore === null && s.notAfter === null), {
    message: "an exact start takes no bounds",
  })
  .refine((s) => s.notBefore === null || s.notAfter === null || s.notBefore <= s.notAfter, {
    message: "notBefore is after notAfter",
  });

const boostTerms = z
  .strictObject({
    kind: z.literal("usage-boost"),
    /** The advertised "up to" factor. Never applied. */
    maxFactor: factor,
    /** A factor actually established; null = unproven. */
    provenFactor: factor.nullable(),
    /** Affected allowances (`all`, `model:<name>`); null = unknown. */
    pools: distinct(scopeToken),
    models: distinct(token),
    surfaces: distinct(z.enum(SURFACES)),
    peakExceptions: z.enum(["none", "present", "unknown"]),
    /** Whether the provider's used percent is measured against the pre-boost allowance. */
    meterBasis: z.enum(["pre-boost", "includes-boost", "unknown"]),
  })
  .refine((t) => t.provenFactor === null || t.provenFactor <= t.maxFactor, {
    message: "provenFactor exceeds maxFactor",
  });

const grantTerms = z.strictObject({
  kind: z.literal("reset-grant"),
  count: z.int().min(1).max(20).nullable(),
  /** The allowances a redemption resets; null = unknown. */
  resetScope: distinct(scopeToken),
  models: distinct(token),
  surfaces: distinct(z.enum(SURFACES)),
});

export const promotionRecordSchema = z
  .strictObject({
    id: idText,
    provider: z.enum(["anthropic", "openai"]),
    plan: token.nullable(),
    /** `public-announcement` = candidate only; `operator-observed` = seen on this account. */
    source: z.enum(["public-announcement", "operator-observed"]),
    observedAt: promotionInstant,
    /** The zone the terms were stated in; used for display only (instants are absolute). */
    timezone: timeZone,
    start: startSchema,
    /** Boost end, or the grant's use-by instant. */
    endsAt: promotionInstant,
    terms: z.discriminatedUnion("kind", [boostTerms, grantTerms]),
  })
  .refine((r) => r.endsAt > (r.start.exact ?? r.start.notBefore ?? EARLIEST_MS), {
    message: "endsAt must follow the start",
  })
  .refine((r) => r.endsAt > r.observedAt || r.source === "operator-observed", {
    message: "an announcement observed after its end is not a promotion",
  });

export type PromotionRecord = z.infer<typeof promotionRecordSchema>;

export const promotionChangeSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("record"), record: promotionRecordSchema }),
  z.strictObject({
    action: z.literal("confirm"),
    id: idText,
    confirmedAt: promotionInstant,
    /** What the operator saw on their own signed-in account. */
    availability: z.enum(["shown", "not-shown"]),
  }),
  z.strictObject({ action: z.literal("unconfirm"), id: idText }),
  z.strictObject({ action: z.literal("withdraw"), id: idText }),
]);

export type PromotionChange = z.infer<typeof promotionChangeSchema>;

/** One applied change, in the per-account append-only history. */
export interface PromotionEvent {
  readonly seq: number;
  readonly appliedAt: number;
  readonly change: PromotionChange;
}

export interface PromotionVersion {
  readonly version: number;
  readonly appliedAt: number;
  readonly record: PromotionRecord;
  /** When a later version or a withdrawal ended it; absent while it is in force. */
  readonly endedAt?: number;
}

export interface PromotionEntry {
  readonly id: string;
  readonly record: PromotionRecord;
  readonly version: number;
  /** When the current version was applied. */
  readonly recordedAt: number;
  readonly versions: readonly PromotionVersion[];
  readonly confirmation: {
    readonly version: number;
    readonly confirmedAt: number;
    readonly availability: "shown" | "not-shown";
  } | null;
  readonly withdrawnAt: number | null;
}

/** The same derived token `capacity assess` reports; never the account identifier. */
export function accountBindingFor(provider: string, accountRef: string): string {
  return createHash("sha256")
    .update(`reset-binding:${provider}:${accountRef}`)
    .digest("hex")
    .slice(0, 16);
}

/** Ends the version in force, unless a withdrawal already did. */
function endLast(versions: readonly PromotionVersion[], at: number): PromotionVersion[] {
  return versions.map((v, i) =>
    i === versions.length - 1 && v.endedAt === undefined ? { ...v, endedAt: at } : v
  );
}

/** The earliest instant a record says, or shows, that its promotion was running. */
export function earliestStart({ start, observedAt }: PromotionRecord): number {
  return (
    start.exact ??
    start.notBefore ??
    Math.min(observedAt, start.notAfter ?? Number.MAX_SAFE_INTEGER)
  );
}

export function checkPromotionBinding(binding: string): void {
  if (typeof binding !== "string" || !/^[0-9a-f]{16}$/.test(binding)) {
    throw new Error("invalid binding");
  }
}

const appliedEvent = z.strictObject({
  seq: z.int().positive(),
  appliedAt: z.int().min(EARLIEST_MS).lt(LATEST_MS),
  change: promotionChangeSchema,
});

export function foldPromotions(
  events: readonly PromotionEvent[],
  { verifyHistory = false }: { verifyHistory?: boolean } = {}
): Map<string, PromotionEntry> {
  const out = new Map<string, PromotionEntry>();
  const ordered = verifyHistory ? events : [...events].sort((a, b) => a.seq - b.seq);
  for (const [i, raw] of ordered.entries()) {
    const event = verifyHistory ? appliedEvent.parse(raw) : raw;
    const { change } = event;
    // At the export boundary a gap or impossible transition invalidates the entire snapshot.
    if (
      verifyHistory &&
      (event.seq !== i + 1 || planPromotionChange(out, change, event.appliedAt).kind !== "apply")
    )
      throw new Error("invalid promotion history");
    const prior = out.get(change.action === "record" ? change.record.id : change.id);
    if (change.action === "record") {
      const version = (prior?.version ?? 0) + 1;
      out.set(change.record.id, {
        id: change.record.id,
        record: change.record,
        version,
        recordedAt: event.appliedAt,
        versions: [
          ...endLast(prior?.versions ?? [], event.appliedAt),
          { version, appliedAt: event.appliedAt, record: change.record },
        ],
        // A confirmation binds to the terms it was made for.
        confirmation: null,
        withdrawnAt: null,
      });
      continue;
    }
    if (prior === undefined) continue;
    if (change.action === "confirm") {
      out.set(prior.id, {
        ...prior,
        confirmation: {
          version: prior.version,
          confirmedAt: change.confirmedAt,
          availability: change.availability,
        },
      });
    } else if (change.action === "unconfirm") {
      out.set(prior.id, { ...prior, confirmation: null });
    } else {
      out.set(prior.id, {
        ...prior,
        withdrawnAt: event.appliedAt,
        versions: endLast(prior.versions, event.appliedAt),
      });
    }
  }
  return out;
}

export type PromotionRejection =
  | "unknown-promotion"
  | "withdrawn"
  | "expired"
  | "confirmation-in-future"
  | "confirmation-before-observation"
  | "identity-conflict";

export type PromotionPlan =
  | {
      readonly kind: "apply";
      readonly effect: "create" | "update" | "restore" | "confirm" | "unconfirm" | "withdraw";
      readonly change: PromotionChange;
      readonly changedFields?: readonly string[];
    }
  | { readonly kind: "unchanged"; readonly reason: string }
  | { readonly kind: "rejected"; readonly reason: PromotionRejection };

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Pure: what a change would do to the current state. Used for both preview and execute. */
export function planPromotionChange(
  entries: ReadonlyMap<string, PromotionEntry>,
  change: PromotionChange,
  now: number
): PromotionPlan {
  if (change.action === "record") {
    const prior = entries.get(change.record.id);
    if (prior === undefined) return { kind: "apply", effect: "create", change };
    if (
      prior.record.provider !== change.record.provider ||
      prior.record.terms.kind !== change.record.terms.kind
    ) {
      return { kind: "rejected", reason: "identity-conflict" };
    }
    const changedFields = (Object.keys(change.record) as (keyof PromotionRecord)[]).filter(
      (key) => !same(prior.record[key], change.record[key])
    );
    if (prior.withdrawnAt !== null) {
      return { kind: "apply", effect: "restore", change, changedFields };
    }
    if (changedFields.length === 0) return { kind: "unchanged", reason: "identical-record" };
    return { kind: "apply", effect: "update", change, changedFields };
  }
  const entry = entries.get(change.id);
  if (entry === undefined) return { kind: "rejected", reason: "unknown-promotion" };
  if (change.action === "withdraw") {
    return entry.withdrawnAt === null
      ? { kind: "apply", effect: "withdraw", change }
      : { kind: "unchanged", reason: "already-withdrawn" };
  }
  if (change.action === "unconfirm") {
    return entry.confirmation === null
      ? { kind: "unchanged", reason: "not-confirmed" }
      : { kind: "apply", effect: "unconfirm", change };
  }
  if (entry.withdrawnAt !== null) return { kind: "rejected", reason: "withdrawn" };
  if (now >= entry.record.endsAt) return { kind: "rejected", reason: "expired" };
  if (change.confirmedAt > now) return { kind: "rejected", reason: "confirmation-in-future" };
  if (change.confirmedAt < entry.record.observedAt) {
    return { kind: "rejected", reason: "confirmation-before-observation" };
  }
  const c = entry.confirmation;
  if (
    c !== null &&
    c.confirmedAt === change.confirmedAt &&
    c.availability === change.availability
  ) {
    return { kind: "unchanged", reason: "identical-confirmation" };
  }
  return { kind: "apply", effect: "confirm", change };
}

export type PromotionStatus = "pending" | "start-unverified" | "active" | "expired" | "withdrawn";
export type Availability = "unconfirmed" | "shown" | "not-shown" | "needs-reconfirmation";

export interface PromotionContext {
  readonly now: number;
  /** The natural weekly renewal currently ahead (from the sampler's reading); null = unknown. */
  readonly nextRenewalAt: number | null;
}

interface CommonView {
  readonly id: string;
  readonly version: number;
  readonly source: PromotionRecord["source"];
  readonly confidence: "candidate" | "operator-reported";
  readonly status: PromotionStatus;
  readonly availability: Availability;
  readonly plan: string | null;
  readonly timezone: string;
  readonly start: PromotionRecord["start"];
  readonly observedAt: number;
}

export interface BoostView extends CommonView {
  readonly endsAt: number;
  readonly endsAtLocal: string;
  readonly endsInMs: number | null;
  /** The advertised ceiling; never applied. */
  readonly maxFactor: number;
  readonly provenFactor: number | null;
  readonly pools: readonly string[] | null;
  readonly models: readonly string[] | null;
  readonly surfaces: readonly string[] | null;
  readonly peakExceptions: "none" | "present" | "unknown";
  readonly meterBasis: "pre-boost" | "includes-boost" | "unknown";
  /** Non-null only when nothing excludes it. Informational: the meter is never rescaled. */
  readonly usableFactor: number | null;
  readonly excludedBecause: readonly string[];
}

export interface GrantView extends CommonView {
  readonly count: number | null;
  readonly resetScope: readonly string[] | null;
  readonly models: readonly string[] | null;
  readonly surfaces: readonly string[] | null;
  /**
   * `usable` holds only on these models and surfaces. `unknown` = the grant did not say, so a
   * consumer cannot assume it covers the model or surface it is about to use.
   */
  readonly usableOnlyOn: {
    readonly models: readonly string[] | "unknown";
    readonly surfaces: readonly string[] | "unknown";
  };
  readonly expiresAt: number;
  readonly expiresAtLocal: string;
  readonly expiresInMs: number | null;
  /** True when it lapses before the natural renewal; null when the renewal is unknown. */
  readonly beforeNextRenewal: boolean | null;
  /**
   * When the current version was last confirmed `shown`, whatever its age; null when it was not.
   * Unlike `usable`, it survives the weekly renewal (see `reset-strategy.ts`).
   */
  readonly confirmedShownAt: number | null;
  readonly usable: boolean;
  readonly excludedBecause: readonly string[];
  /** Never merged into the natural renewal nor into reset-offer inventory. */
  readonly separateFrom: readonly ["natural-renewal", "reset-offers"];
}

export interface PromotionsView {
  /** No provider usage field naming a promotion is verified. */
  readonly providerSignal: "none-verified";
  /** Recommendations always rank on the provider meter as read. */
  readonly headroomAdjustment: "none";
  readonly boosts: readonly BoostView[];
  readonly grants: readonly GrantView[];
  /** The largest advertised factor among live boosts. Overlaps are never multiplied. */
  readonly combinedUpTo: number | null;
  readonly uncertainty: readonly string[];
}

function statusOf(entry: PromotionEntry, now: number): PromotionStatus {
  if (entry.withdrawnAt !== null) return "withdrawn";
  const { start, endsAt } = entry.record;
  if (now >= endsAt) return "expired";
  if (start.exact !== null) return now < start.exact ? "pending" : "active";
  if (start.notAfter !== null && now >= start.notAfter) return "active";
  if (start.notBefore !== null && now < start.notBefore) return "pending";
  return "start-unverified";
}

function availabilityOf(entry: PromotionEntry, ctx: PromotionContext): Availability {
  const c = entry.confirmation;
  if (c === null) return "unconfirmed";
  if (entry.record.terms.kind === "reset-grant") {
    // A grant's availability is re-checked each renewal window: the renewal may consume or
    // change it, and nothing observable says which.
    if (ctx.nextRenewalAt === null) return "needs-reconfirmation";
    if (c.confirmedAt < ctx.nextRenewalAt - WEEK_MS) return "needs-reconfirmation";
  }
  return c.availability;
}

export interface MeterDiscount {
  readonly startsAt: number;
  readonly endsAt: number;
  readonly factor: number;
}

/** A confirmed offer that a subscription meter may already include, over one level's forecast. */
export interface MeterOffer {
  readonly endsAt: number;
  /** The proven factor, else the advertised maximum: only the far end of what is possible. */
  readonly mostFactor: number;
  /** Set only when the terms prove the factor for all use this level counts. */
  readonly proven: MeterDiscount | null;
  /** The far end of the range, for each possible start. Never a claim that it holds. */
  readonly hypothetical: readonly MeterDiscount[];
  /** Why the effect on this level is not proven; empty when it is. */
  readonly uncertain: readonly string[];
  /** False when the measurement lies inside the offer and the level renews before it ends. */
  readonly changesForecast: boolean;
}

const SUBSCRIPTION_SURFACES = ["cli", "desktop-app", "mobile-app", "web-app", "ide"] as const;
const MODEL_SCOPE = "model:";

interface ScopedMeterOffer extends MeterOffer {
  /** Private comparison only. The public forecast selects its own display fields. */
  readonly coverage: ReturnType<typeof meterCoverage>;
}

function meterCoverage({ models, pools, surfaces }: z.infer<typeof boostTerms>, scope: string) {
  // Model-specific meters count just that model, irrespective of which other
  // models are named. Unknown coverage remains different from explicit coverage.
  const counted = scope.startsWith(MODEL_SCOPE) ? scope.slice(MODEL_SCOPE.length) : null;
  // Unknown pools already have a distinct reason. All pools and an explicit
  // match cover this entire meter. Only a partial list needs its own identity.
  const partial = pools !== null && !pools.includes(ALL_POOLS) && !pools.includes(scope);
  return {
    ...(partial ? { pools: [...pools].sort() } : {}),
    models:
      models === null
        ? null
        : counted
          ? [counted]
          : models.includes(ALL_POOLS)
            ? [ALL_POOLS]
            : [...models].sort(),
    surfaces: surfaces === null ? null : SUBSCRIPTION_SURFACES.filter((s) => surfaces.includes(s)),
  };
}

/** What one offer's terms leave open about the use a level counts. */
function openTerms(terms: z.infer<typeof boostTerms>, scope: string): string[] {
  const { pools, models, surfaces, peakExceptions, meterBasis, provenFactor } = terms;
  const open: string[] = [];
  const check = (name: string, stated: readonly string[] | null, covers: boolean) => {
    if (stated === null) open.push(`${name}-unknown`);
    else if (!covers) open.push(`${name}-unproven`);
  };
  if (provenFactor === null) open.push("factor-unproven");
  check("pools", pools, pools?.some((p) => p === ALL_POOLS || p === scope) ?? false);
  check(
    "models",
    models,
    models?.some((m) => m === ALL_POOLS || `${MODEL_SCOPE}${m}` === scope) ?? false
  );
  check(
    "surfaces",
    surfaces,
    surfaces !== null && SUBSCRIPTION_SURFACES.every((s) => surfaces.includes(s))
  );
  if (peakExceptions !== "none") open.push(`peak-exceptions-${peakExceptions}`);
  if (meterBasis === "unknown") open.push("meter-basis-unknown");
  return open;
}

/**
 * The offers that may explain a level's measured rate. A subscription reading has no breakdown by
 * client or model, so an offer is proven for it only when its terms cover all of them. An expired
 * offer counts while it still overlaps the measurement. An unconfirmed or not-shown offer, one
 * that has not begun and one the meter does not include are left out: the level is then forecast
 * at its measured pace. Nothing here makes a factor usable to rescale a balance.
 */
export function claudeMeterOffers(
  entries: ReadonlyMap<string, PromotionEntry>,
  scope: string,
  {
    now,
    from,
    renewsAt,
  }: { readonly now: number; readonly from: number; readonly renewsAt: number }
): ScopedMeterOffer[] {
  return [...entries.values()].flatMap(
    ({ record, confirmation, withdrawnAt }): ScopedMeterOffer[] => {
      const { terms, start, endsAt } = record;
      if (record.provider !== "anthropic" || terms.kind !== "usage-boost") return [];
      // Personal subscription meters never count API consumption. Unknown surfaces
      // still permit a range, but an explicitly API-only offer cannot affect it.
      if (terms.surfaces?.every((surface) => surface === "api")) return [];
      if (withdrawnAt !== null || endsAt <= from || terms.meterBasis === "pre-boost") return [];
      if (
        confirmation?.availability !== "shown" ||
        confirmation.confirmedAt > now ||
        confirmation.confirmedAt < record.observedAt ||
        confirmation.confirmedAt >= endsAt ||
        (start.exact ?? start.notBefore ?? confirmation.confirmedAt) > confirmation.confirmedAt
      ) {
        return [];
      }
      const otherModelsOnly =
        scope.startsWith(MODEL_SCOPE) &&
        terms.models !== null &&
        !terms.models.some((m) => m === ALL_POOLS || `${MODEL_SCOPE}${m}` === scope);
      if (!intersects(terms.pools, [scope]) || otherModelsOnly) return [];
      // A preview may be shown before activation. Keep an uncertain start conditional
      // until the account has confirmed it at or after the latest possible start.
      const latestStart = start.exact ?? start.notAfter ?? confirmation.confirmedAt;
      const earliest = start.exact ?? start.notBefore ?? Number.NEGATIVE_INFINITY;
      const uncertain = openTerms(terms, scope);
      if (confirmation.confirmedAt < latestStart) uncertain.push("activation-unconfirmed");
      if (earliest < latestStart && from < latestStart) uncertain.push("start-unknown");
      const mostFactor = terms.provenFactor ?? terms.maxFactor;
      const at = (startsAt: number): MeterDiscount => ({ startsAt, endsAt, factor: mostFactor });
      // The cost inferred from the measurement and the cost of future work move
      // in opposite directions. A start exactly now can outlast both endpoints.
      const starts = new Set([latestStart]);
      if (uncertain.includes("start-unknown")) {
        starts.add(earliest);
        for (const boundary of [from, now]) {
          if (earliest < boundary && boundary < latestStart) starts.add(boundary);
        }
      }
      return [
        {
          endsAt,
          coverage: meterCoverage(terms, scope),
          mostFactor,
          proven: uncertain.length === 0 ? at(latestStart) : null,
          hypothetical: uncertain.length === 0 ? [] : [...starts].map(at),
          uncertain,
          // Even before expiry, a peak interval can change the cost relative to
          // the measurement. A calendar-free discount is not a bound in that case.
          changesForecast:
            terms.peakExceptions !== "none" || from < latestStart || renewsAt > endsAt,
        },
      ];
    }
  );
}

/** `2026-12-25 02:59 EST`: assembled from parts so it does not vary with the ICU version. */
export function localTime(instant: number, zone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  }).formatToParts(instant);
  const p = (type: Intl.DateTimeFormatPartTypes) => parts.find((x) => x.type === type)?.value;
  return `${p("year")}-${p("month")}-${p("day")} ${p("hour")}:${p("minute")} ${p("timeZoneName")}`;
}

const live = (s: PromotionStatus): boolean => s === "active" || s === "start-unverified";
const ALL_POOLS = "all";
/** Unknown pools may overlap anything; `all` covers every model pool. */
const intersects = (a: readonly string[] | null, b: readonly string[] | null): boolean =>
  a === null ||
  b === null ||
  a.includes(ALL_POOLS) ||
  b.includes(ALL_POOLS) ||
  a.some((x) => b.includes(x));

function common(entry: PromotionEntry, ctx: PromotionContext): CommonView {
  const availability = availabilityOf(entry, ctx);
  return {
    id: entry.id,
    version: entry.version,
    source: entry.record.source,
    confidence:
      entry.record.source === "public-announcement" && availability !== "shown"
        ? "candidate"
        : "operator-reported",
    status: statusOf(entry, ctx.now),
    availability,
    plan: entry.record.plan,
    timezone: entry.record.timezone,
    start: entry.record.start,
    observedAt: entry.record.observedAt,
  };
}

export function evaluatePromotions(
  entries: ReadonlyMap<string, PromotionEntry>,
  given: PromotionContext
): PromotionsView {
  // A renewal at or before now has already happened: it says nothing about the window now open.
  const renewalElapsed = given.nextRenewalAt !== null && given.nextRenewalAt <= given.now;
  const ctx: PromotionContext = renewalElapsed ? { ...given, nextRenewalAt: null } : given;
  const all = [...entries.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const boostEntries = all.filter((e) => e.record.terms.kind === "usage-boost");
  const liveBoosts = boostEntries.filter((e) => live(statusOf(e, ctx.now)));
  const poolsOf = (e: PromotionEntry) =>
    e.record.terms.kind === "usage-boost" ? e.record.terms.pools : null;
  const boosts: BoostView[] = boostEntries.map((entry) => {
    const base = common(entry, ctx);
    const t = entry.record.terms as Extract<PromotionRecord["terms"], { kind: "usage-boost" }>;
    const why: string[] = [];
    if (base.status === "start-unverified") why.push("start-unverified");
    else if (!live(base.status)) why.push(`status-${base.status}`);
    if (base.availability === "not-shown") why.push("not-shown");
    else if (base.availability !== "shown") {
      why.push(entry.record.source === "public-announcement" ? "candidate-only" : "unconfirmed");
    }
    if (t.provenFactor === null) why.push("factor-unproven");
    if (t.pools === null) why.push("pools-unknown");
    if (t.peakExceptions !== "none") why.push(`peak-exceptions-${t.peakExceptions}`);
    if (t.meterBasis !== "pre-boost")
      why.push(`meter-${t.meterBasis === "unknown" ? "basis-unknown" : "includes-boost"}`);
    if (
      live(base.status) &&
      liveBoosts.some((o) => o.id !== entry.id && intersects(poolsOf(o), t.pools))
    ) {
      why.push("overlapping-boosts");
    }
    return {
      ...base,
      endsAt: entry.record.endsAt,
      endsAtLocal: localTime(entry.record.endsAt, entry.record.timezone),
      endsInMs: base.status === "expired" ? null : entry.record.endsAt - ctx.now,
      maxFactor: t.maxFactor,
      provenFactor: t.provenFactor,
      pools: t.pools,
      models: t.models,
      surfaces: t.surfaces,
      peakExceptions: t.peakExceptions,
      meterBasis: t.meterBasis,
      usableFactor: why.length === 0 ? t.provenFactor : null,
      excludedBecause: why,
    };
  });
  const grants: GrantView[] = all
    .filter((e) => e.record.terms.kind === "reset-grant")
    .map((entry): GrantView => {
      const base = common(entry, ctx);
      const t = entry.record.terms as Extract<PromotionRecord["terms"], { kind: "reset-grant" }>;
      const why: string[] = [];
      if (!live(base.status)) why.push(`status-${base.status}`);
      else if (base.status === "start-unverified") why.push("start-unverified");
      if (base.availability !== "shown") why.push(`availability-${base.availability}`);
      if (t.resetScope === null) why.push("scope-unknown");
      const expired = base.status === "expired";
      return {
        ...base,
        count: t.count,
        resetScope: t.resetScope,
        models: t.models,
        surfaces: t.surfaces,
        usableOnlyOn: { models: t.models ?? "unknown", surfaces: t.surfaces ?? "unknown" },
        expiresAt: entry.record.endsAt,
        expiresAtLocal: localTime(entry.record.endsAt, entry.record.timezone),
        expiresInMs: expired ? null : entry.record.endsAt - ctx.now,
        beforeNextRenewal:
          ctx.nextRenewalAt === null ? null : entry.record.endsAt < ctx.nextRenewalAt,
        confirmedShownAt:
          entry.confirmation?.availability === "shown" ? entry.confirmation.confirmedAt : null,
        usable: why.length === 0,
        excludedBecause: why,
        separateFrom: ["natural-renewal", "reset-offers"] as const,
      };
    });
  const upTo = boosts.filter((b) => live(b.status)).map((b) => b.maxFactor);
  const uncertainty = new Set<string>([
    "No provider usage field naming a promotion is verified; every promotion here is " +
      "operator-entered and the provider meter is used as read.",
  ]);
  if (boosts.some((b) => live(b.status) && b.usableFactor === null)) {
    uncertainty.add(
      "A live boost's real effect is unverified; its advertised factor is not applied."
    );
  }
  if (grants.some((g) => g.availability === "needs-reconfirmation")) {
    uncertainty.add("A reset grant was confirmed before the current renewal window; reconfirm it.");
  }
  if (renewalElapsed) {
    uncertainty.add(
      "The renewal time given has already passed, so no grant availability is current."
    );
  } else if (ctx.nextRenewalAt === null) {
    uncertainty.add("The natural renewal is unknown, so no grant availability is current.");
  }
  if (
    grants.some(
      (g) =>
        g.usable && (g.usableOnlyOn.models === "unknown" || g.usableOnlyOn.surfaces === "unknown")
    )
  ) {
    uncertainty.add("A usable reset grant does not say which models or surfaces it covers.");
  }
  return {
    providerSignal: "none-verified",
    headroomAdjustment: "none",
    boosts,
    grants,
    combinedUpTo: upTo.length === 0 ? null : Math.max(...upTo),
    uncertainty: [...uncertainty],
  };
}

/** A boost interval whose observations are kept out of calibration. */
export interface IsolationWindow {
  readonly recordId: string;
  readonly provider: PromotionRecord["provider"];
  readonly from: number;
  readonly to: number;
  /**
   * When the sampler could mark a reading: one version of the record covered it as it was
   * observed (`from` to `to`) and was still in force when it was received (before `until`).
   */
  readonly markable: readonly {
    readonly from: number;
    readonly to: number;
    readonly until: number;
  }[];
}

/** Where the window of the last of `versions` starts. */
function windowFrom(versions: readonly PromotionVersion[]): number {
  const { start } = (versions[versions.length - 1] as PromotionVersion).record;
  // Without a stated start, a later observation says nothing against an earlier one.
  return (
    start.exact ?? start.notBefore ?? Math.min(...versions.map((v) => earliestStart(v.record)))
  );
}

/** Every non-withdrawn boost, candidates and expired ones included. */
export function isolationWindows(
  entries: ReadonlyMap<string, PromotionEntry>
): readonly IsolationWindow[] {
  return [...entries.values()]
    .filter((e) => e.withdrawnAt === null && e.record.terms.kind === "usage-boost")
    .map((e) => ({
      recordId: e.id,
      provider: e.record.provider,
      from: windowFrom(e.versions),
      to: e.record.endsAt,
      markable: e.versions.map((v, i) => ({
        from: Math.max(v.appliedAt, windowFrom(e.versions.slice(0, i + 1))),
        to: Math.min(v.endedAt ?? Number.MAX_SAFE_INTEGER, v.record.endsAt),
        until: v.endedAt ?? Number.MAX_SAFE_INTEGER,
      })),
    }));
}

/** The identity of a stored observation, without the account identifier. */
export interface ObservationKey {
  readonly provider: string;
  readonly limitId: string;
  readonly scope: string;
  readonly durationMinutes: number;
  readonly observedAt: number;
  /** Null = imported after the fact. Not part of the identity. */
  readonly receivedAt?: number | null;
}

export interface PromotionMark extends ObservationKey {
  readonly recordId: string;
}

type EffectiveWindow = Omit<IsolationWindow, "recordId">;

export const inPromotionWindow = (row: ObservationKey, w: EffectiveWindow): boolean =>
  row.provider === w.provider && row.observedAt >= w.from && row.observedAt < w.to;

/** Marks the sampler retains for one account's rows. */
export function promotionMarksFor(
  rows: readonly ObservationKey[],
  windows: readonly IsolationWindow[]
): PromotionMark[] {
  const marks: PromotionMark[] = [];
  for (const row of rows) {
    for (const w of windows) {
      if (!inPromotionWindow(row, w)) continue;
      marks.push({
        provider: row.provider,
        limitId: row.limitId,
        scope: row.scope,
        durationMinutes: row.durationMinutes,
        observedAt: row.observedAt,
        recordId: w.recordId,
      });
    }
  }
  return marks;
}

const keyOf = (r: ObservationKey): string =>
  `${r.provider}|${r.limitId}|${r.scope}|${r.durationMinutes}|${r.observedAt}`;

/**
 * Whether a stored observation belongs to a promotional period, for calibration.
 *
 * A row the sampler marked for a still-recorded boost is isolated, while the record's current
 * window still holds it; a corrected window releases the marks outside it. A row inside a window
 * that the sampler could not have marked (observed before a version covering it was in force, or
 * imported, so without receipt) carries no native account, so it is isolated for the whole
 * provider (conservative). Withdrawn records release both. Expiry releases nothing.
 */
export function promotionalIsolator(
  entriesByBinding: ReadonlyMap<string, ReadonlyMap<string, PromotionEntry>>,
  marks: readonly (PromotionMark & { readonly binding: string })[]
): (row: ObservationKey) => boolean {
  return isolateObservations(effectivePromotions(entriesByBinding, marks));
}

/** Resolve each mark against its own account before dropping account and record identity. */
export function effectivePromotions(
  entriesByBinding: ReadonlyMap<string, ReadonlyMap<string, PromotionEntry>>,
  marks: readonly (PromotionMark & { readonly binding: string })[]
) {
  const windows = new Map<string, IsolationWindow>();
  for (const [binding, entries] of entriesByBinding) {
    for (const w of isolationWindows(entries)) windows.set(`${binding}|${w.recordId}`, w);
  }
  const retained = marks.filter((m) => {
    const w = windows.get(`${m.binding}|${m.recordId}`);
    return w !== undefined && inPromotionWindow(m, w);
  });
  return { windows: [...windows.values()], marks: retained };
}

/** The same receipt and interval rules for local history and portable evidence. */
export function isolateObservations({
  windows,
  marks,
}: {
  readonly windows: readonly EffectiveWindow[];
  readonly marks: readonly ObservationKey[];
}): (row: ObservationKey) => boolean {
  const marked = new Set(marks.map(keyOf));
  const unmarkable = (row: ObservationKey, w: EffectiveWindow): boolean =>
    row.receivedAt === null ||
    // The sampler marks on receipt, against the version in force by then.
    !w.markable.some(
      (m) =>
        row.observedAt >= m.from &&
        row.observedAt < m.to &&
        (row.receivedAt ?? row.observedAt) < m.until
    );
  return (row) =>
    marked.has(keyOf(row)) || windows.some((w) => inPromotionWindow(row, w) && unmarkable(row, w));
}
