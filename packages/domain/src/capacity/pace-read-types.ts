/**
 * The payload of the one pace read (mt#6285): the plan in force, the levels, the measured pace and
 * the forecast, as the Conductor page takes them. Types, the lists of their codes and three small
 * constructors, with no import, so the page can use them without the stores behind them.
 *
 * Times are epoch milliseconds. Levels and limits are percent of an allowance; "points" are percent
 * points. The payload carries numbers and state codes and no wording, and nothing that names an
 * account. A value that cannot be known is `Unknown` with a reason, never zero or null.
 *
 * @see docs/conductor-pace.md
 */

/** `reason` is a fixed code such as `no-plan`. */
export interface Unknown {
  readonly known: false;
  readonly reason: string;
}
export type Known<T> = { readonly known: true; readonly value: T } | Unknown;

/**
 * The reasons that say a thing does not apply, as opposed to a gap in what is known: the plan does
 * not state it, no level fills before it renews, no reset is left, no use was seen, the reset's
 * record was withdrawn. The read emits them from these constants, and the page's own list is typed
 * by `DoesNotApplyReason`, so the page writes no "unknown" for one of them and the two lists
 * cannot drift apart.
 */
export const DOES_NOT_APPLY = {
  notInPlan: "not-in-plan",
  everyLevelRenewsFirst: "every-level-renews-first",
  noResetLeft: "no-reset-left",
  noUseSeen: "no-use-seen",
  recordWithdrawn: "record-withdrawn",
} as const;
export type DoesNotApplyReason = (typeof DOES_NOT_APPLY)[keyof typeof DOES_NOT_APPLY];

/** A forecast time, always a range. */
export type When =
  /** `open`: the slow pace does not get there before the level renews; `latest` is the renewal. */
  | {
      readonly state: "at";
      readonly earliest: number;
      readonly latest: number;
      readonly open: boolean;
    }
  /** The level is already at or past the line. */
  | { readonly state: "reached" }
  /** Not reached before the level renews, at any pace used. */
  | { readonly state: "renews-first"; readonly renewsAt: number }
  | { readonly state: "unknown"; readonly reason: string };

export const LEVEL_IDS = ["shared-week", "fable-week", "five-hour"] as const;
export type LevelId = (typeof LEVEL_IDS)[number];

export type PaceUnknownReason =
  | "no-readings"
  | "too-few-readings"
  | "span-too-short"
  | "readings-too-old";

export type PaceMeasure =
  | {
      readonly known: true;
      readonly perHour: number;
      readonly windowMs: number;
      readonly from: number;
      readonly to: number;
      readonly readings: number;
    }
  | { readonly known: false; readonly reason: PaceUnknownReason; readonly windowMs: number };

/** The two forecasts of `forecast.measured`, named by whether a reset is used. */
export const FORECAST_IDS = ["without-reset", "with-reset"] as const;
export type ForecastId = (typeof FORECAST_IDS)[number];

export type LevelBlock =
  | {
      readonly level: LevelId;
      readonly state: "read";
      readonly usedPercent: number;
      readonly renewsAt: number;
      readonly readAt: number;
      readonly ageMs: number;
      readonly pace: { readonly lastHour: PaceMeasure; readonly today: PaceMeasure };
      readonly emptyAt: When;
      /**
       * Which forecast `emptyAt` belongs to. Always `without-reset`: a level runs out at its own
       * measured pace with no reset used, so for the shared week `emptyAt` equals
       * `forecast.measured.withoutReset.empty`.
       */
      readonly emptyAtForecast: ForecastId;
    }
  | { readonly level: LevelId; readonly state: "unknown"; readonly reason: string };

export const PACE_STRATEGIES = [
  "fable-first-while-reset-unused",
  "spread-evenly",
  "full-speed",
  "other",
] as const;
export type PaceStrategy = (typeof PACE_STRATEGIES)[number];

export const PLAN_SOURCE_KINDS = ["chat", "ask", "task"] as const;

/** Where the plan was set. A chat has no link; an ask or task has one when links are configured. */
export interface PlanSource {
  readonly kind: (typeof PLAN_SOURCE_KINDS)[number];
  readonly id: string;
  readonly at: number;
  readonly link: Known<string>;
}

export type PlanBlock =
  | { readonly state: "none" }
  | {
      readonly state: "active" | "ended";
      readonly name: string;
      readonly why: string;
      readonly strategy: PaceStrategy;
      readonly source: Known<PlanSource>;
      readonly ask: Known<string>;
      readonly setBy: string;
      readonly chosenAt: number;
      readonly recordedAt: number;
      readonly validUntil: Known<number>;
      readonly dailySharePoints: Known<number>;
      /**
       * The plan's pace now, in points of the shared week per hour: the rise of the plan's line
       * over the stretch that holds now, and 0 from its last point on. A plan with a daily share
       * and no line: that share over 24 hours. Over the stretch that holds the planned reset, and
       * over one that falls, the line's rise is not the plan's use (`planPaceNow`). Never
       * negative. Unknown reasons: `plan-not-begun`, `plan-ended`, `not-in-plan`,
       * `plan-states-no-start-level`, `plan-line-falls`, `plan-names-no-fable-level-for-the-reset`,
       * `fable-share-unknown`.
       */
      readonly pacePerHourNow: Known<number>;
      readonly stopLinePercent: Known<number>;
      readonly reservePoints: Known<number>;
      readonly tolerancePoints: number;
      readonly priority: readonly string[];
      readonly targets: readonly {
        readonly level: LevelId;
        readonly percent: number;
        readonly at: number;
      }[];
    };

export interface PlanSummary {
  /** A note on this plan only. Never the standing area ranking. */
  readonly priority?: readonly string[];
  readonly name: string;
  readonly strategy: PaceStrategy;
  readonly setBy: string;
  readonly chosenAt: number;
  readonly recordedAt: number;
  readonly ask: Known<string>;
  readonly state: "active" | "ended" | "replaced";
}

/**
 * Why no verdict can be given, as a fixed code to key on; `reason` stays the detail.
 * `reading-old`: the shared week's newest reading is older than a pace is measured from (the
 * reason is then `readings-too-old`). `no-reading`: the shared week could not be read.
 * `no-expected-level`: the plan gives no level to compare with now.
 */
export const VERDICT_UNKNOWN_CODES = ["reading-old", "no-reading", "no-expected-level"] as const;
export type VerdictUnknownCode = (typeof VERDICT_UNKNOWN_CODES)[number];

export type Verdict =
  /** `ahead`: more is used than the plan expects by now. */
  | {
      readonly value: "on-plan" | "ahead" | "behind";
      readonly usedPercent: number;
      readonly expectedPercent: number;
      readonly differencePoints: number;
      readonly tolerancePoints: number;
    }
  | {
      readonly value: "stopped-for-today";
      readonly usedPercent: number;
      readonly linePercent: number;
      readonly line: "today-limit" | "stop-line";
    }
  | {
      readonly value: "paused-by-five-hour-window";
      readonly usedPercent: number;
      readonly until: number;
    }
  /** Current assignment with a known balance and no shared-week pace to compare it to. */
  | { readonly value: "no-pace-target"; readonly usedPercent: number }
  | { readonly value: "no-plan"; readonly planState: "none" | "ended" }
  | {
      readonly value: "unknown";
      readonly code: VerdictUnknownCode;
      readonly reason: string;
    };

export type TodayBlock =
  | { readonly state: "unknown"; readonly reason: string }
  | {
      readonly state: "known";
      readonly date: string;
      /**
       * Where the day is counted from, for `usedPoints`, `sharePoints` and the pace of today
       * alike: the end of the course day before (for the first day, 24 hours before its own
       * end), or the plan's start when the plan began inside the day.
       */
      readonly startsAt: number;
      readonly endsAt: number;
      readonly limitPercent: number;
      /**
       * The plan's daily share; without one, the rise to `limitPercent` from the limit of the
       * day before, or from the plan's start level on its first day and when it began inside the
       * day.
       */
      readonly sharePoints: Known<number>;
      /** The rises of the shared week since `startsAt`; a fall is left out. */
      readonly usedPoints: Known<number>;
      /**
       * Room up to today's limit: `limitPercent` less the shared week's level, never under 0. It
       * is what can still be used before work stops for the day, so it matches `shareEnds`. It is
       * not `sharePoints - usedPoints`: the two differ after a used reset, or when the day began
       * above the limit of the day before.
       */
      readonly leftPoints: Known<number>;
      /** When today's limit is reached at the measured pace. */
      readonly shareEnds: When;
    };

export type CourseBlock =
  | { readonly state: "none"; readonly reason: string }
  | {
      readonly state: "stated";
      readonly startsAt: number;
      readonly startPercent: Known<number>;
      readonly days: readonly {
        readonly date: string;
        readonly endsAt: number;
        readonly limitPercent: number;
      }[];
      readonly resetPlannedAt: Known<number>;
      readonly stopLinePercent: Known<number>;
      readonly expectedPercentNow: Known<number>;
      readonly newWorkStopsAt: When;
    };

export interface Scenario {
  readonly todayLimit: When;
  readonly newWorkStops: When;
  readonly empty: When;
}

export type ResetRule =
  | "fable-reaches-rule-level"
  /** The plan's stop line, or the rule level when the plan states none or a higher one. */
  | "shared-reaches-stop-line"
  | "before-it-expires"
  | "plan-moment";

/**
 * The recommended moment to use the reset. `when` is `reached` exactly when the reset's state is
 * `now`, whatever the pace; `renews-first` when no moment comes this week, which includes a reset
 * kept because the week renews before the allowance runs out.
 */
export interface ResetMoment {
  readonly when: When;
  readonly rule: Known<ResetRule>;
  /** The level the rule names: Fable's for the Fable rule, the shared week's for the stop line. */
  readonly ruleLevelPercent: number;
}

/** Whether one allowance fills before it renews at the measured pace, with both times. */
export interface AllowanceForecast {
  readonly level: LevelId;
  readonly fillsBeforeRenewal: Known<"yes" | "at-the-fast-pace-only" | "no">;
  readonly fillsAt: When;
  /** From the stored readings' own renewal time. */
  readonly renewsAt: Known<number>;
}

export interface ForecastBlock {
  readonly level: "shared-week";
  /** Always the three levels, in the order of `LEVEL_IDS`. */
  readonly allowances: readonly AllowanceForecast[];
  readonly inputs: {
    readonly usedPercent: Known<number>;
    readonly readAt: Known<number>;
    readonly renewsAt: Known<number>;
    readonly todayLimitPercent: Known<number>;
    readonly stopLinePercent: Known<number>;
    readonly paces: readonly PaceMeasure[];
    readonly fablePaces: readonly PaceMeasure[];
    readonly fableUsedPercent: Known<number>;
    readonly sharedPointsPerFablePoint: Known<number>;
  };
  readonly measured: {
    readonly withoutReset: Scenario;
    readonly withReset: Scenario;
    readonly resetMoment: ResetMoment;
  };
  readonly plan: {
    readonly withoutReset: Scenario;
    readonly withReset: Scenario;
    readonly resetMoment: ResetMoment;
  };
}

export type ResetClears = "fable" | "whole-week";

/** One recorded reset that still counts, by its own terms. */
export interface RecordedReset {
  readonly clears: Known<ResetClears>;
  /**
   * Uses left after the falls seen in the readings since its confirmation. Unknown
   * (`readings-unknown`) when those readings cannot be read: a use may have gone unseen.
   */
  readonly left: Known<number>;
  /** True when the reset was recorded without a count: it has at least `left`. */
  readonly leftIsMinimum: boolean;
  readonly validUntil: number;
  readonly confirmedAt: number;
  /** Shared points it would give back if used now; unknown when a level or Fable's share is. */
  readonly givesBackNow: Known<number>;
}

/** What using a reset now gives up, in points of Fable's week and of the shared week. */
export interface ResetLoss {
  readonly fablePoints: Known<number>;
  readonly sharedPoints: Known<number>;
}

export type ResetBlock =
  | { readonly state: "none"; readonly reason: string }
  | {
      /**
       * `now` exactly when `moment.when` is `reached`: both follow one rule. The reset is due when
       * `capacity recommend` says so (Fable or the shared week at the rule level, unless the week
       * renews first and the reset is valid after it) or when the shared week is at the stop line
       * of the plan in force. A normal renewal comparison uses the recent pace from
       * `capacity recommend`. If a subscription offer changes the timing, the comparison
       * accounts for expiry before deciding whether the rule level has been reached. `used`: the readings show a fall that looks like its use; that holds
       * for a reset that has run out since as well (`validUntil` is then past and `recorded` is
       * empty), and for one whose record was withdrawn after a use seen this week (`recorded` is
       * empty, and `validUntil`, `givesBackNow` and `sharedPercentAfter` are unknown with
       * `record-withdrawn`: the withdrawn record's expiry is not repeated).
       * `missed`: it ran out this week and no such fall was seen.
       */
      readonly state: "not-yet" | "now" | "missed" | "used";
      readonly clears: Known<ResetClears>;
      /** Unknown (`readings-unknown`) when the readings since the confirmation cannot be read. */
      readonly left: Known<number>;
      readonly leftIsMinimum: boolean;
      readonly validUntil: Known<number>;
      readonly confirmedAt: Known<number>;
      /**
       * Unknown reasons: `no-use-seen`, or `readings-unknown` when the readings since the
       * confirmation cannot be read. A `missed` reset with `readings-unknown` may have been used.
       */
      readonly lastUsedAt: Known<number>;
      readonly givesBackNow: Known<number>;
      readonly sharedPercentAfter: Known<number>;
      /**
       * What using the reset now gives up: the part of each allowance it clears that is not yet
       * used. A Fable reset clears Fable's week, whose unused part counts in shared points by
       * `sharedPointsPerFablePoint`; a whole-week reset clears the shared week as well. Unknown
       * reasons: `no-reset-left`, `reset-expired`, `record-withdrawn`, `levels-or-share-unknown`.
       */
      readonly lostIfUsedNow: ResetLoss;
      readonly moment: ResetMoment;
      /** Every recorded reset that still counts, each with what it would give back now. */
      readonly recorded: readonly RecordedReset[];
    };

export type RosterBlock =
  | { readonly state: "none"; readonly reason: string }
  | {
      readonly state: "stated";
      readonly working: readonly string[];
      readonly resting: readonly string[];
      readonly decidedBy: Known<string>;
      readonly decidedAt: Known<number>;
    };

export type NeedsPrincipal =
  | { readonly state: "nothing" }
  | {
      readonly state: "item";
      /**
       * `reset-looks-used` only while a recorded reset still counts: the use of one that has run
       * out since leaves no record to correct, so it is not an item.
       */
      readonly item: "press-reset" | "reset-looks-used" | "plan-ended" | "choose-plan";
      readonly ask: Known<string>;
      /**
       * The web address of that ask, from the configured link origin. Unknown reasons: `no-ask`,
       * `needs-the-ask-uuid` (a short id is only a label), `no-link-configured`.
       */
      readonly askLink: Known<string>;
    };

export type PaceEvent =
  /**
   * A fall of the week before its renewal. It stays an event whatever became of the reset's
   * record since: confirmed again, run out or withdrawn.
   */
  | {
      readonly type: "reset-use";
      readonly at: number;
      /**
       * True when a recorded reset of its kind existed by then, had not run out and had not been
       * withdrawn before the fall, whatever its record's status is now. False: no record matches.
       */
      readonly attributed: boolean;
      /**
       * Which reset it was, by where the shared week ended, else by the record it is attributed
       * to. Unknown (`kind-unknown`) when the fall fits both kinds and no record says which.
       */
      readonly clears: Known<ResetClears>;
      readonly sharedBefore: number;
      readonly sharedAfter: number;
      readonly fableBefore: number;
      readonly fableAfter: number;
      readonly expectedPointsBack: Known<number>;
      readonly observedPointsBack: number;
    }
  | { readonly type: "renewal"; readonly at: number; readonly level: LevelId };

export interface PaceSeries {
  readonly level: LevelId;
  readonly points: readonly (readonly [at: number, percent: number])[];
}

/** What a confirmed temporary offer does to one level's forecast, and until when. */
export interface ForecastOffer {
  readonly level: LevelId;
  /** From here on, use costs its ordinary price again. */
  readonly endsAt: number;
  /**
   * `measured-pace`: the offer holds for the whole forecast, so the pace needs no change.
   * `proven-discount`: the pace rises by the proven factor when the offer ends.
   * `conditional-range`: the effect is not proven, so every time and every unused amount is the
   * range over `factorBounds`; no factor is chosen.
   * `unknown`: offers overlap, or peak exceptions are present or unknown, and the level has no
   * forecast.
   */
  readonly basis: "measured-pace" | "proven-discount" | "conditional-range" | "unknown";
  /** The factor proven for all use this level counts. */
  readonly factor: Known<number>;
  readonly factorBounds: { readonly least: number; readonly most: number };
  /** Codes for what the offer's terms leave open, such as `factor-unproven`. */
  readonly uncertain: readonly string[];
  readonly changesForecast: boolean;
}

export interface PaceRead {
  /** A successful empty history permits an ordinary forecast. Older payloads omit this field. */
  readonly forecastOfferBasis?: Known<"recorded-history">;
  /** Absent when no confirmed offer applies to a measured subscription allowance. */
  readonly forecastOffers?: readonly ForecastOffer[];
  readonly kind: "pace";
  /** The one "put together at" time. */
  readonly assembledAt: number;
  readonly plan: PlanBlock;
  /** Newest first, at most five. */
  readonly recentPlans: readonly PlanSummary[];
  readonly verdict: Verdict;
  /** Always the three levels, in the order of `LEVEL_IDS`. */
  readonly levels: readonly LevelBlock[];
  readonly endsFirst: Known<LevelId>;
  readonly today: TodayBlock;
  readonly course: CourseBlock;
  readonly forecast: ForecastBlock;
  /** Points that would renew unused at the measured pace. */
  readonly behindPlan: Known<{ readonly leastPoints: number; readonly mostPoints: number }>;
  readonly reset: ResetBlock;
  readonly roster: RosterBlock;
  readonly needsPrincipal: NeedsPrincipal;
  /**
   * Each weekly level since its week began (its first reading after the renewal); the five-hour
   * window: the last six hours, across its renewals.
   */
  readonly series: readonly PaceSeries[];
  /**
   * Oldest first, and inside the series: a `renewal` at the first reading after it, for each
   * level; a `reset-use` for every fall since the shared week began that was not a renewal,
   * whether or not a recorded reset still counts.
   */
  readonly events: readonly PaceEvent[];
}

export type PaceReadUnknownReason = "untrusted-caller" | "not-signed-in" | "store-unavailable";

export type PaceReadResult =
  | PaceRead
  | {
      readonly kind: "unknown";
      readonly reason: PaceReadUnknownReason;
      readonly assembledAt: number;
    };

export const known = <T>(value: T): Known<T> => ({ known: true, value });
export const unknown = (reason: string): Unknown => ({ known: false, reason });
export const whenUnknown = (reason: string): When => ({ state: "unknown", reason });
