/**
 * `POST /api/conductor/claude-reading` — the Conductor page's Claude limits
 * (mt#5628).
 *
 * ## What it serves
 *
 * One read-only assessment of the HOST's signed-in Claude account, with fixed
 * inputs (`anthropic`, model `fable`) and nothing taken from the request. It
 * reuses the account-bound local collection and assessment logic behind
 * `capacity.assess`; it does not call that command, spawn the Minsky CLI, or touch
 * `resolveCallerTrust`, whose refusal of HTTP-serving processes stays intact.
 * A cockpit request is neither the CLI nor stdio MCP, so it never impersonates
 * either: this route is its own, narrower, access decision.
 *
 * ## Local version evidence and optional visit check
 *
 * An Ops record can verify the installed Claude version for a single read.
 * Otherwise Cockpit runs `claude --version` with fixed arguments, no shell,
 * a 2 s deadline and at most 256 bytes of stdout. It reuses successful command
 * results while the executable is unchanged. The daemon still needs `claude`
 * on its PATH. An unavailable executable leaves the version unknown.
 *
 * Ordinary polls stay local. On an explicit owner visit, an eligible old reading
 * can request the enrolled check through `refresh-claude-usage.ts --request`.
 * The browser supplies neither the program nor its arguments.
 *
 * ## Who may call it (decided before any collection)
 *
 *  - **Direct local**: the ordinary listener, a loopback peer and local
 *    socket, a loopback `Host`, a matching `http://` browser `Origin`, no
 *    proxy or Tailscale markers. Cockpit token/cookie auth runs upstream as
 *    for every POST.
 *  - **Verified Tailscale owner** (ask#13875): the dedicated identity
 *    listener, the configured owner login and HTTPS origin, via the same
 *    verification as ask resolution (`evaluateTailscaleOwnerForPath`), for this
 *    exact path only. A valid cockpit token never substitutes for the owner
 *    check on that listener.
 *
 * ## What leaves
 *
 * Only the fields `parseAssessment` (web/lib/conductor.ts) whitelists, with
 * `gaps` restricted to known codes. Unknown results collapse to three fixed
 * reasons; errors carry no message, path, binding or identifier. Always
 * `Cache-Control: no-store`.
 *
 * An `ok` result also carries `automaticChecks` (`stopped`, `enabled` or
 * `unknown`), computed by the assessment from the same local ledger read it
 * already makes plus `ops.json`, and bound to the signed-in account: another
 * account's ledger is `unknown`. No halt code, diagnosis, account or rearm
 * control leaves. Only an authorized `X-Minsky-Conductor-Refresh: visit` can
 * request an eligible check. `refresh` reports the request state and, where
 * known, the earliest allowed time. A request never advances an observation.
 *
 * It may also carry `notice` (mt#5799): a usage boost that Claude Code announces in
 * its local state file and the assessed account has not decided. Only its end and
 * advertised factor leave, or, when no exact times were found, one line of its
 * wording: plain text, at most 200 characters, and the only free text here.
 * Looking for it makes no request, saves nothing and never changes the reading.
 *
 * It may also carry `resetOffers`: the stored reading of the account's unused limit
 * resets, as `capacity reset-offers` last took it from the text of the usage page. What
 * leaves: a status; each offer with its scope (the whole week or a model family), its
 * expiry day and whether that day has passed; the source name, time and age of the last
 * reading, and of a later failed attempt with one of a fixed list of reasons; the uses
 * recorded between readings (scope, count, cause and the two reading times); the stale
 * limit; and `explanation`, a sentence built from those values and fixed wording, so it is
 * not free text. No account binding, page text, balance or path leaves. A reading older
 * than the limit is `stale`, none yet is `never-read`, and a store that cannot be opened
 * is `unavailable`, never a count. Looking it up makes no request and saves nothing.
 */
import type { IncomingHttpHeaders } from "http";
import type { Application } from "express";
import type {
  ObservationSummary,
  ProviderAssessment,
} from "@minsky/domain/capacity/provider-assessment";
import { readRecentReadings, withRecentHistory } from "@minsky/domain/capacity/recent-history";
import { classifyAllowancePace } from "@minsky/domain/capacity/allowance-pace";
import type { RouteTiming } from "@minsky/shared/work-outlook";
import type { ConductorPace } from "./conductor-allowance-pace";
import {
  assessClaudeReading,
  oneClaudeHistoryRead,
  OUTLOOK_DEADLINE_MS,
  projectClaudeTiming,
  type ClaudeAssessment,
} from "./conductor-claude-outlook";
import {
  collectCapacityLive,
  defaultCapacityStateDir,
  readClaudeNoticeLive,
  signedInClaudeAccount,
} from "@minsky/domain/capacity/live";
import {
  detectPromotionNotice,
  type PromotionNotice,
  type PromotionNoticeSource,
} from "@minsky/domain/capacity/promotion-notice";
import { createFilePromotionStore } from "@minsky/domain/capacity/promotion-store";
import { foldPromotions, type PromotionEvent } from "@minsky/domain/capacity/promotions";
import { createFileResetLedger } from "@minsky/domain/capacity/reset-ledger";
import { fileResetOfferLookup } from "@minsky/domain/capacity/reset-offer-assessment";
import {
  storedResetOffers,
  type ResetOfferLookup,
  type ResetOfferReport,
} from "@minsky/domain/capacity/reset-offer-reading";
import { readMarkerOutcome } from "../commands/ops/conductor-marker";
import {
  probeClaudeVersion,
  readVerifiedClaudeVersion,
  refreshPolicyOf,
} from "../adapters/shared/commands/capacity";
import { log } from "../utils/logger";
import {
  createVisitRefresh,
  reportRefreshFailure,
  requestVisitRefresh,
  visitTiming,
  type RequestRefresh,
  type VisitAssessment,
  type VisitRefresh,
} from "./conductor-claude-refresh";
import {
  claudeExecutableStamp,
  createCachedVersionReader,
  locateClaudeExecutable,
} from "./conductor-claude-version";
import {
  evaluateTailscaleOwnerForPath,
  isTailscaleIdentityListenerRequest,
  type TailscaleIdentityApprovalPolicy,
} from "./tailscale-identity-approval";

export const CONDUCTOR_CLAUDE_READING_PATH = "/api/conductor/claude-reading";

export const CONDUCTOR_CODEX_READING_PATH = "/api/conductor/codex-reading";
/** The pace plan and forecast (mt#6285); `conductor-pace.ts` serves it under this same rule. */
export const ANTIGRAVITY_READING_PATH = "/api/conductor/antigravity-reading";
export const CONDUCTOR_PACE_PATH = "/api/conductor/pace";
export const CONDUCTOR_PRIORITIES_PATH = "/api/conductor/area-priorities";
type ConductorPath =
  | typeof CONDUCTOR_PRIORITIES_PATH
  | typeof CONDUCTOR_CLAUDE_READING_PATH
  | typeof CONDUCTOR_CODEX_READING_PATH
  | typeof ANTIGRAVITY_READING_PATH
  | typeof CONDUCTOR_PACE_PATH;

const KNOWN_GAPS: ReadonlySet<string> = new Set([
  "future-evidence",
  "conflicting-evidence",
  "stale-evidence",
  "unknown-freshness",
  "unknown-usage",
  "missing-demand",
  "unknown-demand",
  "unknown-model-scope",
]);

const PROXY_MARKERS = [
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-port",
  "x-real-ip",
  "via",
  "cf-connecting-ip",
  "tailscale-user-login",
  "tailscale-funnel-request",
] as const;

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

export type ConductorUnavailableReason = "not-signed-in" | "no-reading" | "unavailable";

export interface ClaudeReadingObservation {
  allowance: { limitId: string; scope: string; durationMinutes: number };
  observedAt: number | null;
  expiresAt: number | null;
  resetAt: number | null;
  freshness: string;
  availability: string;
  applicability: string;
  reported: boolean;
  usedPercent: number | null;
  headroomPercent: number | null;
  share: number | null;
  demandPercentPoints: number | null;
  gaps: string[];
}

export interface ClaudeReading {
  kind: "assessment";
  provider: "anthropic";
  assessedAt: number;
  collection: { status: "collected" | "cached" };
  observations: ClaudeReadingObservation[];
}

/**
 * Whether the signed-in owner's automatic Claude checks are configured: `stopped`
 * (disabled or halted), `enabled` (configured, not halted; says nothing about
 * health or freshness) or `unknown`. Only an `ok` result carries it; an
 * unavailable result has no verified owner, so its state is unknown.
 */
export type ConductorAutomaticChecks = "stopped" | "enabled" | "unknown";

/**
 * A Claude usage boost that Claude Code announces and this account has not decided:
 * its end and advertised factor, or only the wording when no exact times were found.
 */
export type ConductorPromotionNotice =
  | { kind: "dated"; endsAt: number; maxFactor: number }
  | { kind: "wording"; text: string };

export type ClaudeReadingResult =
  | {
      status: "ok";
      reading: ClaudeReading;
      automaticChecks: ConductorAutomaticChecks;
      refresh?: VisitRefresh;
      /** Shared windows only, aligned to this reading and verified sign-in. */
      outlook?: RouteTiming;
      notice?: ConductorPromotionNotice;
      /** The stored reading of unused limit resets, with its age. Absent when not looked for. */
      resetOffers?: ResetOfferReport;
    }
  | { status: "unavailable"; reason: ConductorUnavailableReason };

const AUTOMATIC_CHECKS: ReadonlySet<string> = new Set(["stopped", "enabled", "unknown"]);

const UNAVAILABLE: ClaudeReadingResult = { status: "unavailable", reason: "unavailable" };

const NOT_SIGNED_IN = new Set([
  "identity-unavailable",
  "identity-missing",
  "identity-conflict",
  "unknown-account",
]);

function projectObservation(obs: ObservationSummary): ClaudeReadingObservation {
  return {
    allowance: {
      limitId: obs.allowance.limitId,
      scope: obs.allowance.scope,
      durationMinutes: obs.allowance.durationMinutes,
    },
    observedAt: obs.observedAt,
    expiresAt: obs.expiresAt,
    resetAt: obs.resetAt,
    freshness: obs.freshness,
    availability: obs.availability,
    applicability: obs.applicability,
    reported: obs.reported,
    usedPercent: obs.usedPercent,
    headroomPercent: obs.headroomPercent,
    share: obs.share,
    demandPercentPoints: obs.demandPercentPoints,
    gaps: obs.gaps.filter((gap) => KNOWN_GAPS.has(gap)),
  };
}

/** Explicit field-by-field projection; nothing else of the assessment is copied. */
export function projectClaudeReading(assessment: ClaudeAssessment): ClaudeReadingResult {
  if (assessment.provider !== "anthropic") return UNAVAILABLE;
  if (assessment.kind === "unknown") {
    if (NOT_SIGNED_IN.has(assessment.reason)) {
      return { status: "unavailable", reason: "not-signed-in" };
    }
    if (assessment.reason === "no-reading") return { status: "unavailable", reason: "no-reading" };
    return UNAVAILABLE;
  }
  const checks: unknown = assessment.automaticChecks;
  const outlook = projectClaudeTiming(assessment);
  return {
    status: "ok",
    ...(outlook && { outlook }),
    automaticChecks:
      typeof checks === "string" && AUTOMATIC_CHECKS.has(checks)
        ? (checks as ConductorAutomaticChecks)
        : "unknown",
    reading: {
      kind: "assessment",
      provider: "anthropic",
      assessedAt: assessment.assessedAt,
      collection: { status: assessment.collection.status },
      observations: assessment.observations.map(projectObservation),
    },
  };
}

export interface ConductorAccessRequest {
  method: string;
  path: string;
  originalUrl: string;
  headers: IncomingHttpHeaders;
  socket: { remoteAddress?: string; localAddress?: string; localPort?: number };
}

export interface ConductorAccessContext {
  /**
   * The ordinary listener's port when the caller knows it (the app itself does
   * not). Absent, the socket must still be a bound loopback socket that is not
   * the dedicated identity port.
   */
  readonly mainPort?: number;
  readonly identityPolicy: TailscaleIdentityApprovalPolicy | null;
}

export type ConductorAccessDecision =
  | { allowed: true; via: "local" | "tailscale" }
  | { allowed: false; reason: string };

function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const v4 = address.startsWith("::ffff:") ? address.slice(7) : address;
  return address === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4);
}

function single(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return typeof value === "string" ? value : undefined;
}

function localDecision(
  req: ConductorAccessRequest,
  ctx: ConductorAccessContext,
  path: ConductorPath
): ConductorAccessDecision {
  const deny = (reason: string): ConductorAccessDecision => ({ allowed: false, reason });
  if (req.method !== "POST") return deny("method");
  if (req.originalUrl !== req.path || req.path !== path) {
    return deny("route");
  }
  const { localPort } = req.socket;
  if (typeof localPort !== "number") return deny("listener");
  if (ctx.mainPort !== undefined && localPort !== ctx.mainPort) return deny("listener");
  if (ctx.identityPolicy && localPort === ctx.identityPolicy.backendPort) return deny("listener");
  if (!isLoopbackAddress(req.socket.remoteAddress)) return deny("peer");
  if (!isLoopbackAddress(req.socket.localAddress)) return deny("socket");
  const { headers } = req;
  if (PROXY_MARKERS.some((name) => headers[name] !== undefined)) return deny("proxy");
  const host = single(headers, "host")?.toLowerCase();
  if (!host) return deny("host");
  let hostname: string;
  try {
    hostname = new URL(`http://${host}`).hostname;
  } catch {
    // intentional-swallow: an unparseable Host is denied, never admitted
    return deny("host");
  }
  if (!LOOPBACK_HOSTNAMES.has(hostname)) return deny("host");
  if (single(headers, "origin")?.toLowerCase() !== `http://${host}`) return deny("origin");
  const fetchSite = headers["sec-fetch-site"];
  if (fetchSite !== undefined && fetchSite !== "same-origin") return deny("fetch-site");
  if (!/^application\/json(\s*;|$)/i.test(single(headers, "content-type") ?? "")) {
    return deny("content-type");
  }
  return { allowed: true, via: "local" };
}

/**
 * Decide, from the request alone, whether it can use this exact Conductor
 * route. Pure and evaluated before any read or edit. A request that arrived on the
 * dedicated identity listener is judged ONLY by the owner check.
 */
export function evaluateConductorAccess(
  req: ConductorAccessRequest,
  ctx: ConductorAccessContext,
  path: ConductorPath = CONDUCTOR_CLAUDE_READING_PATH
): ConductorAccessDecision {
  if (isTailscaleIdentityListenerRequest(req)) {
    const decision = evaluateTailscaleOwnerForPath(req, ctx.identityPolicy, path);
    return decision.allowed ? { allowed: true, via: "tailscale" } : decision;
  }
  return localDecision(req, ctx, path);
}

interface ResponseLike {
  setHeader(name: string, value: string): unknown;
  status(code: number): unknown;
  json(body: unknown): unknown;
}

export interface PromotionNoticeDeps {
  readonly read: () => Promise<PromotionNoticeSource | null>;
  readonly history: (accountBinding: string) => Promise<readonly PromotionEvent[]>;
  readonly now: () => number;
}

/**
 * What Claude Code announces and this account has not decided. The history is read only when
 * there is a notice; one that cannot be read raises no request, since the boost may already
 * have been decided.
 */
export async function claudePromotionNotice(
  accountBinding: string,
  deps: PromotionNoticeDeps
): Promise<PromotionNotice | null> {
  const source = await deps.read();
  if (source === null) return null;
  const entries = await deps
    .history(accountBinding)
    .then(foldPromotions)
    // intentional-swallow: store errors can carry paths; null means "cannot know"
    .catch(() => null);
  return detectPromotionNotice(source, entries, deps.now());
}

/**
 * The reading waits no longer than this for the notice beside it: the state file and the
 * promotion history together. One wait cannot be cut short: SQLite blocks on a locked history
 * file by itself, for at most the two seconds that `promotion-store.ts` allows.
 */
const NOTICE_DEADLINE_MS = 1_000;

const livePromotionNotice = (accountBinding: string): Promise<PromotionNotice | null> =>
  claudePromotionNotice(accountBinding, {
    read: () => readClaudeNoticeLive({ deadlineMs: NOTICE_DEADLINE_MS }),
    history: (binding) => createFilePromotionStore(defaultCapacityStateDir()).events(binding),
    now: () => Date.now(),
  });

function projectNotice(notice: PromotionNotice): ConductorPromotionNotice {
  if (notice.kind === "wording") return { kind: "wording", text: notice.text };
  const { terms, endsAt } = notice.record;
  // The detector only ever builds usage boosts; anything else would have no factor to show.
  if (terms.kind !== "usage-boost") throw new Error("not a usage boost");
  return { kind: "dated", endsAt, maxFactor: terms.maxFactor };
}

/** Adds the notice to an `ok` result. Nothing that goes wrong or takes long changes the reading. */
async function withNotice(
  result: ClaudeReadingResult,
  assessment: ProviderAssessment,
  {
    promotionNotice,
    noticeDeadlineMs = NOTICE_DEADLINE_MS,
  }: Pick<ConductorClaudeReadingDeps, "promotionNotice" | "noticeDeadlineMs">
): Promise<ClaudeReadingResult> {
  if (result.status !== "ok" || assessment.kind !== "assessment") return result;
  // Always present here: this route asks about Fable, and that assessment carries `resets`
  // whether or not the account ever used one.
  const accountBinding = assessment.resets?.accountBinding;
  if (promotionNotice === undefined || accountBinding === undefined) return result;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), noticeDeadlineMs);
  });
  try {
    const notice = await Promise.race([promotionNotice(accountBinding), expired]);
    return notice === null ? result : { ...result, notice: projectNotice(notice) };
  } catch {
    // intentional-swallow: file errors can carry paths, and no notice only means none was seen
    return result;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Adds the stored reading of unused limit resets to an `ok` result. A store that cannot be read
 * is reported inside it and changes nothing else.
 */
async function withResetOffers(
  result: ClaudeReadingResult,
  assessment: ProviderAssessment,
  lookup: ResetOfferLookup | undefined
): Promise<ClaudeReadingResult> {
  if (result.status !== "ok" || assessment.kind !== "assessment") return result;
  const accountBinding = assessment.resets?.accountBinding;
  if (lookup === undefined || accountBinding === undefined) return result;
  const resetOffers = await storedResetOffers(lookup, accountBinding, assessment.assessedAt);
  return { ...result, resetOffers };
}

/** Internal diagnostics only. Never forward a free-form reason, error or account. */
function failureStage(assessment: ProviderAssessment) {
  if (assessment.kind !== "unknown" || assessment.provider !== "anthropic") return "assessment";
  switch (assessment.reason) {
    case "version-timeout":
    case "version-interrupted":
    case "unsupported-version":
    case "store-unavailable":
    case "collector-failed":
      return assessment.reason;
    case "timeout":
      return "collection-timeout";
    case "malformed":
    case "unavailable":
    case "interrupted":
    case "too-large":
      return "local-source";
    default:
      return "assessment";
  }
}

type ClaudeReadingFailure = { stage: ReturnType<typeof failureStage> | "unexpected" };

function warnReadingFailure(event: ClaudeReadingFailure): void {
  log.warn("[cockpit] conductor Claude reading failed", event);
}

export interface ConductorClaudeReadingDeps extends ConductorAccessContext {
  readonly assess: () => Promise<VisitAssessment & ClaudeAssessment>;
  readonly requestRefresh?: RequestRefresh;
  readonly onFailure?: (event: ClaudeReadingFailure) => void;
  /** The stored readings of unused limit resets. Absent = none is reported. */
  readonly resetOffers?: ResetOfferLookup;
  /** What to raise for the assessed account. Absent = no notice is looked for. */
  readonly promotionNotice?: (accountBinding: string) => Promise<PromotionNotice | null>;
  /** How long the reading waits for `promotionNotice`; shorter in tests. */
  readonly noticeDeadlineMs?: number;
}

const cachedClaudeVersion = createCachedVersionReader({
  locate: locateClaudeExecutable,
  identify: claudeExecutableStamp,
  readVerified: readVerifiedClaudeVersion,
  readVersion: () => probeClaudeVersion(),
});

const livePace: ConductorPace = {
  history: oneClaudeHistoryRead((provider, key, at) =>
    withRecentHistory(
      (sql) => readRecentReadings(sql, provider, key, at, "allowance-pace"),
      OUTLOOK_DEADLINE_MS
    )
  ),
  classify: classifyAllowancePace,
};

/** Fixed inputs. No request field reaches the assessment or the history lookup. */
export async function liveClaudeAssessment(): Promise<VisitAssessment & ClaudeAssessment> {
  let policy: ReturnType<typeof refreshPolicyOf> = null;
  let liveFetchedAt: number | null = null;
  const assessment = await assessClaudeReading(
    {
      caller: { kind: "local", env: process.env },
      claudeVersion: cachedClaudeVersion,
      collect: async (request) => {
        const result = await collectCapacityLive(request);
        if (result.kind === "collected" && result.liveFetch?.workerPath) {
          liveFetchedAt = result.liveFetch.fetchedAt;
        }
        return result;
      },
      // The Ops enrollment is read to verify `automaticChecks`; diagnostics are not read.
      refreshPolicy: async () => {
        policy = refreshPolicyOf(readMarkerOutcome("claude-refresh.json"), {
          ops: readMarkerOutcome("ops.json"),
        });
        return policy;
      },
      now: () => Date.now(),
      resetLedger: createFileResetLedger(defaultCapacityStateDir()),
    },
    { pace: livePace, account: signedInClaudeAccount }
  );
  return visitTiming(assessment, policy, liveFetchedAt);
}

export function createConductorClaudeReadingHandler(deps: ConductorClaudeReadingDeps) {
  const report = deps.onFailure ?? warnReadingFailure;
  const refresh = deps.requestRefresh
    ? createVisitRefresh(deps.requestRefresh, reportRefreshFailure)
    : null;
  return async (req: ConductorAccessRequest, res: ResponseLike): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    const access = evaluateConductorAccess(req, deps);
    if (!access.allowed) {
      res.status(403);
      res.json({ status: "denied" });
      return;
    }
    try {
      const assessment = await deps.assess();
      const noticed = await withNotice(projectClaudeReading(assessment), assessment, deps);
      const result = await withResetOffers(noticed, assessment, deps.resetOffers);
      if (result.status === "unavailable" && result.reason === "unavailable") {
        report({ stage: failureStage(assessment) });
      }
      res.status(result.status === "ok" ? 200 : 503);
      if (result.status === "ok" && refresh) {
        const visit = req.headers["x-minsky-conductor-refresh"] === "visit";
        res.json({ ...result, refresh: refresh(assessment, visit) });
      } else {
        res.json(result);
      }
    } catch {
      report({ stage: "unexpected" });
      res.status(500);
      res.json(UNAVAILABLE);
    }
  };
}

export function mountConductorClaudeReadingRoute(
  app: Pick<Application, "post">,
  deps: Omit<ConductorClaudeReadingDeps, "assess" | "promotionNotice"> &
    Partial<Pick<ConductorClaudeReadingDeps, "assess">>
): void {
  const handler = createConductorClaudeReadingHandler({
    ...deps,
    // An injected assessment never mixes with this machine's own notice.
    ...(deps.assess === undefined && {
      requestRefresh: requestVisitRefresh,
      promotionNotice: livePromotionNotice,
      resetOffers: fileResetOfferLookup(defaultCapacityStateDir()),
    }),
    assess: deps.assess ?? liveClaudeAssessment,
  });
  app.post(CONDUCTOR_CLAUDE_READING_PATH, (req, res) => {
    void handler(req, res);
  });
}
