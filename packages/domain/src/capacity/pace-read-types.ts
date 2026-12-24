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
  readonly name: string;
  readonly strategy: PaceStrategy;
  readonly setBy: string;
  readonly chosenAt: number;
  readonly recordedAt: number;
  readonly ask: Known<string>;
  readonly state: "active" | "ended" | "replaced";
}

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
  | { readonly value: "no-plan"; readonly planState: "none" | "ended" }
  | { readonly value: "unknown"; readonly reason: string };

export type TodayBlock =
  | { readonly state: "unknown"; readonly reason: string }
  | {
      readonly state: "known";
      readonly date: string;
      readonly startsAt: number;
      readonly endsAt: number;
      readonly limitPercent: number;
      readonly sharePoints: Known<number>;
      readonly usedPoints: Known<number>;
      readonly leftPoints: Known<number>;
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
  | "shared-reaches-stop-line"
  | "before-it-expires"
  | "plan-moment";

export interface ResetMoment {
  readonly when: When;
  readonly rule: Known<ResetRule>;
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
  /** Uses left after the falls seen in the readings. */
  readonly left: number;
  /** True when the reset was recorded without a count: it has at least `left`. */
  readonly leftIsMinimum: boolean;
  readonly validUntil: number;
  readonly confirmedAt: number;
  /** Shared points it would give back if used now; unknown when a level or Fable's share is. */
  readonly givesBackNow: Known<number>;
}

export type ResetBlock =
  | { readonly state: "none"; readonly reason: string }
  | {
      readonly state: "not-yet" | "now" | "missed" | "used";
      readonly clears: Known<ResetClears>;
      readonly left: Known<number>;
      readonly leftIsMinimum: boolean;
      readonly validUntil: Known<number>;
      readonly confirmedAt: Known<number>;
      readonly lastUsedAt: Known<number>;
      readonly givesBackNow: Known<number>;
      readonly sharedPercentAfter: Known<number>;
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
      readonly item: "press-reset" | "reset-looks-used" | "plan-ended" | "choose-plan";
      readonly ask: Known<string>;
    };

export type PaceEvent =
  | {
      readonly type: "reset-use";
      readonly at: number;
      readonly clears: ResetClears;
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

export interface PaceRead {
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
  /** Since the week began; the five-hour window: the last six hours. */
  readonly series: readonly PaceSeries[];
  /** Oldest first. */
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
