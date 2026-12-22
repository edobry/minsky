/**
 * The decisions of the hourly watch (mt#5978): which chats are stalled, whether main is
 * broken, whether the reviewer has run out of quota, and which messages follow from that.
 *
 * Everything here is pure: readings, earlier state and the clock in, findings out. The
 * reading is in `./hourly-watch-readers`, the loop in `scripts/hourly-watch.ts`.
 *
 * Two questions are shared with the check that runs when a single chat stops (mt#4658):
 * "is something running" ({@link classifyCommand}) and "which tasks does this chat own"
 * (`./chat-record`, tasks it filed or took on). Both use the same patterns on purpose.
 */

import { safeTruncate } from "@minsky/shared/safe-truncate";

const MINUTE_MS = 60_000;

export interface WatchConfig {
  /** Time between two looks. */
  intervalMs: number;
  /** A chat counts as idle after this long. */
  idleMs: number;
  /** A background command that only waits counts as running work for this long. */
  waitMs: number;
  /** Most messages to all chats together in one night. */
  maxMessages: number;
}

export const DEFAULT_WATCH_CONFIG: WatchConfig = {
  intervalMs: 60 * MINUTE_MS,
  idleMs: 15 * MINUTE_MS,
  waitMs: 60 * MINUTE_MS,
  maxMessages: 12,
};

/** Two looks further apart than this many intervals are a gap (90 minutes for one hour). */
const GAP_INTERVALS = 1.5;
/** Most tasks named in one message. */
export const MAX_NAMED_TASKS = 3;
/** How long a chat's statement that its work is paused counts. */
const PAUSE_MS = 12 * 60 * MINUTE_MS;
/** The chats that own the two shared services, by the title they carry in the app. */
export const TESTS_CHAT = "Tests and CI supervisor";
export const REVIEWER_CHAT = "Reviewer supervisor";

// ---------------------------------------------------------------------------
// Readings
// ---------------------------------------------------------------------------

/** What a reader returns: the facts, or the reason it could not look. Never "nothing" for both. */
export type Reading<T> = { ok: true; value: T } | { ok: false; reason: string };

export interface BackgroundCommand {
  id: string;
  /** The shell command as the chat gave it; empty for a tool call that has none. */
  command: string;
  startedMs: number;
  /** Started with the Monitor tool, which reports on something else and does no work itself. */
  monitor: boolean;
}

export interface ChatReading {
  conversationId: string;
  name: string;
  /** Where `SendMessage` reaches it, or null when only the name is known. */
  address: string | null;
  /** When it stopped, or null while it is busy. Compacting an idle chat does not change it. */
  idleSinceMs: number | null;
  /** Names this stop: the chat's last own line. */
  stopId: string;
  /** Background commands without an end notice. */
  commands: BackgroundCommand[];
  /** When its next timer fires, or null. */
  nextTimerMs: number | null;
  /** Tasks it filed or took on, latest first. */
  ownTaskIds: string[];
  /** Its closing message asks the principal something. */
  endedWithQuestion: boolean;
  /** When it last said that its work is paused, or null. */
  pausedMs: number | null;
}

export interface TaskReading {
  id: string;
  title: string;
  status: string;
  kind: string;
  tags: string;
  /** Its spec, or the first part of a long one. Says when a task was filed for later. */
  spec: string;
  /** The conversation with the most recent claim, or null. */
  lastClaimedBy: string | null;
  openDependencies: number;
  openChildren: number;
}

/** An open ask that waits for the principal. */
export interface AskReading {
  taskId: string | null;
  text: string;
  /** The conversation that filed it, or null. */
  filedBy: string | null;
}

export interface ChatsReading {
  chats: ChatReading[];
  tasks: TaskReading[];
  asks: AskReading[];
}

export interface MainRedIssue {
  number: number;
  title: string;
  url: string;
}

/** One provider that ran out of quota during a review; `to` is null when none was left. */
export interface ReviewerFallback {
  atMs: number;
  from: string;
  to: string | null;
}

export interface WatchReadings {
  chats: Reading<ChatsReading>;
  main: Reading<MainRedIssue[]>;
  reviewer: Reading<ReviewerFallback[]>;
}

// ---------------------------------------------------------------------------
// Is something running
// ---------------------------------------------------------------------------

export type CommandClass =
  | { kind: "watch" }
  | { kind: "ask-wait"; askId: string }
  | { kind: "pr-wait"; taskId: string }
  | { kind: "wait" }
  | { kind: "work" };

const WATCH_RE = /\bhourly-watch\.ts\b/;
// These two take the whole command: anything before or after the wait could be work.
const ASK_WAIT_RE =
  /^(?:cd [^;&|]+&&\s*)?minsky (?:tools )?asks wait-for-response (\S+)(?: --?[\w-]+(?:[ =][^\s;&|]+)?)*$/;
const PR_WAIT_RE =
  /^(?:cd [^;&|]+&&\s*)?minsky (?:tools )?session pr (?:wait-for-review|drive|checks)\b[^;&]*?--task[ =]['"]?([a-z]+#\d+)\b[^;&]*$/;
/** A loop that sleeps, a plain sleep, a script named for it, or a command that only waits. */
const WAIT_RE =
  /\b[\w-]*(?:watch|wait)[\w-]*\.(?:ts|js|mjs|sh|py)\b|\b(?:while|until|for)\b[\s\S]*\bsleep \S|^\s*sleep \S|\bminsky (?:tools )?(?:session pr (?:wait-for-review|drive|checks)|deployment wait-for-latest)\b|\bgh run watch\b|\btail -[a-zA-Z]*[fF]/;

/** What a background command is there for. Unknown commands are work. */
export function classifyCommand(command: string): CommandClass {
  if (WATCH_RE.test(command)) return { kind: "watch" };
  // Redirections are dropped first: the `&` in `2>&1` starts no second command.
  const text = command.replace(/\d?>(?:&\d|\S+)/g, "").trim();
  const askId = ASK_WAIT_RE.exec(text)?.[1];
  if (askId) return { kind: "ask-wait", askId };
  const taskId = PR_WAIT_RE.exec(text)?.[1];
  if (taskId) return { kind: "pr-wait", taskId: taskId.toLowerCase() };
  return WAIT_RE.test(text) ? { kind: "wait" } : { kind: "work" };
}

/**
 * Why a chat counts as having something running, or as paused, or null. Waiting for an ask and this watch
 * itself never count. Any other wait counts for one hour, because a chat can wait for one
 * thing all night while other work of its own lies there.
 */
export function notStalledReason(
  chat: ChatReading,
  nowMs: number,
  config: WatchConfig = DEFAULT_WATCH_CONFIG
): string | null {
  for (const command of chat.commands) {
    const { kind } = classifyCommand(command.command);
    if (kind === "work" && !command.monitor) return "a background command is running";
    const waits = kind === "wait" || kind === "pr-wait" || kind === "work";
    if (waits && nowMs - command.startedMs < config.waitMs) return "it is waiting for something";
  }
  const { nextTimerMs, pausedMs } = chat;
  if (pausedMs !== null && nowMs - pausedMs < PAUSE_MS) return "its work is paused";
  if (nextTimerMs !== null && nextTimerMs > nowMs && nextTimerMs - nowMs <= config.waitMs)
    return "a timer is set";
  return null;
}

// ---------------------------------------------------------------------------
// Which tasks could the chat start
// ---------------------------------------------------------------------------

/** Work nobody has begun, in the order in which to name it. */
const UNTOUCHED_STATUSES = ["READY", "TODO"];
/** Planning begun and left: in the replayed night most of these had been set aside. */
const PARKED_STATUSES = ["PLANNING"];
/** Begun: a stopped chat's own unfinished work, which is mostly what it stopped on. */
const BEGUN_STATUSES = ["IN-PROGRESS", "IN-REVIEW"];
const OPEN_STATUSES = [...UNTOUCHED_STATUSES, ...PARKED_STATUSES, ...BEGUN_STATUSES];
/** Kinds that are never started themselves; their children or members are. */
const CONTAINER_KINDS = new Set(["umbrella", "work-package"]);
/** What a spec says when its task was filed for later on purpose, or put on hold since. */
const FILED_LATER_RES = [
  /^\W*Backlog\b/im,
  /\b(?:do not|don't) start\b|\bnot started before\b/i,
  /\bwaits? for (?:data|an? (?:decision|answer)|Eugene|his (?:yes|answer|decision))\b/i,
  /\bnot right now\b/i,
  /\bstarts? (?:it |this )?only (?:after|once|when)\b/i,
  // An instruction ("Start stage 2 when ..."), not a description ("the service starts when").
  /(?:^|[.:] )Start (?:\w+ ){0,3}(?:after|once|when)\b/m,
  /^\s*- \[ \] Eugene has (?:chosen|decided|answered|approved)\b/im,
  /^#+ Hold\b|\b(?:decided to hold|is on hold|it is held)\b/im,
];

function mentionsTask(ask: AskReading, taskId: string): boolean {
  if (ask.taskId === taskId) return true;
  return new RegExp(`${taskId.replace("#", "(?:#|%23)")}\\b`, "i").test(ask.text);
}

/** Whether the task itself says that nobody should begin it yet. */
export function isFiledForLater(task: Pick<TaskReading, "tags" | "spec">): boolean {
  return (
    /\b(?:backlog|later)\b/i.test(task.tags) || FILED_LATER_RES.some((re) => re.test(task.spec))
  );
}

/** Why this chat cannot start one of its open tasks now, or null if it can. */
export function obstacle(
  task: TaskReading,
  chat: ChatReading,
  asks: readonly AskReading[]
): string | null {
  if (!OPEN_STATUSES.includes(task.status)) return "status";
  if (CONTAINER_KINDS.has(task.kind) || task.openChildren > 0) return "parent";
  if (task.openDependencies > 0) return "blocked";
  // Filing a task leaves no claim, so none at all is still this chat's own.
  if (task.lastClaimedBy !== null && task.lastClaimedBy !== chat.conversationId)
    return "claimed-by-another-chat";
  if (asks.some((ask) => mentionsTask(ask, task.id))) return "open-ask";
  if (isFiledForLater(task)) return "filed-for-later";
  const watched = chat.commands.some((command) => {
    const found = classifyCommand(command.command);
    return found.kind === "pr-wait" && found.taskId === task.id;
  });
  return watched ? "watched" : null;
}

/**
 * The tasks this chat could start now, the one to start first on top. Untouched tasks if there
 * are any, else those it had begun to plan, else its unfinished work: in the replayed night
 * all of that unfinished work was what the chat had stopped on.
 *
 * A question the chat asked without filing it as an ask is most likely about its unfinished
 * work, or about its only task, so those do not count then.
 */
export function startableTasks(chat: ChatReading, reading: ChatsReading): TaskReading[] {
  const byId = new Map(reading.tasks.map((task) => [task.id, task]));
  const open = chat.ownTaskIds
    .map((id) => byId.get(id))
    .filter((task): task is TaskReading => task !== undefined)
    .filter((task) => obstacle(task, chat, reading.asks) === null);
  const inOrder = (statuses: string[]): TaskReading[] =>
    statuses.flatMap((status) => open.filter((task) => task.status === status));
  const untouched = inOrder(UNTOUCHED_STATUSES);
  const parked = inOrder(PARKED_STATUSES);
  const filedItsQuestion = reading.asks.some((ask) => ask.filedBy === chat.conversationId);
  if (chat.endedWithQuestion && !filedItsQuestion && untouched.length + parked.length < 2)
    return [];
  return [untouched, parked, inOrder(BEGUN_STATUSES)].find((tasks) => tasks.length > 0) ?? [];
}

export interface StalledChat {
  chat: ChatReading;
  idleSinceMs: number;
  tasks: TaskReading[];
}

/** Chats that are idle with nothing running while they own a task they could start. */
export function findStalledChats(
  reading: ChatsReading,
  nowMs: number,
  config: WatchConfig = DEFAULT_WATCH_CONFIG
): StalledChat[] {
  return reading.chats
    .flatMap((chat) => {
      const { idleSinceMs } = chat;
      if (idleSinceMs === null || nowMs - idleSinceMs < config.idleMs) return [];
      if (notStalledReason(chat, nowMs, config) !== null) return [];
      const tasks = startableTasks(chat, reading);
      return tasks.length > 0 ? [{ chat, idleSinceMs, tasks }] : [];
    })
    .sort((a, b) => a.idleSinceMs - b.idleSinceMs);
}

/** Why each chat that is idle long enough got no message, for the log of looks. */
export function explainQuietChats(
  reading: ChatsReading,
  nowMs: number,
  config: WatchConfig = DEFAULT_WATCH_CONFIG
): Record<string, string> {
  const stalled = new Set(findStalledChats(reading, nowMs, config).map(({ chat }) => chat));
  const byId = new Map(reading.tasks.map((task) => [task.id, task]));
  const reasons: Record<string, string> = {};
  for (const chat of reading.chats) {
    const { idleSinceMs } = chat;
    if (idleSinceMs === null || nowMs - idleSinceMs < config.idleMs || stalled.has(chat)) continue;
    const open = chat.ownTaskIds.flatMap((id) => byId.get(id) ?? []);
    const left = open.map((task) => `${task.id} ${obstacle(task, chat, reading.asks) ?? "asked"}`);
    reasons[chat.name] =
      notStalledReason(chat, nowMs, config) ??
      (left.length > 0 ? `nothing to start: ${left.join(", ")}` : "no open task of its own");
  }
  return reasons;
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
  return { ...previous, sinceMs: nowMs, lastLookMs: null, endedMs: null };
}

/** The next look is one interval after the last one, or after the start. */
export function nextLookMs(state: WatchState, config: WatchConfig = DEFAULT_WATCH_CONFIG): number {
  return (state.lastLookMs ?? state.sinceMs) + config.intervalMs;
}

// ---------------------------------------------------------------------------
// One look
// ---------------------------------------------------------------------------

export type CheckResult =
  | { state: "found"; detail: string }
  | { state: "clear" }
  | { state: "could-not-look"; reason: string };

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

function clock(ms: number): string {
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

function reviewerDrafts(
  fallbacks: ReviewerFallback[],
  owner: ChatReading | undefined,
  state: WatchState
): Draft[] {
  const first = fallbacks.find((fallback) => fallback.to !== null) ?? fallbacks[0];
  if (!first || state.sent.some((message) => message.key === "reviewer")) return [];
  const next = first.to ? `reviews now run on ${first.to}` : "no other provider took over";
  const text = `The reviewer's ${first.from} plan has no usage left since ${clock(first.atMs)} at the latest; ${next}.\nCheck when it renews, and tell the chats that merge what the fallback means for their reviews. Eugene is away.`;
  return [{ key: "reviewer", name: REVIEWER_CHAT, chat: owner, text }];
}

/** The last fallback of the window had nowhere to go: no plan is left to review with. */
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
  const gap =
    state.lastLookMs !== null && nowMs - state.lastLookMs > GAP_INTERVALS * config.intervalMs
      ? [{ fromMs: state.lastLookMs, toMs: nowMs }]
      : [];

  const report = messages.length > 0 || wantsAsk || newFailures.length > 0;
  const gaps = [...state.gaps, ...gap];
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
      failing: Object.fromEntries(failed.map(({ check, reason }) => [check, reason])),
      failures: [...state.failures, ...failed.map((failure) => ({ atMs: nowMs, ...failure }))],
      noProviderAskMs: wantsAsk ? nowMs : state.noProviderAskMs,
    },
  };
}

function noProviderAsk(fallbacks: ReviewerFallback[]): { title: string; question: string } {
  const providers = [...new Set(fallbacks.map((fallback) => fallback.from))].join(" and ");
  return {
    title: "No reviewer has usage left, so nothing can merge",
    question: `Every plan the reviewer can use is out of usage (${providers}), since ${clock(fallbacks.at(-1)?.atMs ?? 0)} at the latest. New pull requests get no review and cannot merge until a plan renews. Do you want to add usage to one of them now, or let the merges wait until it renews? Waiting costs nothing but time: the chats go on with work that needs no merge.`,
  };
}

// ---------------------------------------------------------------------------
// Texts for the coordinating chat
// ---------------------------------------------------------------------------

function span(gap: WatchGap): string {
  return `${clock(gap.fromMs)} to ${clock(gap.toMs)}`;
}

/** What the coordinating chat reads when the program ends with something to report. */
export function renderReport(
  result: LookResult,
  previous: WatchState,
  restartCommand: string
): string {
  const parts: string[] = [];
  for (const message of result.messages) {
    const own = message.conversationId === previous.coordinatorId;
    const to = own
      ? `For you, ${message.name}. Do this yourself after the other steps:`
      : `Send with SendMessage to ${message.address ?? `the chat titled "${message.name}"`} (${message.name}), word for word:`;
    parts.push(`${to}\n${message.text}`);
  }
  if (result.ask) {
    parts.push(
      `File one ask with asks_create, kind "direction.decide", severity "incident" (it reaches his phone):\nTitle: ${result.ask.title}\nQuestion: ${result.ask.question}`
    );
  }
  for (const { check, reason } of result.newFailures) {
    parts.push(
      `Could not look at ${CHECK_LABELS[check]}, twice, five minutes apart: ${reason}. This is not "all fine". Look yourself once if you can; the watch keeps trying and stays quiet about it until it works again.`
    );
  }
  const gaps = result.state.gaps.slice(previous.gapsReported);
  if (gaps.length > 0) {
    parts.push(
      `Nobody looked from ${gaps.map(span).join(", ")} (Mac asleep or app closed). For the morning report.`
    );
  }
  const steps = parts.map((part, index) => `${index + 1}. ${part}`);
  steps.push(
    `${steps.length + 1}. Start the watch again with Bash and run_in_background: true, then end your turn:\n${restartCommand}`
  );
  return ["Hourly watch: something to pass on. Do these steps and nothing else.", ...steps].join(
    "\n\n"
  );
}

const CHECK_LABELS: Record<CheckName, string> = {
  chats: "the chats",
  main: "the main branch",
  reviewer: "the reviewer",
};

/** Tokens of one turn, by kind; `reads` is what was read from the cache. */
export interface TurnUsage {
  calls: number;
  tokens: number;
}

export interface NightUsage {
  /** Turns of the coordinating chat that a report started. */
  relay: TurnUsage[];
  /** First turn of a chat after a message of the watch, by message number. */
  woken: Array<{ n: number; usage: TurnUsage | null }>;
}

function total(usages: Array<TurnUsage | null>): number {
  return usages.reduce((sum, usage) => sum + (usage?.tokens ?? 0), 0);
}

/** The report at the end of the night, with the usage as a number. */
export function renderMorningReport(state: WatchState, usage: Reading<NightUsage>): string {
  const lines = [
    `Hourly watch: Eugene is back, so it has ended. Don't start it again until he signs off. Tell him this, briefly:`,
    `- Looks: ${state.looks}, from ${clock(state.nightStartMs)}.`,
    `- Messages: ${state.sent.length}${state.sent.length > 0 ? ` (${state.sent.map((m) => `${m.n} ${clock(m.atMs)} ${m.name}`).join("; ")})` : ""}.`,
  ];
  if (state.held.length > 0)
    lines.push(
      `- Held back by the limit: ${state.held.map((h) => `${clock(h.atMs)} ${h.name}`).join("; ")}.`
    );
  if (state.noProviderAskMs !== null)
    lines.push(`- One ask went to his phone at ${clock(state.noProviderAskMs)}: no reviewer left.`);
  if (state.gaps.length > 0) lines.push(`- Nobody looked: ${state.gaps.map(span).join(", ")}.`);
  if (state.failures.length > 0) {
    const byCheck = CHECK_NAMES.flatMap((check) => {
      const failures = state.failures.filter((failure) => failure.check === check);
      const last = failures.at(-1);
      return last ? [`${CHECK_LABELS[check]} ${failures.length} times (${last.reason})`] : [];
    });
    lines.push(`- Could not look: ${byCheck.join("; ")}.`);
  }
  if (!usage.ok) {
    lines.push(`- Usage: could not be added up (${usage.reason}).`);
  } else {
    const { relay, woken } = usage.value;
    const missing = woken.filter((entry) => entry.usage === null).map((entry) => entry.n);
    lines.push(
      `- Usage: ${total(relay).toLocaleString("en-US")} tokens for ${relay.length} turns in this chat, ${total(woken.map((entry) => entry.usage)).toLocaleString("en-US")} for the first turn of each woken chat. Both include what was re-read from the cache.`
    );
    if (missing.length > 0) lines.push(`- Never arrived: message ${missing.join(", ")}.`);
  }
  return lines.join("\n");
}
