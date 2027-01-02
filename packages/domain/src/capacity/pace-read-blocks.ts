/**
 * The parts of the pace read that come straight from stored records (mt#6285): the plan as the
 * principal set it, the last few plans, who works and who rests, and the recorded reset.
 *
 * Whether a reset was used is judged as `capacity recommend` judges it: by `resetStrategy`, over the
 * readings since the reset's confirmation. Whether it is due now is one rule (`dueOf`): what
 * `resetStrategy` says, and in addition the stop line of the plan in force, which
 * `capacity recommend` does not read. `resetStrategy` is handed the pace `capacity recommend` hands
 * it (`strategyPaces`), not the paces this read shows, so from the same stored readings the two
 * agree wherever no plan states a stop line under the rule level. When promotion terms leave the
 * pace unknown, this read still reports a reset as due if a level is already full or the grant
 * expires before renewal. A use seen in the readings is reported, never recorded. Readings
 * that cannot be read leave what is left of a reset unknown, never the recorded count. Pure: no
 * clock and no store.
 *
 * The week's events are a history of their own (mt#6392): every fall before the renewal
 * (`weekFallsSeen`), also one that `capacity recommend` no longer names because its reset was
 * confirmed again, ran out or had its record withdrawn. What is left of a reset that counts is
 * still judged by `resetStrategy` alone.
 */
import {
  STOP_LINE_RULE,
  type LevelNow,
  type Read,
  type ResetDue,
  type ResetInput,
} from "./pace-forecast";
import {
  DEFAULT_TOLERANCE_POINTS,
  type PacePlan,
  type PlanInForce,
  type StoredPacePlan,
} from "./pace-plan";
import {
  DOES_NOT_APPLY,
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
import { LAST_READING_MAX_AGE_MS } from "./planning-balance";
import {
  earliestStart,
  evaluatePromotions,
  foldPromotions,
  type GrantView,
  type PromotionEvent,
} from "./promotions";
import type { RecentReading } from "./recent-history";
import { recentPaceFrom } from "./recommendation";
import {
  RESET_AT_PERCENT,
  countingGrants,
  countingSince,
  resetStrategy,
  type ResetStrategyState,
} from "./reset-strategy";
import {
  FABLE_SCOPE,
  SHARED_SCOPE,
  WEEK_MINUTES,
  expectedBack,
  kindOf,
  resetUsesSeen,
  weekFallsSeen,
  type CountingGrant,
  type ResetRecord,
  type WeekFall,
  type WeekReading,
} from "./reset-use";

const {
  notInPlan: NOT_IN_PLAN,
  noResetLeft: NO_RESET_LEFT,
  noUseSeen: NO_USE_SEEN,
  recordWithdrawn: RECORD_WITHDRAWN,
} = DOES_NOT_APPLY;
export const LEVELS_UNKNOWN = "levels-or-share-unknown";
const READINGS_UNKNOWN = "readings-unknown";
const KIND_UNKNOWN = "kind-unknown";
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

/** `pacePerHourNow` depends on the time of the read, so the read hands it in (`planPaceNow`). */
export function planBlock(
  inForce: PlanInForce | null,
  pacePerHourNow: Known<number>,
  linkFor?: LinkFor
): PlanBlock {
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
    pacePerHourNow,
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
      priority: plan.priority,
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
  /** The shared week's stop line of the plan in force; null when no plan states one. */
  readonly stopLinePercent: number | null;
  /** This week's stored readings, where a fall shows as an event; null = they cannot be read. */
  readonly weekly: readonly WeekReading[] | null;
  /**
   * Stored weekly readings back to where `resetHistorySince` says: the earliest confirmation of a
   * reset that counts, which is where `capacity recommend` looks for a used reset, or that of one
   * that ran out within the last week; null = they cannot be read.
   */
  readonly history: readonly WeekReading[] | null;
  /** Stored readings of the last hours, which the reset's pace is measured over; null = unread. */
  readonly recent: readonly RecentReading[] | null;
}

export interface ResetFacts {
  /**
   * Everything of the reset block but its recommended moment, which the forecast supplies, and
   * what using it now gives up, which the read works out from the levels (`lostIfUsedNow`).
   */
  readonly block:
    | Extract<ResetBlock, { state: "none" }>
    | Omit<Exclude<ResetBlock, { state: "none" }>, "moment" | "lostIfUsedNow">;
  /** The reset to forecast with. */
  readonly reset: Read<ResetInput>;
  /** Whether the reset is due now: the one rule the state and the forecast's moment follow. */
  readonly due: ResetDue;
  /** Every fall in this week's readings, whatever became of its reset's record: the events. */
  readonly uses: readonly WeekFall[];
}

const reading = (scope: string, level: LevelNow, share: number | null) => ({
  scope,
  durationMinutes: WEEK_MINUTES,
  usedPercent: level.usedPercent,
  resetAt: level.renewsAt,
  observedAt: level.readAt,
  share,
});

const entriesAt = (events: readonly PromotionEvent[], now: number) =>
  foldPromotions(events.filter((e) => e.appliedAt <= now));

const grantsAt = (events: readonly PromotionEvent[], now: number, nextRenewalAt: number | null) =>
  evaluatePromotions(entriesAt(events, now), { now, nextRenewalAt }).grants;

/**
 * Every recorded reset by its own terms, withdrawn and run-out ones included, the one that expires
 * first in front: what a fall in the readings is charged to. A grant's view does not say when its
 * record was withdrawn or first existed, so those come from the history itself.
 */
function recordedResets(
  events: readonly PromotionEvent[],
  grants: readonly GrantView[],
  now: number
): ResetRecord[] {
  const entries = entriesAt(events, now);
  return grants
    .flatMap((g): ResetRecord[] => {
      const kind = kindOf(g);
      const entry = entries.get(g.id);
      if (kind === null || entry === undefined) return [];
      const since = Math.min(...entry.versions.map((v) => earliestStart(v.record)));
      return [{ id: g.id, kind, since, expiresAt: g.expiresAt, withdrawnAt: entry.withdrawnAt }];
    })
    .sort(
      (a, b) =>
        a.expiresAt - b.expiresAt ||
        Number(a.kind === "whole-week") - Number(b.kind === "whole-week") ||
        (a.id < b.id ? -1 : 1)
    );
}

/** The last fall of the week charged to a reset whose record has been withdrawn since. */
function lastUseOfWithdrawn(
  falls: readonly WeekFall[],
  grants: readonly GrantView[]
): { readonly fall: WeekFall; readonly grant: GrantView } | undefined {
  for (const fall of [...falls].reverse()) {
    const grant = grants.find((g) => g.id === fall.id && g.status === "withdrawn");
    if (grant !== undefined) return { fall, grant };
  }
  return undefined;
}

const WEEK_MS = WEEK_MINUTES * 60_000;

/** The confirmed reset that last ran out at or after `since`. */
const lostSince = (grants: readonly GrantView[], since: number): CountingGrant | undefined =>
  grants
    .filter(
      (g): g is CountingGrant =>
        g.status === "expired" && g.confirmedShownAt !== null && kindOf(g) !== null
    )
    .filter((g) => g.expiresAt >= since)
    .at(-1);

/**
 * Where the look-back for a used reset begins: the earliest confirmation of a reset that counts,
 * as in `capacity recommend`. When none counts, the confirmation of one that ran out within the
 * last week: whether that one was used or missed is judged by the readings since. Null when there
 * is neither or the history cannot be read.
 */
export function resetHistorySince(
  events: readonly PromotionEvent[] | null,
  now: number
): number | null {
  if (events === null) return null;
  const grants = grantsAt(events, now, null);
  // A week has begun at most its own length ago, so this reaches every reset `resetFacts` can
  // report as run out this week.
  const lost = lostSince(grants, now - WEEK_MS);
  return countingSince(grants) ?? lost?.confirmedShownAt ?? null;
}

/**
 * The pace `resetStrategy` decides with, measured as `capacity recommend` measures it: for each
 * weekly allowance by `recentPaceFrom`, from the first to the last stored reading of the last
 * hours, with the age limit of a reading. The paces this read shows and forecasts with
 * (`measurePace`) cover other windows and ask for more readings, so a pause or a burst in the last
 * hour would keep or call for the reset where the recommendation does the opposite. An allowance
 * with no such pace is left out, and an unknown pace never keeps a reset.
 */
function strategyPaces(
  recent: readonly RecentReading[] | null,
  now: number
): Readonly<Record<string, number>> {
  const paces: Record<string, number> = {};
  for (const scope of [SHARED_SCOPE, FABLE_SCOPE]) {
    const rows = (recent ?? []).filter(
      (r) => r.scope === scope && r.durationMinutes === WEEK_MINUTES
    );
    const pace = recentPaceFrom(rows, now, LAST_READING_MAX_AGE_MS);
    if (pace !== null) paces[`${scope}/${WEEK_MINUTES}`] = pace;
  }
  return paces;
}

/**
 * The one rule for "use the reset now". At the rule level it is the word of `capacity recommend`:
 * due, or kept because the week renews first. Under that level a plan in force may state a stop
 * line of its own, which `capacity recommend` does not read. It stops new work whether or not the
 * week would fill, so reaching it calls for the reset, also where the rule would keep it.
 */
function dueOf(
  state: ResetStrategyState,
  resetLeft: boolean,
  shared: LevelNow | null,
  stopLine: number | null
): ResetDue {
  const planLine = stopLine !== null && stopLine < RESET_AT_PERCENT ? stopLine : null;
  if (state === "use-reset-now") {
    return { state: "now", rule: "fable-reaches-rule-level", levelPercent: RESET_AT_PERCENT };
  }
  if (state === "shared-week-nearly-full") {
    return { state: "now", rule: STOP_LINE_RULE, levelPercent: planLine ?? RESET_AT_PERCENT };
  }
  if (resetLeft && planLine !== null && shared !== null && shared.usedPercent >= planLine) {
    return { state: "now", rule: STOP_LINE_RULE, levelPercent: planLine };
  }
  return { state: state === "renewal-comes-first" ? "kept-for-renewal" : "later" };
}

export function resetFacts(input: ResetFactsInput): ResetFacts {
  const { now, events, shared, fable, share } = input;
  const later: ResetDue = { state: "later" };
  if (events === null) {
    const reason = "promotions-unreadable";
    return { block: { state: "none", reason }, reset: { reason }, due: later, uses: [] };
  }
  const grants = grantsAt(events, now, shared?.renewsAt ?? null);
  const counting = countingGrants(grants);
  const since = countingSince(grants);
  // The week's history: every fall before the renewal, whatever became of the reset it is charged
  // to. Not `resetUsesSeen`, which answers `capacity recommend` and leaves out a fall once its
  // reset was confirmed again or withdrawn.
  const falls =
    input.weekly === null
      ? []
      : weekFallsSeen({
          now,
          recorded: recordedResets(events, grants, now),
          readings: input.weekly,
          share,
        });
  const none = (reason: string): ResetFacts => ({
    block: { state: "none", reason },
    reset: { reason },
    due: later,
    uses: falls,
  });
  // Exactly the readings `capacity recommend` judges by, so both name the same uses.
  const history =
    input.history === null || since === null
      ? input.history
      : input.history.filter((r) => r.observedAt !== null && r.observedAt >= since);
  const strategy = resetStrategy({
    now,
    grants,
    readings: [
      ...(shared === null ? [] : [reading(SHARED_SCOPE, shared, null)]),
      ...(fable === null ? [] : [reading(FABLE_SCOPE, fable, share)]),
    ],
    history,
    pacePerHour: strategyPaces(input.recent, now),
    hard: false,
  });
  if (strategy === null) {
    // No reset counts. One that was confirmed and ran out within this week was used or missed.
    // With the shared week unread its start is unknown: it began at most a week ago.
    const lost = lostSince(grants, (shared?.renewsAt ?? now) - WEEK_MS);
    // `resetUsesSeen` drops a fall once its grant no longer counts, so the readings are asked
    // again with this reset as the one that counted. This week's are asked when the longer
    // look-back cannot be read: a fall in them is seen whatever lies before.
    const readings = input.history ?? input.weekly;
    const usedIt =
      lost === undefined || readings === null
        ? []
        : resetUsesSeen({
            now,
            counting: [lost],
            recorded: grants,
            readings,
            share,
            fallBefore: lost.expiresAt,
          }).filter((use) => use.id === lost.id);
    const lastUse = usedIt.at(-1);
    // A withdrawn record no longer counts either, and the use of its reset is a fact all the
    // same. Of the two, the reset that came to its end last is the one reported.
    const withdrawn = lastUseOfWithdrawn(falls, grants);
    const lostEndedAt = lost === undefined ? -Infinity : (lastUse?.seenAt ?? lost.expiresAt);
    if (withdrawn !== undefined && withdrawn.fall.seenAt >= lostEndedAt) {
      const { fall, grant } = withdrawn;
      return {
        block: {
          state: "used",
          clears: stated(kindOf(grant), KIND_UNKNOWN),
          left: known(0),
          leftIsMinimum: false,
          // Not the record's expiry: a date still ahead beside "none left" would contradict it.
          validUntil: unknown(RECORD_WITHDRAWN),
          confirmedAt: stated(grant.confirmedShownAt, "never-confirmed"),
          lastUsedAt: known(fall.seenAt),
          givesBackNow: unknown(RECORD_WITHDRAWN),
          sharedPercentAfter: unknown(RECORD_WITHDRAWN),
          recorded: [],
        },
        reset: { reason: RECORD_WITHDRAWN },
        due: later,
        uses: falls,
      };
    }
    if (lost === undefined) return none("no-reset-recorded");
    const expired = "reset-expired";
    return {
      block: {
        // With no use seen it is reported as missed; `lastUsedAt` says whether the readings since
        // its confirmation could be read.
        state: lastUse === undefined ? "missed" : "used",
        clears: stated(kindOf(lost)),
        left: known(0),
        leftIsMinimum: false,
        validUntil: known(lost.expiresAt),
        confirmedAt: stated(lost.confirmedShownAt),
        lastUsedAt:
          lastUse === undefined
            ? unknown(input.history === null ? READINGS_UNKNOWN : NO_USE_SEEN)
            : known(lastUse.seenAt),
        givesBackNow: unknown(expired),
        sharedPercentAfter: unknown(expired),
        recorded: [],
      },
      reset: { reason: expired },
      due: later,
      uses: falls,
    };
  }
  // Null when the readings since the confirmation cannot be read: a use may have gone unseen, so
  // what is left is unknown and never the recorded count.
  const { uses } = strategy;
  const leftOf = (g: CountingGrant): Known<number> =>
    uses === null
      ? unknown(READINGS_UNKNOWN)
      : known(Math.max(0, (g.count ?? 1) - uses.filter((u) => u.id === g.id).length));
  const left = counting.map(leftOf).reduce((sum, n) => sum + (n.known ? n.value : 0), 0);
  const first = strategy.reset;
  const due = dueOf(strategy.state, first !== null, shared, input.stopLinePercent);
  const lastUse = uses?.at(-1);
  return {
    block: {
      state:
        strategy.state === "reset-looks-used" ? "used" : due.state === "now" ? "now" : "not-yet",
      clears: stated(first?.clears, NO_RESET_LEFT),
      left: uses === null ? unknown(READINGS_UNKNOWN) : known(left),
      // A grant recorded without a count has at least one reset.
      leftIsMinimum: left > 0 && counting.some((g) => g.count === null),
      validUntil: stated(first?.expiresAt, NO_RESET_LEFT),
      confirmedAt: stated(first?.confirmedAt, NO_RESET_LEFT),
      lastUsedAt:
        lastUse === undefined
          ? unknown(uses === null ? READINGS_UNKNOWN : NO_USE_SEEN)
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
          left: leftOf(g),
          leftIsMinimum: uses !== null && g.count === null,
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
    due,
    uses: falls,
  };
}

/** A fall before the renewal, as `weekFallsSeen` reports it. */
export const resetUseEvent = (fall: WeekFall): PaceEvent => ({
  type: "reset-use",
  at: fall.seenAt,
  attributed: fall.id !== null,
  clears: stated(fall.kind, KIND_UNKNOWN),
  sharedBefore: fall.sharedPercent.before,
  sharedAfter: fall.sharedPercent.after,
  fableBefore: fall.fablePercent.before,
  fableAfter: fall.fablePercent.after,
  expectedPointsBack: stated(
    fall.expectedPointsBack,
    fall.kind === null ? KIND_UNKNOWN : "fable-share-unknown"
  ),
  observedPointsBack: fall.observedPointsBack,
});
