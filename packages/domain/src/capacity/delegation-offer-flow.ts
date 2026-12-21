/**
 * The supervisor-facing flow around a delegation offer (mt#5592): offer, acknowledge, status.
 *
 * Every edge is injected: the recommendation call, the offer store, the worker-interval and
 * telemetry reads, and the clock. The flow launches nothing and messages nobody; it prints
 * what it was asked for and records only enum facts under the opted-in telemetry switch.
 */
import { ID_SHAPES, type TelemetryEvent, type WaitEvent } from "./decision-telemetry";
import {
  buildOffer,
  compareToManual,
  OFFER_CHOICES,
  planDelivery,
  renderOffer,
  requestedAtFrom,
  trackAdoption,
  type CaptureView,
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
  readonly kind?: string;
  readonly size?: string;
}

export async function runOffer(args: OfferArgs, deps: FlowDeps): Promise<FlowResult> {
  if (!SUPERVISOR_LABEL.test(args.supervisor)) return refuse(2, "bad-supervisor-label");
  const response = (await deps.recommend({ ...args.request, intent: "decide" })) as Record<
    string,
    unknown
  >;
  const { telemetry, ...advice } = response;
  const offer = buildOffer({
    advice,
    capture: telemetry as CaptureView | undefined,
    ...(args.kind === undefined ? {} : { kind: args.kind }),
    ...(args.size === undefined ? {} : { size: args.size }),
    pinned: args.request.pin !== undefined,
  });
  let history: readonly OfferEvent[] = [];
  try {
    history = deps.readOffers().events;
  } catch {
    // intentional-swallow: an unreadable offer history means every notice is treated as first
    history = [];
  }
  const plan = planDelivery(history, offer, args.supervisor);
  if (!plan.deliver) {
    return {
      exitCode: 0,
      output: `offer ${offer.decisionId}: unchanged since the last notice to ${args.supervisor} (${offer.noticeKey})`,
    };
  }
  let note = "";
  if (offer.decisionId !== null) {
    note = await recordDelivery(deps, {
      type: "delivered",
      decisionId: offer.decisionId,
      supervisor: args.supervisor,
      key: offer.noticeKey,
      at: deps.now(),
      facts: offer.facts,
    });
  }
  const text = renderOffer(offer, plan.changed);
  return { exitCode: 0, output: note === "" ? text : `${text}\n${note}` };
}

async function recordDelivery(deps: FlowDeps, event: OfferEvent): Promise<string> {
  let store: OfferStore | null = null;
  try {
    store = await deps.openOffers();
    if (store === null) return "delivery not recorded: telemetry is off";
    const result = store.append(event);
    return result === "recorded" ? "" : `delivery not recorded: ${result}`;
  } catch {
    // intentional-swallow: storage errors can carry paths; only the state is reported
    return "delivery not recorded: store-unavailable";
  } finally {
    try {
      store?.close();
    } catch {
      // intentional-swallow: a close failure cannot change what was reported
    }
  }
}

export interface AckArgs {
  readonly decisionId: string;
  readonly supervisor: string;
  readonly choice: string;
}

/** Records the supervisor's choice against the latest notice delivered to them. */
export async function runAcknowledge(args: AckArgs, deps: FlowDeps): Promise<FlowResult> {
  if (!ID_SHAPES.decision.test(args.decisionId)) return refuse(2, "bad-decision-id");
  if (!SUPERVISOR_LABEL.test(args.supervisor)) return refuse(2, "bad-supervisor-label");
  if (!(OFFER_CHOICES as readonly string[]).includes(args.choice)) return refuse(2, "bad-choice");
  let history: readonly OfferEvent[] = [];
  try {
    history = deps.readOffers().events;
  } catch {
    // intentional-swallow: an unreadable history means there is no delivered notice to answer
    history = [];
  }
  const latest = history
    .filter(
      (e) =>
        e.type === "delivered" &&
        e.decisionId === args.decisionId &&
        e.supervisor === args.supervisor
    )
    .at(-1);
  if (latest === undefined) return refuse(1, "no-delivered-notice-for-this-supervisor");
  const note = await recordDelivery(deps, {
    type: "acknowledged",
    decisionId: args.decisionId,
    supervisor: args.supervisor,
    key: latest.key,
    at: deps.now(),
    choice: args.choice as OfferChoice,
  });
  return note === ""
    ? { exitCode: 0, output: `acknowledged ${args.decisionId}: ${args.choice}` }
    : refuse(1, note.replace("delivery", "acknowledgment"));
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
