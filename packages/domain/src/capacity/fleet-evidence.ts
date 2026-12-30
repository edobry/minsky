import { isDeepStrictEqual } from "node:util";
import { compareReferenceWork, type EvidenceWindow, type ReferenceQuery } from "./reference-work";
import type { RouteBudget } from "./fleet-pace";
import { FABLE_SCOPE, SHARED_SCOPE, WEEK_MINUTES } from "./reset-use";
import { HOUR_MS } from "./pace-measure";
import { paceGuide, type PaceGuide } from "./service-pace-guide";

export type Bounds = { readonly lower: number; readonly value: number; readonly upper: number };

/** Per-job service supported by this allowance, including the part
 * already accounted for in exempt demand. A disputed allocation is null. */
export type JobCredit = Bounds & { readonly exempt: Bounds };

export interface Commitment {
  readonly id: string;
  readonly resetAt: number;
  readonly reserved: number;
  /** The part already charged to this meter. */
  readonly metered: number;
  /** The unpaid portion also present in all three exempt forecasts. */
  readonly includedInExempt: number;
}

/** One verified allowance and its obligations at the same calculation time.
 * Each amount is in points of this allowance through the guide's deadline. */
export interface FundingInput {
  readonly asOf: number;
  readonly guide: PaceGuide;
  readonly commitments: readonly Commitment[] | null;
  readonly exempt: Bounds | null;
}

const amount = (value: number) => Number.isFinite(value) && value >= 0;

const unpaid = (item: Commitment) => Math.max(0, item.reserved - item.metered);

function obligations({ guide, commitments }: FundingInput) {
  if (commitments === null) return null;
  let owed = 0;
  let included = 0;
  let ordinary = 0;
  const claims = new Map<string, Commitment>();
  for (const item of commitments) {
    if (!item.id.trim() || item.resetAt !== guide.window.resetAt) return null;
    if (![item.reserved, item.metered, item.includedInExempt].every(amount)) return null;
    const previous = claims.get(item.id);
    if (previous) {
      if (
        previous.metered !== item.metered ||
        previous.reserved !== item.reserved ||
        previous.includedInExempt !== item.includedInExempt
      )
        return null;
      continue;
    }
    claims.set(item.id, item);
    const left = unpaid(item);
    if (item.includedInExempt > left) return null;
    owed += left;
    included += item.includedInExempt;
    ordinary += left - item.includedInExempt;
  }
  return amount(owed) && amount(included) && amount(ordinary)
    ? { owed, included, ordinary, claims }
    : null;
}

export interface WindowFunding {
  readonly remainingPoints: number | null;
  readonly usablePoints: number | null;
  readonly ordinaryPerHour: number | null;
  readonly committedPoints: number | null;
  readonly availablePerHour: Bounds | null;
  readonly residualPerHour: Bounds | null;
  readonly uncoveredExemptPoints: Bounds | null;
  readonly reason:
    | "missing"
    | "stale"
    | "conflict"
    | "unknown-exempt"
    | "unknown-commitment"
    | null;
}

/** Keep native stock even when the ordinary pace cannot be assigned.
 * The guide already applies the strictest reserve, plan and stop line. */
export function fundWindow(input: FundingInput) {
  return fund(input, null);
}

function protectedPoints({ window, policy }: PaceGuide) {
  const stop = Math.min(
    window.plan?.limitPercent ?? 100,
    policy?.stopLinePercent ?? 100,
    100 - (policy?.reservePoints ?? 0)
  );
  return 100 - stop;
}

// The displayed balance and ordinary guide stay native. Funding and
// overage share the intersection of all supported meter readings.
function fund(input: FundingInput, reconciled: Bounds | null): WindowFunding {
  const { asOf, guide, exempt } = input;
  const { window, until, remaining, expiresAt, pointsPerHour } = guide;
  const claims = obligations(input);
  const visible =
    Number.isSafeInteger(asOf) &&
    asOf > 0 &&
    window.observedAt !== null &&
    window.observedAt <= asOf &&
    window.receivedAt !== null &&
    window.receivedAt <= asOf;
  const remainingPoints = visible && window.usedPercent !== null ? 100 - window.usedPercent : null;
  if (
    remainingPoints === null ||
    window.coverage !== "current" ||
    expiresAt === null ||
    asOf >= expiresAt ||
    until === null ||
    until <= asOf ||
    pointsPerHour === null ||
    remaining === null
  ) {
    const reason =
      window.coverage === "missing" || window.coverage === "missed"
        ? ("missing" as const)
        : window.coverage === "unverified"
          ? ("conflict" as const)
          : ("stale" as const);
    return {
      remainingPoints,
      usablePoints: null,
      ordinaryPerHour: null,
      committedPoints: null,
      availablePerHour: null,
      residualPerHour: null,
      uncoveredExemptPoints: null,
      reason,
    };
  }
  const hours = (until - asOf) / HOUR_MS;
  const reserve = protectedPoints(guide);
  const use = (key: keyof Bounds) =>
    reconciled === null
      ? Math.min(remaining, pointsPerHour * hours)
      : guide.mode === "held" || guide.mode === "paused" || guide.mode === "observe"
        ? 0
        : Math.max(0, reconciled[key] - reserve);
  const native = {
    remainingPoints,
    availablePerHour: {
      lower: use("lower") / hours,
      value: use("value") / hours,
      upper: use("upper") / hours,
    },
    usablePoints: remaining,
    ordinaryPerHour: guide.ordinaryPerHour,
    committedPoints: claims?.owed ?? null,
  };
  const withheld = { ...native, residualPerHour: null, uncoveredExemptPoints: null };
  if (!claims) return { ...withheld, reason: "unknown-commitment" as const };
  if (
    !exempt ||
    ![exempt.lower, exempt.value, exempt.upper].every(amount) ||
    exempt.lower < claims.included ||
    exempt.lower > exempt.value ||
    exempt.value > exempt.upper
  )
    return { ...withheld, reason: "unknown-exempt" as const };

  // Keep the exempt shortfall separate from competing ordinary claims.
  const net = (stock: keyof Bounds, need: keyof Bounds) => use(stock) - exempt[need];
  const low = net("lower", "upper"),
    middle = net("value", "value"),
    high = net("upper", "lower");
  return {
    ...native,
    reason: null,
    residualPerHour: {
      lower: Math.max(0, low - claims.ordinary) / hours,
      value: Math.max(0, middle - claims.ordinary) / hours,
      upper: Math.max(0, high - claims.ordinary) / hours,
    },
    uncoveredExemptPoints: {
      lower: Math.max(0, -high),
      value: Math.max(0, -middle),
      upper: Math.max(0, -low),
    },
  };
}

/** One enrolled route with the complete set of applicable limits. The
 * workload and calculation time come from the fleet, not the price. */
export interface PricedRouteInput {
  readonly project: string;
  readonly mix: ReferenceQuery["mix"];
  readonly asOf: number;
  readonly route: ReferenceQuery["route"];
  readonly windows: readonly FundingInput[];
  readonly method: EvidenceWindow["method"];
  readonly query: ReferenceQuery | null;
  readonly receipts: readonly EvidenceWindow[];
  readonly coverage?: Parameters<typeof compareReferenceWork>[2];
}

type Report = ReturnType<typeof compareReferenceWork>;
type Period = RouteBudget["periods"][number];

function routeOf(w: PaceGuide["window"]) {
  const { scope } = w.allowance;
  if (w.program === "antigravity")
    return scope === "gemini" ? "gemini" : scope === "3p" ? "other" : null;
  if (w.program === "codex") return scope === "none" ? "codex" : null;
  if (w.program === "claude" && (scope === FABLE_SCOPE || scope === SHARED_SCOPE)) return "claude";
  return w.program === "grok" && scope === SHARED_SCOPE ? "grok" : null;
}

function datedPeriod(input: FundingInput, asOf: number): Period[] {
  const { resetAt, allowance, observedAt, receivedAt } = input.guide.window;
  if (!resetAt || !observedAt || !receivedAt || observedAt > asOf || receivedAt > asOf) return [];
  const { durationMinutes, scope } = allowance;
  const limit =
    durationMinutes === WEEK_MINUTES ? "week" : durationMinutes === 300 ? "short" : null;
  if (!limit) return [];
  return [
    {
      startAt: resetAt - durationMinutes * 60_000,
      endAt: resetAt,
      limit,
      scope: scope === FABLE_SCOPE ? "model" : "shared",
      observedAt,
      remainingPoints: fundWindow(input).remainingPoints,
    },
  ];
}

function units(rate: Bounds, price: Bounds): Bounds {
  return {
    lower: rate.lower / price.upper,
    value: rate.value / price.value,
    upper: rate.upper / price.lower,
  };
}
function minimum(items: readonly (Bounds | null)[]): Bounds | null {
  if (!items.length || items.some((item) => item === null)) return null;
  const min = (key: keyof Bounds) => Math.min(...items.map((item) => item?.[key] ?? Infinity));
  const result = { lower: min("lower"), value: min("value"), upper: min("upper") };
  return amount(result.upper) &&
    result.lower >= 0 &&
    result.lower <= result.value &&
    result.value <= result.upper
    ? result
    : null;
}

// With one claimant the remaining budget has a unique owner. When
// several compete for a partial payment, do not invent a priority.
export function shareOf(part: number, total: number, stock: number) {
  if (part === 0 || stock <= 0) return 0;
  if (stock >= total) return part;
  return total === part ? stock : null;
}

function jobCredits(input: FundingInput, available: Bounds, hours: number, price: Bounds) {
  const obligationsAtRead = obligations(input);
  const { exempt } = input;
  const funded = new Map<string, JobCredit | null>();
  if (!obligationsAtRead || !exempt) return funded;
  const { ordinary, claims } = obligationsAtRead;
  for (const claim of claims.values()) {
    const included = claim.includedInExempt / hours;
    const due = (unpaid(claim) - claim.includedInExempt) / hours;
    function credit(stock: number, demand: number) {
      const covered = shareOf(included, demand, stock);
      const extra = shareOf(due, ordinary / hours, stock - demand);
      return covered === null || extra === null ? null : { covered, total: covered + extra };
    }
    const low = credit(available.lower, exempt.upper / hours);
    const central = credit(available.value, exempt.value / hours);
    const high = credit(available.upper, exempt.lower / hours);
    if (!low || !central || !high) {
      funded.set(claim.id, null);
      continue;
    }
    funded.set(claim.id, {
      ...units({ lower: low.total, value: central.total, upper: high.total }, price),
      exempt: units({ lower: low.covered, value: central.covered, upper: high.covered }, price),
    });
  }
  return funded;
}

function priceWindow(input: FundingInput, native: WindowFunding, price: Bounds) {
  const { guide, exempt } = input;
  const { until, remaining } = guide;
  if (
    native.remainingPoints === null ||
    !native.availablePerHour ||
    remaining === null ||
    !until ||
    price.lower <= 0 ||
    !amount(price.upper)
  )
    return null;
  const hours = (until - input.asOf) / HOUR_MS;
  const reserve = protectedPoints(guide);
  const funded = native.reason
    ? new Map<string, JobCredit | null>()
    : jobCredits(input, native.availablePerHour, hours, price);
  return {
    funded,
    available: units(native.availablePerHour, price),
    residual: native.residualPerHour && units(native.residualPerHour, price),
    exempt:
      exempt && native.reason !== "unknown-exempt"
        ? units(
            {
              lower: exempt.lower / hours,
              value: exempt.value / hours,
              upper: exempt.upper / hours,
            },
            price
          )
        : null,
    limit:
      guide.mode === "held" || guide.mode === "paused"
        ? ("eligibility" as const)
        : reserve > 0
          ? ("reserve" as const)
          : guide.window.allowance.durationMinutes === WEEK_MINUTES
            ? ("week" as const)
            : ("short" as const),
  };
}

// A quote only pays for the exact working horizon and restrictions in
// the native guide. Re-evaluate its arithmetic at the same source time.
function consistent({ asOf, guide }: FundingInput) {
  const { window, policy, notice, mode } = guide;
  const expected = paceGuide({
    now: asOf,
    window,
    direction: policy,
    notice,
    discretionary: mode === "available",
    pausedPreviously: mode === "paused",
  });
  // limitGuide may suppress priority and shorten the validity of a
  // reviewed plan. Neither operation creates extra funding.
  return (
    guide.expiresAt !== null &&
    Number.isSafeInteger(guide.expiresAt) &&
    expected.expiresAt !== null &&
    guide.expiresAt <= expected.expiresAt &&
    isDeepStrictEqual(guide, { ...expected, expiresAt: guide.expiresAt, priority: guide.priority })
  );
}

function balanceReason(issue: Report["balanceIssues"][number] | undefined) {
  if (issue === "expired" || issue === "older-than-evidence") return "stale" as const;
  if (issue === "invalid-balance" || issue === "counter-conflict") return "conflict" as const;
  return "missing" as const;
}

/** Project the same reference unit through every applicable allowance.
 * Return comparison details and original points privately for inspection. */
export function priceRoute(input: PricedRouteInput) {
  const { query: q, windows, mix, route, asOf, method } = input;
  const subject = windows[0]?.guide.window.subject;
  const resource = subject ? JSON.stringify([route, subject]) : "";
  // The meter can predate the calculation that attached an obligation.
  // Keep that observation alone if the proposal came from another time.
  const native = windows.map<WindowFunding>((w) =>
    w.asOf === asOf
      ? fundWindow(w)
      : {
          ...fundWindow({ ...w, asOf, commitments: null, exempt: null }),
          usablePoints: null,
          ordinaryPerHour: null,
          availablePerHour: null,
          reason: "conflict" as const,
        }
  );
  const base: RouteBudget = {
    route,
    resource,
    mixId: mix.id,
    observedAt: asOf,
    validUntil: asOf,
    periods: windows.flatMap((w) => datedPeriod(w, asOf)),
    available: null,
    exempt: null,
    residual: null,
    bindingLimit: null,
    reason: null,
  };
  function result(source: RouteBudget, comparison: Report | null = null) {
    return { source, native, comparison };
  }
  const omit = (reason: RouteBudget["reason"], report: Report | null = null) =>
    result({ ...base, reason }, report);
  if (!windows.length || !subject || base.periods.length !== windows.length) return omit("missing");
  if (!q) return omit("unconverted");
  if (!q.limits.length) return omit("missing");
  if (!q.eligible || windows.some((w) => w.guide.mode === "observe")) return omit("ineligible");
  if (
    q.project !== input.project ||
    !isDeepStrictEqual(q.mix, mix) ||
    q.route !== route ||
    q.asOf !== asOf ||
    q.subscription !== subject ||
    q.limits.length !== windows.length ||
    windows.some(
      (w) =>
        w.asOf !== asOf || w.guide.window.subject !== subject || routeOf(w.guide.window) !== route
    )
  )
    return omit("conflict");
  const matches = q.limits.map((l) =>
    windows.find((w) => {
      const { allowance: a, observedAt, resetAt } = w.guide.window;
      return (
        a.limitId === l.limitId &&
        a.durationMinutes === l.durationMinutes &&
        a.scope === l.scope &&
        resetAt === l.resetAt &&
        observedAt === l.observedAt &&
        fundWindow(w).remainingPoints === l.remainingPoints
      );
    })
  );
  if (matches.some((m) => !m) || new Set(matches).size !== windows.length) return omit("conflict");
  if (native.some((n) => n.usablePoints === null)) return omit("stale");
  if (q.validUntil <= asOf) return omit("stale");
  if (!windows.every(consistent)) return omit("conflict");
  let report: Report;
  try {
    report = compareReferenceWork(q, input.receipts, input.coverage);
  } catch (error) {
    // A missing mix, invalid period or duplicated allowance invalidates
    // only this comparison. Unexpected failures still reach the caller.
    if (!(error instanceof RangeError)) throw error;
    return omit("conflict");
  }
  // Resolve each balance even if there are too few accepted jobs to
  // estimate a price. A disputed meter shows only the original reading.
  const balances = matches.map((w, i) => {
    if (!w) return null;
    const stock = report.stocks[i];
    const item = stock
      ? fund(w, stock)
      : {
          ...fundWindow(w),
          usablePoints: null,
          availablePerHour: null,
          residualPerHour: null,
          uncoveredExemptPoints: null,
          reason: balanceReason(report.balanceIssues[i]),
        };
    native[windows.indexOf(w)] = item;
    return item;
  });
  const priced = report[method];
  if (priced.supportDisputed) return omit("conflict", report);
  const issue = report.balanceIssues.find((r) => r !== null);
  if (issue)
    return omit(issue === "unknown-precision" ? "unconverted" : balanceReason(issue), report);
  if (!priced.capacity) return omit("unconverted", report);
  const converted: NonNullable<ReturnType<typeof priceWindow>>[] = [];
  for (const [i, w] of matches.entries()) {
    const price = priced.limits[i]?.price,
      funded = balances[i];
    if (!w || !funded || !price) return omit("unconverted", report);
    const value = priceWindow(w, funded, price);
    if (!value) return omit("unconverted", report);
    converted.push(value);
  }
  const available = minimum(converted.map((v) => v.available));
  if (!available) return omit("unconverted", report);
  const exempt = minimum(converted.map((v) => v.exempt));
  const residual = exempt && minimum(converted.map((v) => v.residual));
  // A job must be funded by name in every applicable window. Amounts
  // from different jobs cannot fill each other's missing allowances.
  const funded = new Map<string, JobCredit | null>();
  for (const id of converted[0]?.funded.keys() ?? []) {
    if (!converted.every((v) => v.funded.has(id))) continue;
    const credit = minimum(converted.map((v) => v.funded.get(id) ?? null));
    const included = minimum(converted.map((v) => v.funded.get(id)?.exempt ?? null));
    funded.set(id, credit && included ? { ...credit, exempt: included } : null);
  }
  const bindingLimit = converted.find((v) => v.available.value === available.value)?.limit ?? null;
  const validUntil = Math.min(
    report.validUntil,
    ...windows.map((w) => Math.min(w.guide.expiresAt ?? asOf, w.guide.until ?? asOf))
  );
  return result(
    {
      ...base,
      validUntil,
      available,
      funded,
      exempt,
      residual,
      bindingLimit,
      reason: !exempt ? "unknown-exempt" : !residual ? "unknown-commitment" : null,
    },
    report
  );
}
