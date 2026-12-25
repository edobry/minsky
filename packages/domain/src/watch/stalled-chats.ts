/**
 * Which chats are stalled (mt#5978): idle, with nothing running, while they own a task they
 * could start. Pure: readings and the clock in, chats out.
 *
 * Two questions are shared with the check that runs when a single chat stops (mt#4658):
 * "is something running" ({@link classifyCommand}) and "which tasks does this chat own"
 * (`./chat-record`, tasks it filed or took on). Both use the same patterns on purpose.
 */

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

/** How long a chat's statement counts that its work is paused, or that a task waits. */
const STATEMENT_MS = 12 * 60 * MINUTE_MS;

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
  /** Own tasks it said something waits for, with the time it said so. */
  explained: ReadonlyMap<string, number>;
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
  if (pausedMs !== null && nowMs - pausedMs < STATEMENT_MS) return "its work is paused";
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
/** Whether a task of this kind is never started itself. */
export function isContainerKind(kind: string): boolean {
  return CONTAINER_KINDS.has(kind);
}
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
  /^\W*When: (?!now\b)/im,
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
  asks: readonly AskReading[],
  nowMs: number
): string | null {
  if (!OPEN_STATUSES.includes(task.status)) return "status";
  if (CONTAINER_KINDS.has(task.kind) || task.openChildren > 0) return "parent";
  if (task.openDependencies > 0) return "blocked";
  // Filing a task leaves no claim, so none at all is still this chat's own.
  if (task.lastClaimedBy !== null && task.lastClaimedBy !== chat.conversationId)
    return "claimed-by-another-chat";
  if (asks.some((ask) => mentionsTask(ask, task.id))) return "open-ask";
  if (isFiledForLater(task)) return "filed-for-later";
  if (nowMs - (chat.explained.get(task.id) ?? -Infinity) < STATEMENT_MS) return "explained";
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
export function startableTasks(
  chat: ChatReading,
  reading: ChatsReading,
  nowMs: number
): TaskReading[] {
  const byId = new Map(reading.tasks.map((task) => [task.id, task]));
  const open = chat.ownTaskIds
    .map((id) => byId.get(id))
    .filter((task): task is TaskReading => task !== undefined)
    .filter((task) => obstacle(task, chat, reading.asks, nowMs) === null);
  const inOrder = (statuses: string[]): TaskReading[] =>
    statuses.flatMap((status) => open.filter((task) => task.status === status));
  const untouched = inOrder(UNTOUCHED_STATUSES);
  const parked = inOrder(PARKED_STATUSES);
  const filedItsQuestion = reading.asks.some((ask) => ask.filedBy === chat.conversationId);
  if (chat.endedWithQuestion && !filedItsQuestion && untouched.length + parked.length < 2)
    return [];
  // A wait that goes on is most likely for the unfinished work, even after its hour is over.
  const waits = chat.commands.some(({ command }) =>
    ["wait", "pr-wait"].includes(classifyCommand(command).kind)
  );
  const begun = waits ? [] : inOrder(BEGUN_STATUSES);
  return [untouched, parked, begun].find((tasks) => tasks.length > 0) ?? [];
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
      const tasks = startableTasks(chat, reading, nowMs);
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
    const left = open.map(
      (task) => `${task.id} ${obstacle(task, chat, reading.asks, nowMs) ?? "set aside"}`
    );
    reasons[chat.name] =
      notStalledReason(chat, nowMs, config) ??
      (left.length > 0 ? `nothing to start: ${left.join(", ")}` : "no open task of its own");
  }
  return reasons;
}
