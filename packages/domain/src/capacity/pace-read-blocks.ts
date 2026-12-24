/**
 * The parts of the pace read that come straight from stored records (mt#6285): the plan as the
 * principal set it, the last few plans, who works and who rests, and the recorded reset.
 *
 * The reset's state is the one `resetStrategy` gives, so this read and `capacity recommend` cannot
 * disagree about whether a reset is due. A use seen in the readings is reported, never recorded.
 * Pure: no clock and no store.
 */
import type { LevelNow, Read, ResetInput } from "./pace-forecast";
import {
  DEFAULT_TOLERANCE_POINTS,
  type PacePlan,
  type PlanInForce,
  type StoredPacePlan,
} from "./pace-plan";
import {
  known,
  unknown,
  type Known,
  type PaceEvent,
  type PlanBlock,
  type PlanSource,
  type PlanSummary,
  type RecordedReset,
  type ResetBlock,
  type RosterBlock,
} from "./pace-read-types";
import { evaluatePromotions, foldPromotions, type PromotionEvent } from "./promotions";
import { countingGrants, resetStrategy } from "./reset-strategy";
import {
  FABLE_SCOPE,
  SHARED_SCOPE,
  WEEK_MINUTES,
  expectedBack,
  kindOf,
  resetUsesSeen,
  type ResetUse,
  type WeekReading,
} from "./reset-use";

const NOT_IN_PLAN = "not-in-plan";
const NO_RESET_LEFT = "no-reset-left";
const LEVELS_UNKNOWN = "levels-or-share-unknown";
const RECENT_PLANS = 5;

const stated = <T>(value: T | null | undefined, reason: string = NOT_IN_PLAN): Known<T> =>
  value === null || value === undefined ? unknown(reason) : known(value);

/** The web link of an ask or a task, as `refs_status` gives it; undefined when none is configured. */
export type LinkFor = (kind: "ask" | "task", id: string) => string | undefined;

function sourceOf({ source }: PacePlan, linkFor: LinkFor | undefined): Known<PlanSource> {
  if (source === null) return unknown(NOT_IN_PLAN);
  const link = (): Known<string> => {
    if (source.kind === "chat") return unknown("no-link-for-a-chat");
    // A link targets the ask's uuid; its short id is only a label.
    if (source.kind === "ask" && source.id.startsWith("ask#")) return unknown("needs-the-ask-uuid");
    return stated(linkFor?.(source.kind, source.id), "no-link-configured");
  };
  return known({ kind: source.kind, id: source.id, at: source.at, link: link() });
}

export function planBlock(inForce: PlanInForce | null, linkFor?: LinkFor): PlanBlock {
  if (inForce === null) return { state: "none" };
  const { plan, recordedAt } = inForce.stored;
  return {
    state: inForce.state,
    name: plan.name,
    why: plan.why,
    strategy: plan.strategy,
    source: sourceOf(plan, linkFor),
    ask: stated(plan.ask),
    setBy: plan.setBy,
    chosenAt: plan.chosenAt,
    recordedAt,
    validUntil: stated(plan.validUntil),
    dailySharePoints: stated(plan.dailySharePoints),
    stopLinePercent: stated(plan.stopLinePercent),
    reservePoints: stated(plan.reservePoints),
    tolerancePoints: plan.tolerancePoints ?? DEFAULT_TOLERANCE_POINTS,
    priority: plan.priority,
    targets: plan.targets,
  };
}

/** The last few plans, newest first. Every plan but the newest was replaced by the next one. */
export function recentPlans(
  history: readonly StoredPacePlan[],
  inForce: PlanInForce | null
): PlanSummary[] {
  return history
    .filter((p) => inForce !== null && p.seq <= inForce.stored.seq)
    .slice(-RECENT_PLANS)
    .reverse()
    .map(({ seq, recordedAt, plan }) => ({
      name: plan.name,
      strategy: plan.strategy,
      setBy: plan.setBy,
      chosenAt: plan.chosenAt,
      recordedAt,
      ask: stated(plan.ask),
      state: seq === inForce?.stored.seq ? inForce.state : "replaced",
    }));
}

/** The plan's own list. Whether a chat is really running is not observed here. */
export function rosterBlock(inForce: PlanInForce | null): RosterBlock {
  if (inForce === null) return { state: "none", reason: "no-plan" };
  const { working, resting, rosterDecidedBy, rosterDecidedAt } = inForce.stored.plan;
  if (working.length === 0 && resting.length === 0) return { state: "none", reason: NOT_IN_PLAN };
  return {
    state: "stated",
    working,
    resting,
    decidedBy: stated(rosterDecidedBy),
    decidedAt: stated(rosterDecidedAt),
  };
}

export interface ResetFactsInput {
  readonly now: number;
  /** The account's promotion history; null = it could not be read. */
  readonly events: readonly PromotionEvent[] | null;
  readonly shared: LevelNow | null;
  readonly fable: LevelNow | null;
  /** Shared points one Fable point uses. */
  readonly share: number | null;
  /** Stored weekly readings, where a used reset shows as a fall. */
  readonly weekly: readonly WeekReading[];
  /** Recent points per hour, keyed `<scope>/<durationMinutes>`. */
  readonly pacePerHour: Readonly<Record<string, number>>;
}

export interface ResetFacts {
  /** Everything of the reset block but its recommended moment, which the forecast supplies. */
  readonly block:
    | Extract<ResetBlock, { state: "none" }>
    | Omit<Exclude<ResetBlock, { state: "none" }>, "moment">;
  /** The reset to forecast with. */
  readonly reset: Read<ResetInput>;
  readonly uses: readonly ResetUse[];
}

const reading = (scope: string, level: LevelNow, share: number | null) => ({
  scope,
  durationMinutes: WEEK_MINUTES,
  usedPercent: level.usedPercent,
  resetAt: level.renewsAt,
  observedAt: level.readAt,
  share,
});

export function resetFacts(input: ResetFactsInput): ResetFacts {
  const { now, events, shared, fable, share } = input;
  if (events === null) {
    const reason = "promotions-unreadable";
    return { block: { state: "none", reason }, reset: { reason }, uses: [] };
  }
  const { grants } = evaluatePromotions(foldPromotions(events.filter((e) => e.appliedAt <= now)), {
    now,
    nextRenewalAt: shared?.renewsAt ?? null,
  });
  const counting = countingGrants(grants);
  // A fall before the renewal is reported even when no reset is recorded to charge it to.
  const seen = resetUsesSeen({ now, counting, recorded: grants, readings: input.weekly, share });
  const none = (reason: string): ResetFacts => ({
    block: { state: "none", reason },
    reset: { reason },
    uses: seen,
  });
  const strategy = resetStrategy({
    now,
    grants,
    readings: [
      ...(shared === null ? [] : [reading(SHARED_SCOPE, shared, null)]),
      ...(fable === null ? [] : [reading(FABLE_SCOPE, fable, share)]),
    ],
    history: input.weekly,
    pacePerHour: input.pacePerHour,
    hard: false,
  });
  if (strategy === null) {
    // No reset counts. One that was confirmed and ran out within this week was lost unused.
    const weekBegan = shared === null ? null : shared.renewsAt - WEEK_MINUTES * 60_000;
    const lost = grants
      .filter((g) => g.status === "expired" && g.confirmedShownAt !== null && kindOf(g) !== null)
      .filter((g) => weekBegan === null || g.expiresAt >= weekBegan)
      .at(-1);
    if (lost === undefined) return none("no-reset-recorded");
    const expired = "reset-expired";
    return {
      block: {
        state: "missed",
        clears: stated(kindOf(lost)),
        left: known(0),
        leftIsMinimum: false,
        validUntil: known(lost.expiresAt),
        confirmedAt: stated(lost.confirmedShownAt),
        lastUsedAt: unknown("no-use-seen"),
        givesBackNow: unknown(expired),
        sharedPercentAfter: unknown(expired),
        recorded: [],
      },
      reset: { reason: expired },
      uses: seen,
    };
  }
  const uses = strategy.uses ?? seen;
  const left = counting
    .map((g) => Math.max(0, (g.count ?? 1) - uses.filter((u) => u.id === g.id).length))
    .reduce((sum, n) => sum + n, 0);
  const first = strategy.reset;
  const due = strategy.state === "use-reset-now" || strategy.state === "shared-week-nearly-full";
  const lastUse = uses.at(-1);
  return {
    block: {
      state: strategy.state === "reset-looks-used" ? "used" : due ? "now" : "not-yet",
      clears: stated(first?.clears, NO_RESET_LEFT),
      left: known(left),
      // A grant recorded without a count has at least one reset.
      leftIsMinimum: left > 0 && counting.some((g) => g.count === null),
      validUntil: stated(first?.expiresAt, NO_RESET_LEFT),
      confirmedAt: stated(first?.confirmedAt, NO_RESET_LEFT),
      lastUsedAt:
        lastUse === undefined
          ? unknown(strategy.uses === null ? "readings-unknown" : "no-use-seen")
          : known(lastUse.seenAt),
      givesBackNow: stated(strategy.sharedPointsBack, LEVELS_UNKNOWN),
      sharedPercentAfter: stated(strategy.sharedPercentAfter, LEVELS_UNKNOWN),
      recorded: counting.map((g): RecordedReset => {
        const kind = kindOf(g);
        const used = { shared: shared?.usedPercent ?? null, fable: fable?.usedPercent ?? null };
        // A whole-week reset gives back the shared level whatever Fable reads.
        const back =
          kind === null || used.shared === null
            ? null
            : kind === "whole-week"
              ? used.shared
              : used.fable === null
                ? null
                : expectedBack(kind, { shared: used.shared, fable: used.fable }, share);
        return {
          clears: stated(kind, "kind-unknown"),
          left: Math.max(0, (g.count ?? 1) - uses.filter((u) => u.id === g.id).length),
          leftIsMinimum: g.count === null,
          validUntil: g.expiresAt,
          confirmedAt: g.confirmedShownAt,
          givesBackNow: stated(back, LEVELS_UNKNOWN),
        };
      }),
    },
    reset:
      first === null
        ? { reason: NO_RESET_LEFT }
        : { value: { clears: first.clears, expiresAt: first.expiresAt, share } },
    uses,
  };
}

/** A fall before the renewal, as `resetUsesSeen` reports it. */
export const resetUseEvent = (use: ResetUse): PaceEvent => ({
  type: "reset-use",
  at: use.seenAt,
  clears: use.kind,
  sharedBefore: use.sharedPercent.before,
  sharedAfter: use.sharedPercent.after,
  fableBefore: use.fablePercent.before,
  fableAfter: use.fablePercent.after,
  expectedPointsBack: stated(use.expectedPointsBack, "fable-share-unknown"),
  observedPointsBack: use.observedPointsBack,
});
