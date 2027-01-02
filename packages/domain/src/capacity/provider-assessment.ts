/**
 * On-demand capacity assessment for one provider (mt#5511).
 *
 * `assessProviderCapacity(input, deps)` runs one bounded local collection
 * (mt#5510) and renders it through `adviseCapacity` (mt#5505). It is advisory:
 * it never blocks work, schedules anything or changes a setting.
 *
 * Trust boundary: the input names a provider, an optional model and optional
 * estimates — never an account, path, credential or clock. Identity comes from
 * the caller's own trusted local context: the signed-in Codex app server and any named conversation, the Claude version from a fixed local probe. A caller the adapter
 * could not establish as local is refused before any probe or read.
 *
 * Output is an allowlist: allowance keys are reduced to limit, scope and window,
 * and the account reference and fingerprint are dropped, so no identity-derived
 * value leaves this function. Error text is never surfaced.
 */
import { collectCodexQuota, type CodexClient, type CodexQuota } from "./codex-quota";
import { isNearLimit } from "./claude-refresh";
import type { CapacityCollectRequest, CapacitySnapshot, CollectFailure } from "./collector";
import {
  adviseCapacity,
  type ActionKind,
  type Applicability,
  type Confidence,
  type DemandEntry,
  type Fit,
  type Forecast,
  type GapReason,
  type ModelContext,
  type Pace,
  type RiskBand,
} from "./advice";
import { accountBindingFor } from "./promotions";
import { SCOPED_MODEL_KEYS } from "./claude-source";
import type { ResetLedger } from "./reset-ledger";
import {
  analyzeResets,
  resetDemandSchema,
  resetEvidenceSchema,
  type ResetAssessment,
  type ResetDemand,
  type ResetEvidence,
  type SpentOffer,
} from "./reset-offers";
import { explainFreshness, type FreshnessReport } from "./freshness-report";
import {
  automaticChecksOf,
  nextCheckOf,
  type AutomaticChecks,
  type NextCheck,
  type RefreshPolicyState,
} from "./refresh-eligibility";
import { latestPlanEvidence, type PlanType } from "./plan-evidence";
import { allowanceIdOf, toCapacityState } from "./snapshot-cache";
import type {
  AllowanceKey,
  Availability,
  CapacityState,
  Exhaustion,
  Freshness,
  Provider,
} from "./types";

/** Provisional freshness horizon until per-source horizons are measured. */
export const ASSESSMENT_HORIZON_MS = 90_000;

const PROVIDER_LIMIT_ID: Readonly<Record<Provider, string>> = {
  openai: "codex",
  anthropic: "claude",
};
const CODEX_SESSION_ENV_KEYS = ["CODEX_THREAD_ID", "CODEX_SESSION_ID"] as const;
const ESTIMATE_KEY_PATTERN = /^([a-z][a-z0-9:.-]{0,39})\/([1-9][0-9]{0,5})$/;
const MODEL_PATTERN = /^[a-z][a-z0-9.-]{0,31}$/;
const CLAUDE_VERSION_PATTERN = /^(\d{1,4}\.\d{1,4}\.\d{1,6})(?:\s|$)/;

export type CallerTrust =
  | { readonly kind: "local"; readonly env: Readonly<Record<string, string | undefined>> }
  | { readonly kind: "untrusted" };

export interface AssessmentInput {
  readonly provider: Provider;
  /** Model name, e.g. `opus`; scoped allowances apply only when it is named. */
  readonly model?: string;
  /** Percentage points per allowance, keyed `<scope>/<durationMinutes>`; `null` = unknown. */
  readonly estimates?: Readonly<Record<string, number | null>>;
  /** Operator-supplied reset-offer evidence (mt#5579); validated here, never live. */
  readonly resetEvidence?: unknown;
  /** Work to compare under no reset, reset first and work first. */
  readonly resetDemand?: unknown;
}

export interface AssessmentDeps {
  readonly codexClient?: CodexClient;
  readonly caller: CallerTrust;
  /** Locally reported Claude Code version, or null when it cannot be read. */
  readonly claudeVersion: () => Promise<string | null>;
  readonly collect: (request: CapacityCollectRequest) => Promise<CapacitySnapshot>;
  /**
   * The opt-in Claude refresh ledger, read-only: `null` when none exists and
   * `"unreadable"` when it could not be read safely. Consulted once, and only
   * for Claude, to explain when a check could next be eligible. Omitted means
   * no ledger is known.
   */
  readonly refreshPolicy?: () => Promise<RefreshPolicyState | "unreadable" | null>;
  readonly now: () => number;
  /** Retained redemptions per subscription; absent = replay cannot be ruled out. */
  readonly resetLedger?: ResetLedger;
}

export interface AllowanceRef {
  readonly limitId: string;
  readonly scope: string;
  readonly durationMinutes: number;
}

export interface ObservationSummary {
  readonly allowance: AllowanceRef;
  readonly epoch: number;
  readonly applicability: Applicability;
  /** The fixed name of the source behind the current reading. */
  readonly source: string | null;
  readonly observedAt: number | null;
  readonly receivedAt: number | null;
  readonly expiresAt: number | null;
  readonly freshness: Freshness;
  readonly availability: Availability;
  readonly exhaustion: Exhaustion;
  readonly reported: boolean;
  readonly usedPercent: number | null;
  readonly headroomPercent: number | null;
  readonly share: number | null;
  readonly resetAt: number | null;
  readonly timeToResetMs: number | null;
  readonly sustainablePace: Pace;
  readonly demandPercentPoints: number | null;
  readonly gaps: readonly GapReason[];
}

/** Only the fixed failure code crosses the local client boundary. */
export class ClaudeVersionProbeError extends Error {
  constructor(readonly reason: "version-timeout" | "version-interrupted") {
    super(reason);
  }
}

export type AssessmentUnknownReason =
  | ClaudeVersionProbeError["reason"]
  | "untrusted-caller"
  | "identity-unavailable"
  | "invalid-request"
  | "collector-failed"
  | "unknown-account"
  | Extract<CapacitySnapshot, { kind: "unknown" }>["reason"];

export type ProviderAssessment =
  | {
      readonly kind: "assessment";
      readonly provider: Provider;
      readonly assessedAt: number;
      readonly horizon: { readonly ms: number; readonly provisional: true };
      readonly collection:
        | { readonly status: "collected" }
        | { readonly status: "cached"; readonly failure: CollectFailure };
      readonly observations: readonly ObservationSummary[];
      /** Per allowance: source, age, last known balance, whether it is safe to use, and when waiting helps. */
      readonly freshness: FreshnessReport;
      readonly scenario: {
        readonly fit: Fit;
        readonly limiting: {
          readonly allowance: AllowanceRef;
          readonly epoch: number;
          /** Null when demand meets no headroom at all (risk band `over`). */
          readonly coverage: number | null;
          readonly riskBand: RiskBand;
          readonly status: "confirmed" | "conditional";
        } | null;
        readonly forecast: Forecast;
      };
      readonly confidence: Confidence;
      readonly action: { readonly kind: ActionKind; readonly explanation: string };
      /** Present for a scoped model or when evidence or demand was supplied. */
      readonly resets?: ResetAssessment;
      /**
       * The plan the provider last reported, when it reported one. Observational only: not an
       * entitlement, not a forecast input and not a change time. Absent means unknown.
       */
      readonly availableResetCredits?: number | null;
      readonly plan?: { readonly observed: PlanType | "promax"; readonly observedAt: number };
      /**
       * Claude only, when a refresh ledger reader was supplied: whether the signed-in
       * account's automatic checks are configured. Not health or freshness.
       */
      readonly automaticChecks?: AutomaticChecks;
    }
  | {
      readonly kind: "unknown";
      readonly provider: Provider;
      readonly assessedAt: number;
      readonly reason: AssessmentUnknownReason;
      readonly explanation: string;
    };

const UNKNOWN_TEXT: Readonly<Record<AssessmentUnknownReason, string>> = {
  "untrusted-caller":
    "Capacity is only assessed for a local CLI or a local stdio MCP caller; this caller is not one.",
  "version-timeout": "The Claude Code version check timed out before capacity could be read.",
  "version-interrupted":
    "The Claude Code version check was interrupted before capacity could be read.",
  "identity-unavailable":
    "No signed-in local client could be identified (Codex: no session in the environment; " +
    "Claude: version unreadable).",
  "invalid-request": "The model name or an estimate key or value is malformed.",
  "collector-failed": "Local collection failed unexpectedly.",
  "unknown-account": "No capacity records exist for the signed-in account.",
  "unsupported-version": "This Claude Code version's usage cache format is not supported.",
  "identity-missing": "The local client's account identity is missing.",
  "identity-conflict": "Local sources name different accounts; nothing is reported.",
  "store-unavailable": "The private local snapshot store could not be opened.",
  unavailable: "The local source could not be read and no cached evidence exists.",
  interrupted: "The local read was interrupted and no cached evidence exists.",
  malformed: "The local source was malformed and no cached evidence exists.",
  "too-large": "The local source exceeded its read bound and no cached evidence exists.",
  timeout: "Collection passed its deadline and no cached evidence exists.",
  "no-reading": "The local client has not recorded a usage reading yet.",
};

/** Extracts the leading version from `claude --version` output, e.g. `2.1.353 (Claude Code)`. */
export function parseClaudeVersion(output: string): string | null {
  return CLAUDE_VERSION_PATTERN.exec(output.trim())?.[1] ?? null;
}

/** The session id, null when absent, or "conflict" when the two variables disagree. */
export function codexSessionOf(
  env: Readonly<Record<string, string | undefined>>
): string | null | "conflict" {
  const values = new Set(
    CODEX_SESSION_ENV_KEYS.map((key) => env[key]?.trim()).filter((v): v is string => !!v)
  );
  if (values.size > 1) return "conflict";
  return [...values][0] ?? null;
}

/**
 * Only an exact scoped model name is known. Any other name — an alias or a
 * variant such as `claude-fable-5` — is unknown, so it leaves every
 * model-scoped allowance uncertain instead of ruling one out.
 */
function modelContextOf(model: string | undefined): ModelContext | null {
  if (model === undefined) return { kind: "unknown" };
  const name = model.trim().toLowerCase();
  if (!MODEL_PATTERN.test(name)) return null;
  return SCOPED_MODEL_KEYS.includes(name)
    ? { kind: "known", scope: `model:${name}` }
    : { kind: "unknown" };
}

/** A failed collection's status, applied to the account whose cached readings answer. */
export function withCollectionStatus(
  state: CapacityState,
  failure: CollectFailure,
  at: number
): CapacityState {
  const availability: Availability =
    failure === "unavailable" || failure === "timeout" ? "offline" : "interrupted";
  const accounts = Object.fromEntries(
    Object.entries(state.accounts).map(([id, record]) => [
      id,
      { ...record, availability, availabilityAt: at },
    ])
  );
  return { ...state, accounts };
}

function demandOf(input: AssessmentInput): DemandEntry[] | undefined | null {
  if (input.estimates === undefined) return undefined;
  const demand: DemandEntry[] = [];
  for (const [key, value] of Object.entries(input.estimates)) {
    const match = ESTIMATE_KEY_PATTERN.exec(key);
    if (match === null) return null;
    if (value !== null && (!Number.isFinite(value) || value < 0)) return null;
    demand.push({
      limitId: PROVIDER_LIMIT_ID[input.provider],
      scope: match[1] as string,
      durationMinutes: Number(match[2]),
      percentPoints: value,
    });
  }
  return demand;
}

type LocalCollection =
  | { request: CapacityCollectRequest; snapshot: CapacitySnapshot }
  | { request: null; snapshot: CodexQuota };

export async function collectForCaller(
  provider: Provider,
  caller: Extract<CallerTrust, { kind: "local" }>,
  deps: Pick<AssessmentDeps, "codexClient" | "claudeVersion" | "collect" | "now">
): Promise<LocalCollection | null | "conflict"> {
  const collect = async (request: CapacityCollectRequest) => ({
    request,
    snapshot: await deps.collect(request),
  });
  if (provider === "openai") {
    const sessionId = codexSessionOf(caller.env);
    if (sessionId === "conflict") return "conflict";
    if (deps.codexClient) {
      return {
        request: null,
        snapshot: await collectCodexQuota(deps.codexClient, sessionId, deps.now),
      };
    }
    return sessionId === null ? null : collect({ provider, sessionId });
  }
  let version: string | null;
  try {
    version = await deps.claudeVersion();
  } catch (error) {
    // Recommendations treat probe failure as provider unavailability, not a missing client.
    if (error instanceof ClaudeVersionProbeError) throw error;
    return null;
  }
  return version === null ? null : collect({ provider, claudeVersion: version });
}

const allowanceOf = (key: AllowanceKey): AllowanceRef => ({
  limitId: key.limitId,
  scope: key.scope,
  durationMinutes: key.durationMinutes,
});

/**
 * Codex is read passively, so it has no check to schedule. For Claude the opt-in
 * refresh ledger is read once, and a failed read is `state-unreadable` rather
 * than a guess. Nothing here starts a check.
 */
async function nextCheckFor(
  provider: Provider,
  accountRef: string,
  liveFetchedAt: number | null,
  assessedAt: number,
  liveEvidence: boolean,
  deps: AssessmentDeps,
  nearLimit = false
): Promise<{ nextCheck: NextCheck; automaticChecks?: AutomaticChecks }> {
  if (provider === "openai")
    return { nextCheck: { kind: deps.codexClient ? "on-demand" : "passive" } };
  let state: RefreshPolicyState | "unreadable" | null;
  try {
    state = deps.refreshPolicy === undefined ? null : await deps.refreshPolicy();
  } catch {
    state = "unreadable";
  }
  const nextCheck = nextCheckOf({
    state,
    accountRef,
    observedAt: liveFetchedAt,
    now: assessedAt,
    liveEvidence,
    nearLimit,
  });
  // Same single ledger read; reported only when a ledger reader was supplied.
  if (deps.refreshPolicy === undefined) return { nextCheck };
  return { nextCheck, automaticChecks: automaticChecksOf(state, accountRef) };
}

export async function assessProviderCapacity(
  input: AssessmentInput,
  deps: AssessmentDeps
): Promise<ProviderAssessment> {
  const { provider } = input;
  const unknown = (reason: AssessmentUnknownReason): ProviderAssessment => ({
    kind: "unknown",
    provider,
    assessedAt: deps.now(),
    reason,
    explanation: UNKNOWN_TEXT[reason],
  });

  if (deps.caller.kind !== "local") return unknown("untrusted-caller");
  const model = modelContextOf(input.model);
  const demand = demandOf(input);
  if (model === null || demand === null) return unknown("invalid-request");

  let resetEvidence: ResetEvidence | undefined;
  let resetDemand: ResetDemand | undefined;
  if (input.resetEvidence !== undefined) {
    const parsed = resetEvidenceSchema.safeParse(input.resetEvidence);
    if (!parsed.success) return unknown("invalid-request");
    resetEvidence = parsed.data;
  }
  if (input.resetDemand !== undefined) {
    const parsed = resetDemandSchema.safeParse(input.resetDemand);
    if (!parsed.success) return unknown("invalid-request");
    resetDemand = parsed.data;
  }

  let collectionResult;
  try {
    collectionResult = await collectForCaller(provider, deps.caller, deps);
  } catch (error) {
    if (error instanceof ClaudeVersionProbeError) return unknown(error.reason);
    return unknown("collector-failed");
  }
  if (collectionResult === "conflict") return unknown("identity-conflict");
  if (collectionResult === null) return unknown("identity-unavailable");
  const { snapshot } = collectionResult;
  if (snapshot.kind === "unknown") return unknown(snapshot.reason);

  // Read after collection: evidence received during it must not count as future.
  const assessedAt = deps.now();
  const account = { provider: snapshot.provider, accountRef: snapshot.accountRef };
  const horizons = Object.fromEntries(
    snapshot.readings.map((r) => [r.source, ASSESSMENT_HORIZON_MS] as const)
  );
  const restored = toCapacityState(snapshot.readings, snapshot.accountState);
  const state =
    snapshot.kind === "cached"
      ? withCollectionStatus(restored, snapshot.failure, assessedAt)
      : restored;
  const advice = adviseCapacity(state, {
    account,
    authorizedAccounts: [account],
    model,
    ...(demand === undefined ? {} : { demand }),
    horizons,
    assessedAt,
  });
  if (advice.kind === "refused") return unknown("unknown-account");

  const { limiting } = advice.scenario;
  const scopedModel = model.kind === "known" ? model.scope.replace(/^model:/, "") : null;
  const wantsResets =
    provider === "anthropic" &&
    (scopedModel !== null || resetEvidence !== undefined || resetDemand !== undefined);
  // The same token promotions are keyed by (mt#5692).
  const accountBinding = accountBindingFor(snapshot.provider, snapshot.accountRef);
  const analyze = (
    spent: readonly SpentOffer[] | null,
    retentionFailed: boolean
  ): ResetAssessment | undefined =>
    wantsResets
      ? analyzeResets({
          now: assessedAt,
          accountBinding,
          spent,
          retentionFailed,
          model: scopedModel,
          observations: advice.observed.constraints.map((c) => ({
            scope: c.key.scope,
            durationMinutes: c.key.durationMinutes,
            freshness: c.freshness,
            availability: c.availability,
            usedPercent: c.usedPercent,
            headroomPercent: c.headroomPercent,
            share: c.share,
            resetAt: c.resetAt,
            observedAt: c.observedAt,
          })),
          evidence: resetEvidence,
          ...(resetDemand === undefined ? {} : { demand: resetDemand }),
        })
      : undefined;
  let resets: ResetAssessment | undefined;
  if (wantsResets) {
    const ledger = deps.resetLedger;
    const confirms = (resetEvidence?.confirmedUsed?.length ?? 0) > 0;
    let committed = false;
    if (ledger !== undefined && confirms) {
      // Confirmations make this a write. Read, analysis and retention happen under one ledger
      // transaction, so the answer is derived from exactly the state it leaves behind; an
      // overlapping call that spent another offer is seen, never contradicted. The analysis is
      // pure and is not run before the transaction.
      try {
        resets = await ledger.commit(accountBinding, assessedAt, (retained) => {
          const result = analyze(retained, false) as ResetAssessment;
          return { value: result, spend: result.newlySpent };
        });
        committed = true;
      } catch {
        // intentional-swallow: reported below as an explicit retention-failed issue
      }
    }
    if (!committed) {
      let spent: readonly SpentOffer[] | null = null;
      if (ledger !== undefined) {
        try {
          spent = await ledger.read(accountBinding);
        } catch {
          // intentional-swallow: unreadable retained state is reported as an issue, not a failure
          spent = null;
        }
      }
      resets = analyze(spent, false);
      // A redemption is acknowledged only once it is durably retained; otherwise a replay of
      // the same import would revive the offer.
      if (resets !== undefined && resets.newlySpent.length > 0) {
        resets = analyze(spent, true);
      }
    }
  }
  const collection: Extract<ProviderAssessment, { kind: "assessment" }>["collection"] =
    snapshot.kind === "cached"
      ? { status: "cached", failure: snapshot.failure }
      : { status: "collected" };
  const plan = latestPlanEvidence(
    snapshot.readings.map((r) => ({
      subscription: r.accountRef,
      allowance: allowanceIdOf(r),
      observedAt: r.observedAt,
      planType: r.planType ?? null,
    }))
  );
  const observations: ObservationSummary[] = advice.observed.constraints.map((c) => ({
    allowance: allowanceOf(c.key),
    epoch: c.epoch,
    applicability: c.applicability,
    source: c.source,
    observedAt: c.observedAt,
    receivedAt: c.receivedAt,
    expiresAt: c.expiresAt,
    freshness: c.freshness,
    availability: c.availability,
    exhaustion: c.exhaustion,
    reported: c.reported,
    usedPercent: c.usedPercent,
    headroomPercent: c.headroomPercent,
    share: c.share,
    resetAt: c.resetAt,
    timeToResetMs: c.timeToResetMs,
    sustainablePace: c.sustainablePace,
    demandPercentPoints: c.demandPercentPoints,
    gaps: c.gaps,
  }));
  const { nextCheck, automaticChecks } = await nextCheckFor(
    provider,
    snapshot.accountRef,
    snapshot.kind === "collected" ? (snapshot.liveFetch?.fetchedAt ?? null) : null,
    assessedAt,
    snapshot.kind === "collected" &&
      snapshot.liveFetch?.workerPath === true &&
      snapshot.liveFetch.fetchedAt !== null,
    deps,
    isNearLimit(observations.map((o) => ({ ...o.allowance, usedPercent: o.usedPercent })))
  );
  return {
    kind: "assessment",
    provider,
    assessedAt,
    horizon: { ms: ASSESSMENT_HORIZON_MS, provisional: true },
    collection,
    ...("availableResetCredits" in snapshot
      ? { availableResetCredits: snapshot.availableResetCredits }
      : {}),
    observations,
    freshness: explainFreshness({ observations, collection, nextCheck, assessedAt }),
    scenario: {
      fit: advice.scenario.fit,
      limiting:
        limiting === null
          ? null
          : {
              allowance: allowanceOf(limiting.key),
              epoch: limiting.epoch,
              coverage: Number.isFinite(limiting.coverage) ? limiting.coverage : null,
              riskBand: limiting.riskBand,
              status: limiting.status,
            },
      forecast: advice.scenario.forecast,
    },
    confidence: advice.confidence,
    action: advice.action,
    ...(resets === undefined ? {} : { resets }),
    ...(plan === null ? {} : { plan: { observed: plan.planType, observedAt: plan.observedAt } }),
    ...("livePlan" in snapshot && snapshot.livePlan ? { plan: snapshot.livePlan } : {}),
    ...(automaticChecks === undefined ? {} : { automaticChecks }),
  };
}
