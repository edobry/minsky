/**
 * Supervisor-facing flow for pre-renewal surplus advice (mt#5693): preview, advise, claim,
 * release. Every edge is injected. Preview reads only. Advice delivery and claims each decide and
 * append inside one store transaction. Nothing here launches, schedules, messages or spends.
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
  type SurplusEvent,
} from "./surplus-opportunity";

export interface SurplusDeps {
  /** Null unless telemetry is opted in; a throw is treated as unavailable. */
  readonly openStore: () => Promise<SurplusStore | null>;
  readonly readEvents: () => { readonly events: readonly SurplusEvent[]; readonly corrupt: number };
  readonly now: () => number;
  readonly newClaimId: () => string;
}

const SCRIPT = "bun scripts/offer-delegation.ts";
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

/** Read-only: assesses against recorded claims and records nothing. */
export function runSurplusPreview(args: SurplusArgs, deps: SurplusDeps): FlowResult {
  if (!SURPLUS_LABEL.test(args.supervisor)) return refuse(2, "bad-supervisor-label");
  const input = parseSurplusInput(args.input);
  if (input === null) return refuse(2, "bad-surplus-input");
  const history = deps.readEvents();
  const now = deps.now();
  const advice = assessSurplus(input, {
    supervisor: args.supervisor,
    now,
    claims: foldClaims(history.events),
  });
  const delivery = planAdviceDelivery(history.events, advice);
  return {
    exitCode: 0,
    output: renderSurplusAdvice(
      advice,
      `preview: nothing recorded; would be ${delivery.reason}${history.corrupt > 0 ? `; ${history.corrupt} unreadable rows ignored` : ""}`
    ),
  };
}

/** Delivers advice once per supervisor and job; identical advice prints one line. */
export async function runSurplusAdvice(args: SurplusArgs, deps: SurplusDeps): Promise<FlowResult> {
  if (!SURPLUS_LABEL.test(args.supervisor)) return refuse(2, "bad-supervisor-label");
  const input = parseSurplusInput(args.input);
  if (input === null) return refuse(2, "bad-surplus-input");
  const now = deps.now();
  let advice = assessSurplus(input, { supervisor: args.supervisor, now, claims: [] });
  let delivery: AdviceDelivery | null = null;
  const stored = await withStore(deps, (store) => {
    if (store === null) return "telemetry-off" as const;
    return store.update((existing) => {
      advice = assessSurplus(input, {
        supervisor: args.supervisor,
        now,
        claims: foldClaims(existing),
      });
      delivery = planAdviceDelivery(existing, advice);
      return delivery.deliver
        ? {
            type: "advised",
            supervisor: args.supervisor,
            jobKey: advice.jobKey,
            adviceKey: advice.adviceKey,
            status: advice.status,
            at: now,
          }
        : null;
    });
  });
  if (stored === "telemetry-off" || stored === "store-unavailable") {
    if (stored === "store-unavailable") {
      advice = assessSurplus(input, { supervisor: args.supervisor, now, claims: [] });
    }
    return {
      exitCode: 0,
      output: renderSurplusAdvice(
        advice,
        `advice not recorded: ${stored === "telemetry-off" ? "telemetry is off" : stored}; other supervisors' claims could not be read`
      ),
    };
  }
  if (stored === "skipped") {
    return {
      exitCode: 0,
      output: `surplus advice for ${args.supervisor}: unchanged (${advice.adviceKey})`,
    };
  }
  const reason = (delivery as AdviceDelivery | null)?.reason;
  const note =
    reason === "withdrawn"
      ? `withdrawn: the earlier suggestion no longer holds (${advice.reasons.join(", ")})`
      : stored === "recorded"
        ? null
        : `advice not recorded: ${stored}`;
  return { exitCode: 0, output: renderSurplusAdvice(advice, note) };
}

/** Atomically re-checks and reserves the job's incremental share of every applicable pool. */
export async function runClaim(args: SurplusArgs, deps: SurplusDeps): Promise<FlowResult> {
  if (!SURPLUS_LABEL.test(args.supervisor)) return refuse(2, "bad-supervisor-label");
  const input = parseSurplusInput(args.input);
  if (input === null) return refuse(2, "bad-surplus-input");
  const claimId = deps.newClaimId();
  if (!CLAIM_ID.test(claimId)) return refuse(2, "bad-claim-id");
  const now = deps.now();
  let plan: ClaimPlan | null = null;
  const stored = await withStore(deps, (store) => {
    if (store === null) return "telemetry-off" as const;
    return store.update((existing) => {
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
