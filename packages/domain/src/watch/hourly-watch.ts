/**
 * The decisions of the hourly watch (mt#5978): what one look finds, which messages follow from
 * it, and what is remembered until the next look.
 *
 * Everything here is pure: readings, earlier state and the clock in, findings out. Stalled
 * chats are found in `./stalled-chats`, the reading is in `./hourly-watch-readers`, the texts
 * for the coordinating chat in `./hourly-watch-text`, the loop in `scripts/hourly-watch.ts`.
 */

import { safeTruncate } from "@minsky/shared/safe-truncate";
import {
  DEFAULT_WATCH_CONFIG,
  explainQuietChats,
  findStalledChats,
  type ChatReading,
  type ChatsReading,
  type Reading,
  type StalledChat,
  type WatchConfig,
} from "./stalled-chats";

const MINUTE_MS = 60_000;

/** Two looks further apart than this many intervals are a gap (90 minutes for one hour). */
const GAP_INTERVALS = 1.5;
/** Most tasks named in one message. */
export const MAX_NAMED_TASKS = 3;
/** The chats that own the two shared services, by the title they carry in the app. */
export const TESTS_CHAT = "Tests and CI supervisor";
export const REVIEWER_CHAT = "Reviewer supervisor";

// ---------------------------------------------------------------------------
// Readings
// ---------------------------------------------------------------------------

export interface MainRedIssue {
  number: number;
  title: string;
  url: string;
}

/** One provider that could not review; `to` is null when no other was left. */
export interface ReviewerFallback {
  atMs: number;
  from: string;
  to: string | null;
  /** A used-up plan comes back by itself. A refused sign-in waits until someone repairs it. */
  cause: "usage" | "sign-in" | "unknown";
}

export interface WatchReadings {
  chats: Reading<ChatsReading>;
  main: Reading<MainRedIssue[]>;
  reviewer: Reading<ReviewerFallback[]> & { coverage?: string };
}

// ---------------------------------------------------------------------------
// State between looks
// ---------------------------------------------------------------------------

export type CheckName = "chats" | "main" | "reviewer";
export const CHECK_NAMES: readonly CheckName[] = ["chats", "main", "reviewer"];

export interface SentMessage {
  /** Number within the night; stands in the text, so that its delivery can be found. */
  n: number;
  atMs: number;
  /** What it was about: one stop of a chat, one issue, the reviewer. */
  key: string;
  /** Conversation it is for, or null when no running chat has the name. */
  conversationId: string | null;
  name: string;
}

export interface HeldMessage {
  atMs: number;
  key: string;
  name: string;
}

export interface WatchGap {
  fromMs: number;
  toMs: number;
}

export interface WatchState {
  version: 1;
  coordinatorId: string;
  /** Start of the night: limits count from here. */
  nightStartMs: number;
  /** A message the principal typed after this ends the watch. */
  sinceMs: number;
  lastLookMs: number | null;
  looks: number;
  sent: SentMessage[];
  held: HeldMessage[];
  gaps: WatchGap[];
  /** Gaps that already stand in a report. */
  gapsReported: number;
  /** When the reviewer's log was last read. What it says after that is still to be judged. */
  reviewerReadMs: number | null;
  /** Checks whose failure was reported and that have not succeeded since. */
  failing: Partial<Record<CheckName, string>>;
  /** Every failure of the night, for the morning report. */
  failures: Array<{ atMs: number; check: CheckName; reason: string }>;
  noProviderAskMs: number | null;
  /** When the principal's message ended the watch, or null while it is on. */
  endedMs: number | null;
  /** Start of the run that holds the watch. An older run that finds another one here stops. */
  runMs: number;
}

export function newWatchState(coordinatorId: string, nowMs: number): WatchState {
  return {
    version: 1,
    coordinatorId,
    nightStartMs: nowMs,
    sinceMs: nowMs,
    lastLookMs: null,
    looks: 0,
    sent: [],
    held: [],
    gaps: [],
    gapsReported: 0,
    reviewerReadMs: null,
    failing: {},
    failures: [],
    noProviderAskMs: null,
    endedMs: null,
    runMs: nowMs,
  };
}

/**
 * State for a start from `/sign-off`. A second one within twelve hours continues the night
 * (he answered the list and left again), so the limits still count what was already sent.
 */
export function startNight(
  previous: WatchState | null,
  coordinatorId: string,
  nowMs: number
): WatchState {
  const sameNight = previous !== null && nowMs - previous.nightStartMs < 12 * 60 * MINUTE_MS;
  if (!sameNight) return newWatchState(coordinatorId, nowMs);
  return {
    ...previous,
    sinceMs: nowMs,
    lastLookMs: null,
    reviewerReadMs: null,
    endedMs: null,
  };
}

/** The time in which nobody looked, if it is a gap: since the last look, or since the start. */
function gapUntil(state: WatchState, nowMs: number, config: WatchConfig): WatchGap[] {
  const fromMs = state.lastLookMs ?? state.sinceMs;
  return nowMs - fromMs > GAP_INTERVALS * config.intervalMs ? [{ fromMs, toMs: nowMs }] : [];
}

/** State for the end of the watch: the principal is back. A gap can end with that, too. */
export function endWatch(
  state: WatchState,
  nowMs: number,
  config: WatchConfig = DEFAULT_WATCH_CONFIG
): WatchState {
  return { ...state, gaps: [...state.gaps, ...gapUntil(state, nowMs, config)], endedMs: nowMs };
}

/** The next look is one interval after the last one, or after the start. */
export function nextLookMs(state: WatchState, config: WatchConfig = DEFAULT_WATCH_CONFIG): number {
  return (state.lastLookMs ?? state.sinceMs) + config.intervalMs;
}

// ---------------------------------------------------------------------------
// One look
// ---------------------------------------------------------------------------

export type CheckResult = (
  | { state: "found"; detail: string }
  | { state: "clear" }
  | { state: "could-not-look"; reason: string }
) & { coverage?: string };

export interface OutgoingMessage extends SentMessage {
  address: string | null;
  text: string;
}

export interface LookResult {
  checks: Record<CheckName, CheckResult>;
  /** Idle chats without a message, each with the reason. */
  quiet: Record<string, string>;
  messages: OutgoingMessage[];
  /** The one ask that reaches the principal's phone, when no reviewer is left. */
  ask: { title: string; question: string } | null;
  /** Failures not reported before. */
  newFailures: Array<{ check: CheckName; reason: string }>;
  state: WatchState;
  /** Whether the coordinating chat has to be woken. */
  report: boolean;
}

interface Draft {
  key: string;
  name: string;
  chat: ChatReading | undefined;
  text: string;
}

function clip(text: string, chars: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > chars ? `${safeTruncate(line, chars - 1, "head").trimEnd()}…` : line;
}

export function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function stalledText(stalled: StalledChat): string {
  const named = stalled.tasks.slice(0, MAX_NAMED_TASKS);
  const [first] = named;
  const list = named.map((task) => `- ${task.id} ${clip(task.title, 90)}`).join("\n");
  const rest = stalled.tasks.length - named.length;
  const [what, are] =
    stalled.tasks.length === 1 ? ["it waits", "it is"] : ["each of these waits", "they are"];
  return [
    `Start ${first?.id} now, or say what ${what} for. You have been idle since ${clock(stalled.idleSinceMs)} with nothing running, and ${are} open and yours:`,
    list + (rest > 0 ? `\n(${rest} more)` : ""),
    "Eugene is away. If one of them needs him, file an ask and go on with the next.",
  ].join("\n");
}

function stalledDrafts(stalled: StalledChat[], state: WatchState): Draft[] {
  return stalled
    .map((entry) => ({
      key: `stop:${entry.chat.conversationId}:${entry.chat.stopId}`,
      name: entry.chat.name,
      chat: entry.chat,
      text: stalledText(entry),
    }))
    .filter((draft) => !state.sent.some((message) => message.key === draft.key));
}

function mainDrafts(
  issues: MainRedIssue[],
  owner: ChatReading | undefined,
  state: WatchState,
  nowMs: number,
  config: WatchConfig
): Draft[] {
  return issues.flatMap((issue) => {
    const key = `main:${issue.number}`;
    const earlier = state.sent.filter((message) => message.key === key);
    const last = earlier.at(-1);
    const again =
      earlier.length === 1 &&
      last !== undefined &&
      nowMs - last.atMs >= config.intervalMs &&
      typeof owner?.idleSinceMs === "number";
    if (earlier.length > 0 && !again) return [];
    const opening = again
      ? `Main is still broken, and you are idle. Take issue #${issue.number} now`
      : `Take on issue #${issue.number} now`;
    const text = `${opening}: "${clip(issue.title, 90)}". ${issue.url}\nEugene is away. Fix it or name who does, and close the issue when the workflow passes on main.`;
    return [{ key, name: TESTS_CHAT, chat: owner, text }];
  });
}

/** What is wrong with the provider a fallback left, in words that name the right remedy. */
const CAUSES: Record<ReviewerFallback["cause"], { what: string; remedy: string }> = {
  usage: { what: "plan has no usage left", remedy: "Check when it renews" },
  "sign-in": {
    what: "sign-in is refused",
    remedy: "It does not come back by itself: find out what it takes to sign in again",
  },
  unknown: { what: "plan cannot be used", remedy: "Find out why" },
};

function reviewerDrafts(
  fallbacks: ReviewerFallback[],
  owner: ChatReading | undefined,
  state: WatchState
): Draft[] {
  const first = fallbacks.find((fallback) => fallback.to !== null) ?? fallbacks[0];
  if (!first || state.sent.some((message) => message.key === "reviewer")) return [];
  const next = first.to ? `reviews now run on ${first.to}` : "no other provider took over";
  const { what, remedy } = CAUSES[first.cause];
  const text = `The reviewer's ${first.from} ${what} since ${clock(first.atMs)} at the latest; ${next}.\n${remedy}, and tell the chats that merge what the fallback means for their reviews. Eugene is away.`;
  return [{ key: "reviewer", name: REVIEWER_CHAT, chat: owner, text }];
}

/** The last fallback of the window had nowhere to go: nobody is left to review with. */
function noProviderLeft(fallbacks: ReviewerFallback[]): boolean {
  const last = [...fallbacks].sort((a, b) => a.atMs - b.atMs).at(-1);
  return last !== undefined && last.to === null;
}

function checkOf<T>(reading: Reading<T>, describe: (value: T) => string | null): CheckResult {
  if (!reading.ok) return { state: "could-not-look", reason: reading.reason };
  const detail = describe(reading.value);
  return detail === null ? { state: "clear" } : { state: "found", detail };
}

/** Everything one look decides. Reads nothing but its arguments. */
export function decideLook(
  readings: WatchReadings,
  state: WatchState,
  nowMs: number,
  config: WatchConfig = DEFAULT_WATCH_CONFIG
): LookResult {
  const stalled = readings.chats.ok ? findStalledChats(readings.chats.value, nowMs, config) : [];
  const issues = readings.main.ok ? readings.main.value : [];
  const fallbacks = readings.reviewer.ok ? readings.reviewer.value : [];
  const chats = readings.chats.ok ? readings.chats.value.chats : [];
  const named = (name: string): ChatReading | undefined => chats.find((c) => c.name === name);

  const checks: Record<CheckName, CheckResult> = {
    chats: checkOf(readings.chats, () =>
      stalled.length > 0 ? stalled.map((s) => `${s.chat.name}: ${s.tasks[0]?.id}`).join("; ") : null
    ),
    main: checkOf(readings.main, () =>
      issues.length > 0 ? issues.map((issue) => `#${issue.number}`).join(", ") : null
    ),
    reviewer: checkOf(readings.reviewer, () =>
      fallbacks.length > 0
        ? `${fallbacks.length} fallbacks${noProviderLeft(fallbacks) ? ", no provider left" : ""}`
        : null
    ),
  };

  if (readings.reviewer.ok && readings.reviewer.coverage) {
    checks.reviewer.coverage = readings.reviewer.coverage;
  }

  // The shared services come first, because many chats depend on them.
  const drafts = [
    ...mainDrafts(issues, named(TESTS_CHAT), state, nowMs, config),
    ...reviewerDrafts(fallbacks, named(REVIEWER_CHAT), state),
    ...stalledDrafts(stalled, state),
  ];
  const room = Math.max(0, config.maxMessages - state.sent.length);
  const messages = drafts.slice(0, room).map((draft, index): OutgoingMessage => {
    const n = state.sent.length + index + 1;
    return {
      n,
      atMs: nowMs,
      key: draft.key,
      conversationId: draft.chat?.conversationId ?? null,
      name: draft.name,
      address: draft.chat?.address ?? null,
      text: `[hourly-watch ${n}] ${draft.text}`,
    };
  });
  const held = drafts
    .slice(room)
    .filter((draft) => !state.held.some((entry) => entry.key === draft.key))
    .map((draft) => ({ atMs: nowMs, key: draft.key, name: draft.name }));

  const wantsAsk = noProviderLeft(fallbacks) && state.noProviderAskMs === null;
  const failed = CHECK_NAMES.flatMap((check) => {
    const result = checks[check];
    return result.state === "could-not-look" ? [{ check, reason: result.reason }] : [];
  });
  const newFailures = failed.filter(({ check }) => state.failing[check] === undefined);
  const report = messages.length > 0 || wantsAsk || newFailures.length > 0;
  const gaps = [...state.gaps, ...gapUntil(state, nowMs, config)];
  return {
    checks,
    quiet: readings.chats.ok ? explainQuietChats(readings.chats.value, nowMs, config) : {},
    messages,
    ask: wantsAsk ? noProviderAsk(fallbacks) : null,
    newFailures,
    report,
    state: {
      ...state,
      lastLookMs: nowMs,
      looks: state.looks + 1,
      sent: [
        ...state.sent,
        ...messages.map(({ n, atMs, key, conversationId, name }) => ({
          n,
          atMs,
          key,
          conversationId,
          name,
        })),
      ],
      held: [...state.held, ...held],
      gaps,
      gapsReported: report ? gaps.length : state.gapsReported,
      reviewerReadMs: readings.reviewer.ok ? nowMs : state.reviewerReadMs,
      failing: Object.fromEntries(failed.map(({ check, reason }) => [check, reason])),
      failures: [...state.failures, ...failed.map((failure) => ({ atMs: nowMs, ...failure }))],
      noProviderAskMs: wantsAsk ? nowMs : state.noProviderAskMs,
    },
  };
}

/** The ask that reaches the phone. A refused sign-in never repairs itself, so it says so. */
function noProviderAsk(fallbacks: ReviewerFallback[]): { title: string; question: string } {
  // The latest state of each provider; an earlier cause may be over.
  const latest = new Map(fallbacks.map((fallback) => [fallback.from, fallback]));
  const states = [...latest.values()].map(({ from, cause }) => `${from}: ${CAUSES[cause].what}`);
  const since = clock(fallbacks.at(-1)?.atMs ?? 0);
  const opening = `No provider can review since ${since} at the latest (${states.join("; ")}). New pull requests get no review and cannot merge.`;
  const waits = [...latest.values()].some(({ cause }) => cause === "usage");
  const question = waits
    ? "Do you want to add usage to a plan now, or let the merges wait until one renews? Until then the chats go on with work that needs no merge."
    : "This does not end by itself: a provider needs to be signed in again. Can you do that now? Until then the chats go on with work that needs no merge.";
  return { title: "No reviewer is left, so nothing can merge", question: `${opening} ${question}` };
}
