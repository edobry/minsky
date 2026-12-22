/**
 * Replays a recorded night through {@link decideLook} (mt#5978): the timeline of a fixture in,
 * the messages the watch would have sent out. Used by the test and to judge a changed rule.
 */

import { decideLook, newWatchState, type SentMessage } from "./hourly-watch";
import {
  DEFAULT_WATCH_CONFIG,
  type AskReading,
  type ChatReading,
  type ChatsReading,
  type TaskReading,
  type WatchConfig,
} from "./stalled-chats";

const MINUTE_MS = 60_000;

/** A span in minutes after the start; `to: null` means it was still open at the end. */
interface Span {
  from: number;
  to: number | null;
}

/** Everything the decisions need to know about one night, without any text of a chat. */
export interface NightTimeline {
  about: string;
  minutes: number;
  chats: Array<{
    name: string;
    /**
     * `question`: it ended by asking something. `paused`: since when its work was paused.
     * `explained`: tasks it said something waits for, with the minute it said so.
     */
    idle: Array<
      Span & {
        stop: number;
        question: boolean;
        paused: number | null;
        explained: Array<[string, number]>;
      }
    >;
    commands: Array<Span & { is: string }>;
  }>;
  tasks: Array<{
    id: string;
    kind: string;
    created: number;
    status: Array<{ at: number; is: string }>;
    /** When a chat filed the task or took it on. */
    own: Array<{ chat: string; at: number }>;
    claims: Array<{ chat: string; at: number }>;
    /** Lifetimes of its dependencies and of its children. */
    blocked: Array<[number, number | null]>;
    children: Array<[number, number | null]>;
    /** From when its spec said that nobody should begin it yet; false when that was lifted. */
    later: Array<{ at: number; is: boolean }>;
  }>;
  asks: Array<Span & { by: string | null; about: string[] }>;
}

/** One command per class, because the fixture does not hold the real ones. */
const COMMAND_OF: Record<string, string> = {
  watch: "bun scripts/hourly-watch.ts --execute",
  "ask-wait": "minsky tools asks wait-for-response ask#1 --until-answered",
  "pr-wait": "minsky session pr drive --task mt#1",
  wait: "sleep 60",
  monitor: "",
  work: "bun run build",
};

const during = (from: number, to: number | null, at: number): boolean =>
  from <= at && (to === null || to > at);

/** What the readers would have returned at a minute of the night. */
export function readingAt(night: NightTimeline, at: number, startMs: number): ChatsReading {
  const ms = (minute: number): number => startMs + minute * MINUTE_MS;
  const latest = <T extends { at: number }>(entries: T[]): T | undefined =>
    entries.filter((entry) => entry.at <= at).at(-1);
  const existing = night.tasks.filter((task) => task.created <= at);
  const chats = night.chats.map((chat): ChatReading => {
    const idle = chat.idle.find((span) => during(span.from, span.to, at));
    // A compaction splits a stretch in two, but it is still the same stop.
    const stopped = chat.idle.find((span) => span.stop === idle?.stop);
    const own = existing.flatMap((task) => {
      const taken = latest(task.own.filter((entry) => entry.chat === chat.name));
      return taken ? [{ id: task.id, at: taken.at }] : [];
    });
    return {
      conversationId: chat.name,
      name: chat.name,
      address: null,
      idleSinceMs: stopped ? ms(stopped.from) : null,
      stopId: String(idle?.stop ?? ""),
      commands: chat.commands
        .filter((command) => during(command.from, command.to, at))
        .map((command, index) => ({
          id: String(index),
          command: COMMAND_OF[command.is] ?? "",
          startedMs: ms(command.from),
          monitor: command.is === "monitor",
        })),
      nextTimerMs: null,
      ownTaskIds: own.sort((a, b) => b.at - a.at).map((task) => task.id),
      endedWithQuestion: idle?.question ?? false,
      pausedMs: typeof idle?.paused === "number" ? ms(idle.paused) : null,
      explained: new Map(idle?.explained.map(([id, minute]) => [id, ms(minute)])),
    };
  });
  const tasks = existing.map(
    (task): TaskReading => ({
      id: task.id,
      title: task.id,
      status: latest(task.status)?.is ?? "TODO",
      kind: task.kind,
      tags: "",
      spec: latest(task.later)?.is ? "Backlog" : "",
      lastClaimedBy: latest(task.claims)?.chat ?? null,
      openDependencies: task.blocked.filter(([from, to]) => during(from, to, at)).length,
      openChildren: task.children.filter(([from, to]) => during(from, to, at)).length,
    })
  );
  const asks = night.asks
    .filter((ask) => during(ask.from, ask.to, at))
    .flatMap((ask): AskReading[] =>
      (ask.about.length > 0 ? ask.about : [null]).map((taskId) => ({
        taskId,
        text: "",
        filedBy: ask.by,
      }))
    );
  return { chats, tasks, asks };
}

export interface ReplayedMessage extends SentMessage {
  /** Minute of the night. */
  minute: number;
  /** The tasks it names, the one to start first on top. */
  taskIds: string[];
}

/** All messages about stalled chats, with the first look at `firstLook` minutes. */
export function replayNight(
  night: NightTimeline,
  firstLook: number,
  config: WatchConfig = DEFAULT_WATCH_CONFIG
): ReplayedMessage[] {
  const startMs = Date.parse("2026-12-22T04:57:00Z");
  let state = newWatchState("coordinator", startMs);
  const messages: ReplayedMessage[] = [];
  for (let minute = firstLook; minute < night.minutes; minute += config.intervalMs / MINUTE_MS) {
    const result = decideLook(
      {
        chats: { ok: true, value: readingAt(night, minute, startMs) },
        main: { ok: true, value: [] },
        reviewer: { ok: true, value: [] },
      },
      state,
      startMs + minute * MINUTE_MS,
      config
    );
    for (const { text, address: _address, ...message } of result.messages)
      messages.push({
        ...message,
        minute,
        taskIds: text.match(/^- (\S+)/gm)?.map((l) => l.slice(2)) ?? [],
      });
    ({ state } = result);
  }
  return messages;
}
