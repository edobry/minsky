/**
 * Advisory routing eligibility (mt#5585).
 *
 * `resolveEligibility(request)` answers one question: which (account, model)
 * assignments may an advisory recommendation consider for a workload, and why
 * is every other one out? It is advisory input for later ranking. It never
 * ranks by quota, dispatches, spends, switches a model or reads a clock, a
 * credential or a provider: `assessedAt` and every piece of evidence are
 * parameters.
 *
 * Trust and isolation rules:
 *
 * - **Verified identity only.** A candidate is eligible only with an identity
 *   proof from `verifyClaudeAccount` / `verifyCodexAccount` (see
 *   `fromVerifiedAccount`). Every allowance is read for that candidate's own
 *   account reference, so two subscriptions from one provider are never
 *   combined and one account's readings never reach another's output.
 * - **No identity-derived values leave.** Output names assignments by the
 *   caller's opaque handle. The account reference is dropped.
 * - **Pins never move.** A pinned assignment is the only one evaluated; if it
 *   is ineligible the answer is empty with the reason, never a substitute.
 * - **Evidence gaps are not exclusions.** Stale, unknown or missing evidence
 *   stays eligible with its gaps listed. Only fresh, applicable, exhausted
 *   evidence, an offline account, or a policy rule excludes.
 * - **Paid fallback is excluded** unless `allowPaidFallback` is true, and then
 *   ranks after every subscription assignment.
 * - **Priority is workload-only.** It is a closed enum carried through for
 *   rankers; any identity-like field is rejected, so it cannot depend on who
 *   asked.
 */
import { adviseCapacity, type Applicability, type GapReason, type ModelContext } from "./advice";
import { assessAccount } from "./assess";
import { SCOPED_MODEL_KEYS } from "./claude-source";
import { accountKeyOf, allowanceKeyOf, ownValue } from "./derive-state";
import { verifiedIdentity, type VerifiedAccount } from "./subscriptions";
import type {
  AccountRef,
  Availability,
  CapacityHorizons,
  CapacityState,
  Exhaustion,
  Freshness,
  Provider,
} from "./types";

const HANDLE_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const MODEL_PATTERN = /^[a-z][a-z0-9.-]{0,31}$/;
const MAX_CANDIDATES = 32;
const MAX_MODELS = 16;
const MAX_POLICY_ENTRIES = 64;

export type Priority = "background" | "normal" | "high";
const PRIORITIES: readonly Priority[] = ["background", "normal", "high"];

export type Billing = "subscription" | "paid";
export interface CandidateAccount {
  /** Caller-chosen opaque handle. Output uses it instead of any identity value. */
  readonly id: string;
  readonly account: AccountRef;
  /**
   * The exact object `verifyClaudeAccount` / `verifyCodexAccount` returned for
   * this account. A subscription candidate without it, or with a copy or a
   * look-alike, is excluded: identity cannot be asserted by a label.
   */
  readonly verified?: VerifiedAccount;
  readonly billing: Billing;
  /** Models this account is allowed to run. */
  readonly models: readonly string[];
}

/** Builds a candidate from an account already verified by `verifyClaudeAccount` / `verifyCodexAccount`. */
export function fromVerifiedAccount(
  id: string,
  verified: VerifiedAccount,
  models: readonly string[]
): CandidateAccount {
  return {
    id,
    account: { provider: verified.provider, accountRef: verified.accountRef },
    verified,
    billing: "subscription",
    models,
  };
}

/** Verifier-produced, and bound to the very account this candidate would read. */
function identityVerified(candidate: CandidateAccount): boolean {
  const { verified, account } = candidate;
  const issued = verifiedIdentity(verified);
  return (
    issued !== undefined &&
    issued.provider === account.provider &&
    issued.accountRef === account.accountRef
  );
}

/** Relative capability of a model. Supplied by the caller; this module invents no tiers. */
export interface ModelCapability {
  readonly provider: Provider;
  readonly model: string;
  readonly tier: number;
}

/** Selects assignments. Every given field must match; at least one is required. */
export interface Selector {
  readonly account?: string;
  readonly provider?: Provider;
  readonly model?: string;
}

export interface TemporaryPreference extends Selector {
  /** Epoch ms. A preference no longer applies at or after this instant. */
  readonly expiresAt: number;
}

export interface EligibilityRequest {
  readonly candidates: readonly CandidateAccount[];
  readonly state: CapacityState;
  readonly horizons: CapacityHorizons;
  readonly assessedAt: number;
  readonly catalog: readonly ModelCapability[];
  readonly workload: { readonly priority: Priority; readonly minCapabilityTier?: number };
  readonly exclusions?: readonly Selector[];
  readonly preferences?: readonly TemporaryPreference[];
  /** A fixed benchmark assignment: evaluated alone, never substituted. */
  readonly pin?: { readonly account: string; readonly model: string };
  /** Default false. */
  readonly allowPaidFallback?: boolean;
  /**
   * Default false. True keeps an assignment whose fresh reading says an allowance is used up, so
   * a ranker can answer "wait until it renews" instead of dropping it with no renewal time.
   */
  readonly keepExhausted?: boolean;
}

export interface EligibleWindow {
  readonly allowance: {
    readonly limitId: string;
    readonly scope: string;
    readonly durationMinutes: number;
  };
  readonly applicability: Applicability;
  /** Every source with a reading for this window in its current epoch. */
  readonly sources: readonly string[];
  readonly usedPercent: number | null;
  readonly observedAt: number | null;
  readonly receivedAt: number | null;
  readonly expiresAt: number | null;
  readonly resetAt: number | null;
  readonly freshness: Freshness;
  readonly exhaustion: Exhaustion;
  readonly availability: Availability;
  /** False when the account's latest answer did not name this window. */
  readonly reported: boolean;
  readonly gaps: readonly GapReason[];
}

/** Window-level reasons, plus assignment-level absence of evidence. */
export type EligibilityGap = GapReason | "no-windows" | "unreported-window";

export interface EligibleAssignment {
  readonly account: string;
  readonly provider: Provider;
  readonly model: string;
  readonly billing: Billing;
  /** True while a live temporary preference names this assignment. */
  readonly preferred: boolean;
  readonly windows: readonly EligibleWindow[];
  /**
   * Union of the windows' evidence gaps, sorted, plus `no-windows` when no
   * allowance applies at all and `unreported-window` when the latest answer
   * omitted one. Never empty merely because evidence is absent.
   */
  readonly gaps: readonly EligibilityGap[];
}

export type ExclusionReason =
  | "not-pinned"
  | "unverified-identity"
  | "paid-fallback"
  | "excluded"
  | "capability-unknown"
  | "below-capability"
  | "unknown-account"
  | "unavailable"
  | "exhausted";

export type PinReason = ExclusionReason | "model-not-allowed";

export interface ExcludedAssignment {
  readonly account: string;
  readonly provider: Provider;
  readonly model: string;
  readonly reason: ExclusionReason;
}

export type PinOutcome =
  | { readonly account: string; readonly model: string; readonly outcome: "eligible" }
  | {
      readonly account: string;
      readonly model: string;
      readonly outcome: "ineligible";
      readonly reason: PinReason;
    };

export type RejectReason = "invalid-request" | "unknown-account" | "duplicate-account";

export type EligibilityResult =
  | { readonly kind: "rejected"; readonly reason: RejectReason }
  | {
      readonly kind: "eligibility";
      readonly assessedAt: number;
      readonly priority: Priority;
      /** Preferred first, then subscriptions in input order, then paid fallback. */
      readonly eligible: readonly EligibleAssignment[];
      readonly excluded: readonly ExcludedAssignment[];
      readonly pin: PinOutcome | null;
      /** Selectors of preferences that had expired by `assessedAt`. */
      readonly expiredPreferences: readonly Selector[];
    };

const rejected = (reason: RejectReason): EligibilityResult => ({ kind: "rejected", reason });

const REQUEST_KEYS = new Set([
  "candidates",
  "state",
  "horizons",
  "assessedAt",
  "catalog",
  "workload",
  "exclusions",
  "preferences",
  "pin",
  "allowPaidFallback",
  "keepExhausted",
]);
const WORKLOAD_KEYS = new Set(["priority", "minCapabilityTier"]);
const SELECTOR_KEYS = new Set(["account", "provider", "model"]);
const PREFERENCE_KEYS = new Set([...SELECTOR_KEYS, "expiresAt"]);
const PIN_KEYS = new Set(["account", "model"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function hasOnly(value: unknown, keys: ReadonlySet<string>): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).every((key) => keys.has(key));
}

const isProvider = (value: unknown): value is Provider =>
  value === "openai" || value === "anthropic";
const isModel = (value: unknown): value is string =>
  typeof value === "string" && MODEL_PATTERN.test(value);
const isHandle = (value: unknown): value is string =>
  typeof value === "string" && HANDLE_PATTERN.test(value);

function validSelector(value: unknown, keys: ReadonlySet<string>): boolean {
  if (!hasOnly(value, keys)) return false;
  const { account, provider, model } = value;
  const given = [account, provider, model].filter((v) => v !== undefined).length;
  if (given === 0) return false;
  return (
    (account === undefined || isHandle(account)) &&
    (provider === undefined || isProvider(provider)) &&
    (model === undefined || isModel(model))
  );
}

function validCandidate(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const allowed = new Set(["id", "account", "verified", "billing", "models"]);
  if (!Object.keys(value).every((key) => allowed.has(key))) return false;
  const { id, account, billing, models } = value;
  return (
    isHandle(id) &&
    isRecord(account) &&
    isProvider(account.provider) &&
    typeof account.accountRef === "string" &&
    account.accountRef.length > 0 &&
    (billing === "subscription" || billing === "paid") &&
    Array.isArray(models) &&
    models.length > 0 &&
    models.length <= MAX_MODELS &&
    models.every(isModel)
  );
}

function validRequest(request: EligibilityRequest): boolean {
  const raw: unknown = request;
  if (!hasOnly(raw, REQUEST_KEYS)) return false;
  const { candidates, workload, exclusions, preferences, pin, catalog, assessedAt } = raw;
  if (typeof assessedAt !== "number" || !Number.isFinite(assessedAt)) return false;
  if (!Array.isArray(candidates) || candidates.length > MAX_CANDIDATES) return false;
  if (!candidates.every(validCandidate)) return false;
  if (!Array.isArray(catalog) || catalog.length > MAX_POLICY_ENTRIES) return false;
  const catalogOk = catalog.every(
    (c) =>
      hasOnly(c, new Set(["provider", "model", "tier"])) &&
      isProvider(c.provider) &&
      isModel(c.model) &&
      typeof c.tier === "number" &&
      Number.isFinite(c.tier)
  );
  if (!catalogOk) return false;
  if (!hasOnly(workload, WORKLOAD_KEYS)) return false;
  if (!PRIORITIES.includes(workload.priority as Priority)) return false;
  const tier = workload.minCapabilityTier;
  if (tier !== undefined && (typeof tier !== "number" || !Number.isFinite(tier))) return false;
  if (exclusions !== undefined) {
    if (!Array.isArray(exclusions) || exclusions.length > MAX_POLICY_ENTRIES) return false;
    if (!exclusions.every((e) => validSelector(e, SELECTOR_KEYS))) return false;
  }
  if (preferences !== undefined) {
    if (!Array.isArray(preferences) || preferences.length > MAX_POLICY_ENTRIES) return false;
    const ok = preferences.every(
      (p) =>
        validSelector(p, PREFERENCE_KEYS) &&
        typeof (p as Record<string, unknown>).expiresAt === "number" &&
        Number.isFinite((p as Record<string, unknown>).expiresAt)
    );
    if (!ok) return false;
  }
  if (pin !== undefined) {
    if (!hasOnly(pin, PIN_KEYS) || !isHandle(pin.account) || !isModel(pin.model)) return false;
  }
  const { allowPaidFallback: paid, keepExhausted: keep } = raw;
  return (
    (paid === undefined || typeof paid === "boolean") &&
    (keep === undefined || typeof keep === "boolean")
  );
}

/** Only an exact scoped model name has a known scope; any other name leaves scopes uncertain. */
function modelContextOf(model: string): ModelContext {
  return SCOPED_MODEL_KEYS.includes(model)
    ? { kind: "known", scope: `model:${model}` }
    : { kind: "unknown" };
}

const matches = (
  selector: Selector,
  assignment: { account: string; provider: Provider; model: string }
): boolean =>
  (selector.account === undefined || selector.account === assignment.account) &&
  (selector.provider === undefined || selector.provider === assignment.provider) &&
  (selector.model === undefined || selector.model === assignment.model);

const selectorOf = (s: Selector): Selector => ({
  ...(s.account === undefined ? {} : { account: s.account }),
  ...(s.provider === undefined ? {} : { provider: s.provider }),
  ...(s.model === undefined ? {} : { model: s.model }),
});

function windowsFor(
  candidate: CandidateAccount,
  model: string,
  request: EligibilityRequest
): EligibleWindow[] | "unknown-account" {
  const lookup = assessAccount(
    request.state,
    candidate.account,
    request.assessedAt,
    request.horizons
  );
  if (!lookup.found) return "unknown-account";
  // The account is authorized by construction: only this candidate is passed.
  const advice = adviseCapacity(request.state, {
    account: candidate.account,
    authorizedAccounts: [candidate.account],
    model: modelContextOf(model),
    horizons: request.horizons,
    assessedAt: request.assessedAt,
  });
  if (advice.kind !== "advice") return "unknown-account";
  const sourcesOf = new Map(lookup.allowances.map((v) => [allowanceKeyOf(v.key), v.sources]));
  return advice.observed.constraints.map((c) => ({
    allowance: {
      limitId: c.key.limitId,
      scope: c.key.scope,
      durationMinutes: c.key.durationMinutes,
    },
    applicability: c.applicability,
    sources: sourcesOf.get(allowanceKeyOf(c.key)) ?? [],
    usedPercent: c.usedPercent,
    observedAt: c.observedAt,
    receivedAt: c.receivedAt,
    expiresAt: c.expiresAt,
    resetAt: c.resetAt,
    freshness: c.freshness,
    exhaustion: c.exhaustion,
    availability: c.availability,
    reported: c.reported,
    // Demand is not part of eligibility, so its gaps are not this window's gaps.
    gaps: c.gaps.filter((gap) => gap !== "missing-demand" && gap !== "unknown-demand"),
  }));
}

type Verdict =
  | { readonly kind: "excluded"; readonly reason: ExclusionReason }
  | { readonly kind: "eligible"; readonly windows: readonly EligibleWindow[] };

function judge(
  candidate: CandidateAccount,
  model: string,
  request: EligibilityRequest,
  context: { catalog: Map<string, number>; paid: boolean; pinned: boolean }
): Verdict {
  const out = (reason: ExclusionReason): Verdict => ({ kind: "excluded", reason });
  const subject = { account: candidate.id, provider: candidate.account.provider, model };

  if (!context.pinned) return out("not-pinned");
  if (candidate.billing === "subscription" && !identityVerified(candidate)) {
    return out("unverified-identity");
  }
  if (candidate.billing === "paid" && !context.paid) return out("paid-fallback");
  if ((request.exclusions ?? []).some((selector) => matches(selector, subject))) {
    return out("excluded");
  }
  const required = request.workload.minCapabilityTier;
  if (required !== undefined) {
    const tier = context.catalog.get(JSON.stringify([candidate.account.provider, model]));
    if (tier === undefined) return out("capability-unknown");
    if (tier < required) return out("below-capability");
  }
  // Paid fallback has no subscription allowance to read.
  if (candidate.billing === "paid") return { kind: "eligible", windows: [] };

  const record = ownValue(request.state.accounts, accountKeyOf(candidate.account));
  if (record === undefined) return out("unknown-account");
  // Read from the account record: an offline account may have no windows at all.
  if (record.availability !== "answered") return out("unavailable");
  const windows = windowsFor(candidate, model, request);
  if (windows === "unknown-account") return out("unknown-account");
  // Evidence not yet observed and received at `assessedAt` cannot exclude.
  const available = (w: EligibleWindow) =>
    w.observedAt !== null &&
    w.receivedAt !== null &&
    w.observedAt <= request.assessedAt &&
    w.receivedAt <= request.assessedAt &&
    !w.gaps.includes("future-evidence");
  const exhausted = windows.some(
    (w) =>
      w.applicability === "applies" &&
      w.freshness === "fresh" &&
      w.exhaustion === "exhausted" &&
      available(w)
  );
  return exhausted && request.keepExhausted !== true
    ? out("exhausted")
    : { kind: "eligible", windows };
}

function gapsOf(billing: Billing, windows: readonly EligibleWindow[]): EligibilityGap[] {
  const gaps = new Set<EligibilityGap>(windows.flatMap((w) => w.gaps));
  // Paid fallback has no allowance to evidence, so absence is not a gap there.
  if (billing === "subscription") {
    if (windows.length === 0) gaps.add("no-windows");
    if (windows.some((w) => !w.reported)) gaps.add("unreported-window");
  }
  return [...gaps].sort();
}

export function resolveEligibility(request: EligibilityRequest): EligibilityResult {
  if (!validRequest(request)) return rejected("invalid-request");

  const handles = new Set(request.candidates.map((c) => c.id));
  const identities = new Set(request.candidates.map((c) => accountKeyOf(c.account)));
  if (handles.size !== request.candidates.length || identities.size !== request.candidates.length) {
    return rejected("duplicate-account");
  }
  const named = [
    ...(request.exclusions ?? []).map((s) => s.account),
    ...(request.preferences ?? []).map((s) => s.account),
    request.pin?.account,
  ];
  if (named.some((id) => id !== undefined && !handles.has(id))) return rejected("unknown-account");

  const catalog = new Map(
    request.catalog.map((c) => [JSON.stringify([c.provider, c.model]), c.tier] as const)
  );
  const paid = request.allowPaidFallback === true;
  const livePreferences = (request.preferences ?? []).filter(
    (p) => request.assessedAt < p.expiresAt
  );
  const expiredPreferences = (request.preferences ?? [])
    .filter((p) => request.assessedAt >= p.expiresAt)
    .map(selectorOf);

  const eligible: EligibleAssignment[] = [];
  const excluded: ExcludedAssignment[] = [];
  const pin = request.pin;
  let pinOutcome: PinOutcome | null = null;
  let pinSeen = false;

  for (const candidate of request.candidates) {
    for (const model of [...new Set(candidate.models)]) {
      const subject = { account: candidate.id, provider: candidate.account.provider, model };
      const pinned = pin === undefined || (pin.account === candidate.id && pin.model === model);
      const verdict = judge(candidate, model, request, { catalog, paid, pinned });
      if (pin !== undefined && pinned) {
        pinSeen = true;
        pinOutcome =
          verdict.kind === "eligible"
            ? { account: pin.account, model: pin.model, outcome: "eligible" }
            : {
                account: pin.account,
                model: pin.model,
                outcome: "ineligible",
                reason: verdict.reason,
              };
      }
      if (verdict.kind === "excluded") {
        excluded.push({ ...subject, reason: verdict.reason });
        continue;
      }
      eligible.push({
        ...subject,
        billing: candidate.billing,
        // A pin is fixed: a preference never reorders or reasons about it.
        preferred: pin === undefined && livePreferences.some((p) => matches(p, subject)),
        windows: verdict.windows,
        gaps: gapsOf(candidate.billing, verdict.windows),
      });
    }
  }
  if (pin !== undefined && !pinSeen) {
    pinOutcome = {
      account: pin.account,
      model: pin.model,
      outcome: "ineligible",
      reason: "model-not-allowed",
    };
  }

  const rank = (a: EligibleAssignment) => (a.billing === "paid" ? 2 : a.preferred ? 0 : 1);
  const ordered = eligible
    .map((assignment, index) => ({ assignment, index }))
    .sort((a, b) => rank(a.assignment) - rank(b.assignment) || a.index - b.index)
    .map(({ assignment }) => assignment);

  return {
    kind: "eligibility",
    assessedAt: request.assessedAt,
    priority: request.workload.priority,
    eligible: ordered,
    excluded,
    pin: pinOutcome,
    expiredPreferences,
  };
}
