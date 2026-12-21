/**
 * The supervisor-facing flow around a delegation offer (mt#5592): offer, acknowledge, status.
 *
 * Every edge is injected: the recommendation call, the offer store, the worker-interval and
 * telemetry reads, and the clock. The flow launches nothing and messages nobody; it prints
 * what it was asked for and records only closed facts under the opted-in telemetry switch.
 * The delivery decision and its append, and the acknowledgment check and its append, each run
 * inside one store transaction, so concurrent callers cannot both act on the same prior state.
 */
import { ID_SHAPES, type TelemetryEvent, type WaitEvent } from "./decision-telemetry";
import {
  buildOffer,
  compareToManual,
  deliveredEvent,
  OFFER_CHOICES,
  planAcknowledgment,
  planDelivery,
  renderOffer,
  requestedAtFrom,
  trackAdoption,
  type CaptureView,
  type DeliveryPlan,
  type ManualBaseline,
  type OfferChoice,
  type OfferEvent,
} from "./delegation-offer";
import { SUPERVISOR_LABEL, type OfferStore } from "./delegation-offer-store";
import type { WorkerLedgerRead } from "./worker-intervals";

export interface FlowDeps {
  /** The actual local recommendation: its response, with `telemetry` when capture was asked. */
  readonly recommend: (request: Record<string, unknown>) => Promise<object>;
  /** Null unless telemetry is opted in; a throw is treated as unavailable. */
  readonly openOffers: () => Promise<OfferStore | null>;
  readonly readOffers: () => { readonly events: readonly OfferEvent[]; readonly corrupt: number };
  readonly readIntervals: () => WorkerLedgerRead;
  readonly readTelemetry: () => readonly TelemetryEvent[];
  readonly now: () => number;
}

export interface FlowResult {
  /** 0 done, 1 refused with a stated reason, 2 bad arguments. */
  readonly exitCode: 0 | 1 | 2;
  readonly output: string;
}

const refuse = (code: 1 | 2, reason: string): FlowResult => ({ exitCode: code, output: reason });

export interface OfferArgs {
  readonly supervisor: string;
  /** Parameters for `capacity.recommend`; `intent` is always forced to `decide`. */
  readonly request: Record<string, unknown>;
  /** Retries the named decision; the same as `decisionId` inside `request`, never both different. */
  readonly decisionId?: string;
  readonly kind?: string;
  readonly size?: string;
}

async function withStore<T>(
  deps: FlowDeps,
  use: (store: OfferStore | null) => T
): Promise<T | "store-unavailable"> {
  let store: OfferStore | null = null;
  try {
    store = await deps.openOffers();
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

export async function runOffer(args: OfferArgs, deps: FlowDeps): Promise<FlowResult> {
  if (!SUPERVISOR_LABEL.test(args.supervisor)) return refuse(2, "bad-supervisor-label");
  if (args.decisionId !== undefined) {
    if (!ID_SHAPES.decision.test(args.decisionId)) return refuse(2, "bad-decision-id");
    const inRequest = args.request.decisionId;
    if (inRequest !== undefined && inRequest !== args.decisionId) {
      return refuse(2, "conflicting-decision-id");
    }
  }
  const request = {
    ...args.request,
    ...(args.decisionId === undefined ? {} : { decisionId: args.decisionId }),
    intent: "decide",
  };
  const response = (await deps.recommend(request)) as Record<string, unknown>;
  const { telemetry, ...advice } = response;
  const offer = buildOffer({
    advice,
    capture: telemetry as CaptureView | undefined,
    request,
    ...(args.kind === undefined ? {} : { kind: args.kind }),
    ...(args.size === undefined ? {} : { size: args.size }),
  });
  const text = (plan: DeliveryPlan | null, note: string) => {
    const body = renderOffer(offer, plan?.changed ?? null);
    return note === "" ? body : `${body}\n${note}`;
  };
  const unchanged = `offer ${offer.decisionId}: unchanged since the last notice to ${args.supervisor} (${offer.noticeKey})`;
  if (offer.decisionId === null) return { exitCode: 0, output: text(null, "") };
  const decisionId = offer.decisionId;

  let plan: DeliveryPlan | null = null;
  const stored = await withStore(deps, (store) => {
    if (store === null) return "telemetry-off" as const;
    return store.update((existing) => {
      plan = planDelivery(existing, offer, args.supervisor);
      return plan.deliver
        ? deliveredEvent({ ...offer, decisionId }, args.supervisor, deps.now())
        : null;
    });
  });
  if (stored === "telemetry-off" || stored === "store-unavailable") {
    // Nothing could be compared or recorded; say so rather than suppressing or pretending.
    return {
      exitCode: 0,
      output: text(
        null,
        `delivery not recorded: ${stored === "telemetry-off" ? "telemetry is off" : stored}`
      ),
    };
  }
  const decided = plan as DeliveryPlan | null;
  if (stored === "skipped") return { exitCode: 0, output: unchanged };
  return {
    exitCode: 0,
    output: text(decided, stored === "recorded" ? "" : `delivery not recorded: ${stored}`),
  };
}

export interface AckArgs {
  readonly decisionId: string;
  readonly supervisor: string;
  readonly choice: string;
}

/** Records the supervisor's choice against the latest notice delivered to them, if it offered it. */
export async function runAcknowledge(args: AckArgs, deps: FlowDeps): Promise<FlowResult> {
  if (!ID_SHAPES.decision.test(args.decisionId)) return refuse(2, "bad-decision-id");
  if (!SUPERVISOR_LABEL.test(args.supervisor)) return refuse(2, "bad-supervisor-label");
  if (!(OFFER_CHOICES as readonly string[]).includes(args.choice)) return refuse(2, "bad-choice");
  let refusal: string | null = null;
  const stored = await withStore(deps, (store) => {
    if (store === null) return "telemetry-off" as const;
    return store.update((existing) => {
      const planned = planAcknowledgment(existing, {
        decisionId: args.decisionId,
        supervisor: args.supervisor,
        choice: args.choice as OfferChoice,
        at: deps.now(),
      });
      if (typeof planned === "string") {
        refusal = planned;
        return null;
      }
      return planned;
    });
  });
  if (refusal !== null) return refuse(1, refusal);
  if (stored === "recorded") {
    return { exitCode: 0, output: `acknowledged ${args.decisionId}: ${args.choice}` };
  }
  return refuse(
    1,
    `acknowledgment not recorded: ${stored === "telemetry-off" ? "telemetry is off" : stored}`
  );
}

export interface StatusArgs {
  readonly decisionId: string;
  readonly manual?: ManualBaseline;
}

export function runStatus(args: StatusArgs, deps: FlowDeps): FlowResult {
  if (!ID_SHAPES.decision.test(args.decisionId)) return refuse(2, "bad-decision-id");
  const offers = deps.readOffers();
  const intervals = deps.readIntervals();
  const telemetry = deps.readTelemetry();
  const waits = telemetry.filter((e): e is WaitEvent => e.kind !== "observation");
  const track = trackAdoption({
    decisionId: args.decisionId,
    requestedAt: requestedAtFrom(telemetry, args.decisionId),
    offers: offers.events,
    intervals: intervals.records,
    waits,
  });
  return {
    exitCode: 0,
    output: JSON.stringify(
      {
        track,
        ...(args.manual === undefined ? {} : { comparison: compareToManual(track, args.manual) }),
        evidence: {
          offerRowsCorrupt: offers.corrupt,
          workerRowsCorrupt: intervals.corruptEvents,
          workerEventsInconsistent: intervals.inconsistentEvents,
        },
      },
      null,
      2
    ),
  };
}
