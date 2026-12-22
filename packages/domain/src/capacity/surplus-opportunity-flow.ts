/**
 * Supervisor-facing flow for pre-renewal surplus advice (mt#5693): preview, advise, claim,
 * release. Every edge is injected. Preview reads only. Advice delivery and claims each decide and
 * append inside one store transaction. Nothing here launches, schedules, messages or spends.
 *
 * Claim history that cannot be fully read is never treated as empty: advice abstains and claims
 * are refused, since an unreadable row may be another supervisor's live reservation.
 */
import type { FlowResult } from "./delegation-offer-flow";
import type { SurplusStore } from "./surplus-claim-store";
import {
  assessSurplus,
  CLAIM_ID,
  foldClaims,
  parseSurplusInput,
  planAdviceDelivery,
  planClaim,
  planRelease,
  renderSurplusAdvice,
  SURPLUS_LABEL,
  type AdviceDelivery,
  type ClaimPlan,
  type SurplusAdvice,
  type SurplusEvent,
  type SurplusInput,
} from "./surplus-opportunity";

export interface SurplusDeps {
  /** Null unless telemetry is opted in; a throw is treated as unavailable. */
  readonly openStore: () => Promise<SurplusStore | null>;
  readonly readEvents: () => { readonly events: readonly SurplusEvent[]; readonly corrupt: number };
  readonly now: () => number;
  readonly newClaimId: () => string;
}

const SCRIPT = "bun scripts/offer-delegation.ts";
export const UNREADABLE_HISTORY = "claim-history-unreadable";
const refuse = (code: 1 | 2, output: string): FlowResult => ({ exitCode: code, output });

async function withStore<T>(
  deps: SurplusDeps,
  use: (store: SurplusStore | null) => T
): Promise<T | "store-unavailable"> {
  let store: SurplusStore | null = null;
  try {
    store = await deps.openStore();
    return use(store);
  } catch {
    // intentional-swallow: storage errors can carry paths; only the state is reported
    return "store-unavailable";
  } finally {
    try {
      store?.close();
    } catch {
      // intentional-swallow: a close failure cannot change what was reported
    }
  }
}

export interface SurplusArgs {
  readonly supervisor: string;
  readonly input: unknown;
}

function checked(args: SurplusArgs): SurplusInput | FlowResult {
  if (!SURPLUS_LABEL.test(args.supervisor)) return refuse(2, "bad-supervisor-label");
  return parseSurplusInput(args.input) ?? refuse(2, "bad-surplus-input");
}
const isResult = (v: SurplusInput | FlowResult): v is FlowResult => "exitCode" in v;

/** Reads the claim history without writing; unreadable or failing reads are reported as such. */
function readHistory(deps: SurplusDeps) {
  try {
    const h = deps.readEvents();
    return { events: h.events, unreadable: h.corrupt > 0 };
  } catch {
    // intentional-swallow: a read failure is reported as unreadable history, never as empty
    return { events: [] as readonly SurplusEvent[], unreadable: true };
  }
}

const assessWith = (
  input: SurplusInput,
  supervisor: string,
  now: number,
  events: readonly SurplusEvent[],
  unreadable: boolean
): SurplusAdvice =>
  assessSurplus(input, {
    supervisor,
    now,
    claims: foldClaims(events),
    claimHistoryUnreadable: unreadable,
  });

/** Read-only: assesses against recorded claims and records nothing. */
export function runSurplusPreview(args: SurplusArgs, deps: SurplusDeps): FlowResult {
  const input = checked(args);
  if (isResult(input)) return input;
  const history = readHistory(deps);
  const advice = assessWith(input, args.supervisor, deps.now(), history.events, history.unreadable);
  const delivery = planAdviceDelivery(history.events, advice);
  return {
    exitCode: 0,
    output: renderSurplusAdvice(advice, `preview: nothing recorded; would be ${delivery.reason}`),
  };
}

/** Delivers advice once per supervisor and job; identical advice prints one line. */
export async function runSurplusAdvice(args: SurplusArgs, deps: SurplusDeps): Promise<FlowResult> {
  const input = checked(args);
  if (isResult(input)) return input;
  const now = deps.now();
  let advice: SurplusAdvice | null = null;
  let delivery: AdviceDelivery | null = null;
  const stored = await withStore(deps, (store) => {
    if (store === null) return "telemetry-off" as const;
    return store.update((existing, corrupt) => {
      const decided = assessWith(input, args.supervisor, now, existing, corrupt > 0);
      advice = decided;
      delivery = planAdviceDelivery(existing, decided);
      return delivery.deliver
        ? {
            type: "advised",
            supervisor: args.supervisor,
            jobKey: decided.jobKey,
            adviceKey: decided.adviceKey,
            status: decided.status,
            hardExpiry: decided.hardExpiry,
            at: now,
          }
        : null;
    });
  });
  if (stored === "telemetry-off" || stored === "store-unavailable") {
    // Nothing is recorded, so nothing is deduplicated. Claims are still read when possible; a
    // store that would not open is treated as unreadable history.
    const history =
      stored === "store-unavailable" ? { events: [], unreadable: true } : readHistory(deps);
    const shown = assessWith(input, args.supervisor, now, history.events, history.unreadable);
    return {
      exitCode: 0,
      output: renderSurplusAdvice(
        shown,
        `advice not recorded: ${stored === "telemetry-off" ? "telemetry is off" : stored}`
      ),
    };
  }
  const decided = advice as SurplusAdvice | null;
  if (decided === null) return refuse(1, "advice not recorded");
  if (stored === "skipped") {
    return {
      exitCode: 0,
      output: `surplus advice for ${args.supervisor}: unchanged (${decided.adviceKey})`,
    };
  }
  const reason = (delivery as AdviceDelivery | null)?.reason;
  const note =
    reason === "withdrawn"
      ? `withdrawn: the earlier suggestion no longer holds (${decided.reasons.join(", ")})`
      : stored === "recorded"
        ? null
        : `advice not recorded: ${stored}`;
  return { exitCode: 0, output: renderSurplusAdvice(decided, note) };
}

/** Atomically re-checks and reserves the job's incremental share of every applicable pool. */
export async function runClaim(args: SurplusArgs, deps: SurplusDeps): Promise<FlowResult> {
  const input = checked(args);
  if (isResult(input)) return input;
  const claimId = deps.newClaimId();
  if (!CLAIM_ID.test(claimId)) return refuse(2, "bad-claim-id");
  const now = deps.now();
  let plan: ClaimPlan | null = null;
  let unreadable = false;
  const stored = await withStore(deps, (store) => {
    if (store === null) return "telemetry-off" as const;
    return store.update((existing, corrupt) => {
      if (corrupt > 0) {
        unreadable = true;
        return null;
      }
      plan = planClaim(existing, input, { supervisor: args.supervisor, now, claimId });
      return plan.kind === "claimed" ? plan.event : null;
    });
  });
  if (stored === "telemetry-off" || stored === "store-unavailable") {
    // Without the shared record no claim can be exclusive, so none is made.
    return refuse(
      1,
      `claim not recorded: ${stored === "telemetry-off" ? "telemetry is off" : stored}`
    );
  }
  if (unreadable) return refuse(1, `claim not recorded: ${UNREADABLE_HISTORY}`);
  const decided = plan as ClaimPlan | null;
  if (decided === null) return refuse(1, "claim not recorded");
  if (decided.kind === "refused") {
    return refuse(1, `${decided.reason}: ${decided.advice.recommendation}`);
  }
  if (stored !== "recorded") return refuse(1, `claim not recorded: ${stored}`);
  const event = decided.event as Extract<SurplusEvent, { type: "claimed" }>;
  return {
    exitCode: 0,
    output: [
      `claimed ${claimId} for ${args.supervisor}: ${event.pools.map((p) => `${p.pool} ${p.percent}%`).join(", ")} until ${new Date(event.expiresAt).toISOString()} (not extended; recheck after)`,
      decided.advice.recommendation,
      `release if unused: ${SCRIPT} release --supervisor ${args.supervisor} --claim-id ${claimId}`,
    ].join("\n"),
  };
}

export async function runRelease(
  args: { supervisor: string; claimId: string },
  deps: SurplusDeps
): Promise<FlowResult> {
  if (!SURPLUS_LABEL.test(args.supervisor)) return refuse(2, "bad-supervisor-label");
  if (!CLAIM_ID.test(args.claimId)) return refuse(2, "bad-claim-id");
  const now = deps.now();
  let refusal: string | null = null;
  const stored = await withStore(deps, (store) => {
    if (store === null) return "telemetry-off" as const;
    return store.update((existing) => {
      const planned = planRelease(existing, { ...args, now });
      if (typeof planned === "string") {
        refusal = planned;
        return null;
      }
      return planned;
    });
  });
  if (refusal !== null) return refuse(1, refusal);
  if (stored === "recorded") return { exitCode: 0, output: `released ${args.claimId}` };
  return refuse(
    1,
    `release not recorded: ${stored === "telemetry-off" ? "telemetry is off" : stored}`
  );
}
