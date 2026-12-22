import { describe, expect, test } from "bun:test";
import nightFixture from "./__fixtures__/night-2026-12-21.json";
import {
  decideLook,
  newWatchState,
  nextLookMs,
  startNight,
  TESTS_CHAT,
  type LookResult,
  type ReviewerFallback,
  type WatchReadings,
  type WatchState,
} from "./hourly-watch";
import { renderMorningReport, renderReport } from "./hourly-watch-text";
import {
  classifyCommand,
  findStalledChats,
  isFiledForLater,
  notStalledReason,
  type AskReading,
  type BackgroundCommand,
  type ChatReading,
  type ChatsReading,
  type TaskReading,
} from "./stalled-chats";
import { replayNight, type NightTimeline } from "./replay-night";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = Date.parse("2026-12-22T07:00:00Z");
const CHAT = "chat-a";
const COORDINATOR = "coordinator";
const TASK = "mt#1";
const WATCH = "bun scripts/hourly-watch.ts --execute";
const WAIT = "until curl -s x; do sleep 30; done";
const ASK_WAIT = "minsky tools asks wait-for-response ask#9 --waiter-id w --until-answered";

function chat(overrides: Partial<ChatReading> = {}): ChatReading {
  return {
    conversationId: CHAT,
    name: "Design supervisor",
    address: "local_1",
    idleSinceMs: NOW - 20 * MINUTE,
    stopId: "stop-1",
    commands: [],
    nextTimerMs: null,
    ownTaskIds: [TASK],
    endedWithQuestion: false,
    pausedMs: null,
    explained: new Map(),
    ...overrides,
  };
}

function task(overrides: Partial<TaskReading> = {}): TaskReading {
  return {
    id: TASK,
    title: "Keep the filter bar in place",
    status: "TODO",
    kind: "implementation",
    tags: "[]",
    spec: "## Summary\nA plain task.",
    lastClaimedBy: CHAT,
    openDependencies: 0,
    openChildren: 0,
    ...overrides,
  };
}

function reading(
  chats: ChatReading[] = [chat()],
  tasks: TaskReading[] = [task()],
  asks: AskReading[] = []
): ChatsReading {
  return { chats, tasks, asks };
}

function readings(overrides: Partial<WatchReadings> = {}): WatchReadings {
  return {
    chats: { ok: true, value: reading([], []) },
    main: { ok: true, value: [] },
    reviewer: { ok: true, value: [] },
    ...overrides,
  };
}

const state = (overrides: Partial<WatchState> = {}): WatchState => ({
  ...newWatchState(COORDINATOR, NOW - HOUR),
  ...overrides,
});

const command = (text: string, ageMs = 5 * MINUTE, monitor = false): BackgroundCommand => ({
  id: "b1",
  command: text,
  startedMs: NOW - ageMs,
  monitor,
});

const named = (value: ChatsReading): string[][] =>
  findStalledChats(value, NOW).map(({ tasks }) => tasks.map(({ id }) => id));

const look = (r: Partial<WatchReadings>, s: WatchState = state(), nowMs = NOW): LookResult =>
  decideLook(readings(r), s, nowMs);

describe("what counts as running", () => {
  test("tells waits from work", () => {
    expect(classifyCommand(ASK_WAIT).kind).toBe("ask-wait");
    expect(classifyCommand("minsky session pr drive --task mt#7 2>&1")).toEqual({
      kind: "pr-wait",
      taskId: "mt#7",
    });
    expect(classifyCommand(WAIT).kind).toBe("wait");
    expect(classifyCommand("cd /x && bun watch-asks.ts").kind).toBe("wait");
    expect(classifyCommand(WATCH).kind).toBe("watch");
    expect(classifyCommand("bun run build").kind).toBe("work");
    expect(classifyCommand(`${ASK_WAIT}; bun run build`).kind).toBe("work");
  });

  test("a wait for an ask and this watch never count, however new they are", () => {
    const commands = [command(ASK_WAIT), command(`${WATCH} --start`)];
    expect(notStalledReason(chat({ commands }), NOW)).toBeNull();
  });

  test("another wait counts for one hour, work for as long as it runs", () => {
    expect(notStalledReason(chat({ commands: [command(WAIT, 59 * MINUTE)] }), NOW)).not.toBeNull();
    expect(notStalledReason(chat({ commands: [command(WAIT, 61 * MINUTE)] }), NOW)).toBeNull();
    expect(notStalledReason(chat({ commands: [command("bun x", 5 * HOUR)] }), NOW)).not.toBeNull();
    const monitor = command("bun x", 5 * HOUR, true);
    expect(notStalledReason(chat({ commands: [monitor] }), NOW)).toBeNull();
  });

  test("a chat that said its work is paused is left alone, for half a day", () => {
    expect(notStalledReason(chat({ pausedMs: NOW - 11 * HOUR }), NOW)).not.toBeNull();
    expect(notStalledReason(chat({ pausedMs: NOW - 13 * HOUR }), NOW)).toBeNull();
  });

  test("a timer counts when it fires within the hour", () => {
    expect(notStalledReason(chat({ nextTimerMs: NOW + 30 * MINUTE }), NOW)).not.toBeNull();
    expect(notStalledReason(chat({ nextTimerMs: NOW + 26 * HOUR }), NOW)).toBeNull();
  });
});

describe("stalled chats", () => {
  test("finds an idle chat that owns a startable task", () => {
    expect(named(reading())).toEqual([[TASK]]);
  });

  test("finds a chat that waits for an ask and owns another startable task", () => {
    const waiting = chat({
      commands: [command(ASK_WAIT)],
      ownTaskIds: [TASK, "mt#2"],
      endedWithQuestion: true,
    });
    const ask = { taskId: "mt#2", text: "Which layout?", filedBy: CHAT };
    expect(named(reading([waiting], [task(), task({ id: "mt#2" })], [ask]))).toEqual([[TASK]]);
  });

  test("forgets after half a day what a chat said its task waits for", () => {
    const explained = new Map([[TASK, NOW - 13 * HOUR]]);
    expect(named(reading([chat({ explained })]))).toEqual([[TASK]]);
  });

  test("a wait that is over its hour does not hold untouched work", () => {
    const commands = [command(WAIT, 2 * HOUR)];
    expect(named(reading([chat({ commands })]))).toEqual([[TASK]]);
  });

  test("counts a task the chat only filed, because filing leaves no claim", () => {
    expect(named(reading([chat()], [task({ lastClaimedBy: null })]))).toEqual([[TASK]]);
  });

  const silent: Array<[string, ChatsReading]> = [
    ["busy", reading([chat({ idleSinceMs: null })])],
    ["idle for 14 minutes", reading([chat({ idleSinceMs: NOW - 14 * MINUTE })])],
    ["with a blocked task", reading([chat()], [task({ openDependencies: 1 })])],
    ["whose task another chat claimed", reading([chat()], [task({ lastClaimedBy: "chat-b" })])],
    ["whose task has open children", reading([chat()], [task({ openChildren: 2 })])],
    ["whose task is an umbrella", reading([chat()], [task({ kind: "umbrella" })])],
    ["whose task is blocked by status", reading([chat()], [task({ status: "BLOCKED" })])],
    [
      "whose task has an open ask",
      reading([chat()], [task()], [{ taskId: TASK, text: "", filedBy: null }]),
    ],
    [
      "whose task an open ask names in its text",
      reading([chat()], [task()], [{ taskId: null, text: "May mt#1 begin?", filedBy: CHAT }]),
    ],
    [
      "that asked something about its only task without filing it",
      reading([chat({ endedWithQuestion: true })]),
    ],
    [
      "that said what its task waits for",
      reading([chat({ explained: new Map([[TASK, NOW - 11 * HOUR]]) })]),
    ],
    [
      "that still waits for something and has only unfinished work",
      reading([chat({ commands: [command(WAIT, 2 * HOUR)] })], [task({ status: "IN-REVIEW" })]),
    ],
    [
      "whose pull request a command watches",
      reading(
        [chat({ commands: [command("minsky session pr drive --task mt#1", 2 * HOUR)] })],
        [task({ status: "IN-REVIEW" })]
      ),
    ],
  ];
  test.each(silent)("is silent about a chat %s", (_, value) => {
    expect(findStalledChats(value, NOW)).toEqual([]);
  });

  test("an ask about mt#12 does not hold mt#1", () => {
    const ask = { taskId: null, text: "May mt#12 begin?", filedBy: null };
    expect(named(reading([chat()], [task()], [ask]))).toEqual([[TASK]]);
  });

  test("names untouched tasks before begun ones, the ready one first", () => {
    const ids = ["mt#1", "mt#2", "mt#3", "mt#4"];
    const statuses = ["IN-PROGRESS", "TODO", "READY", "PLANNING"];
    const tasks = ids.map((id, i) => task({ id, status: statuses[i] }));
    expect(named(reading([chat({ ownTaskIds: ids })], tasks))).toEqual([["mt#3", "mt#2"]]);
  });

  test("names unfinished work when there is nothing else, as after an error", () => {
    expect(named(reading([chat()], [task({ status: "IN-PROGRESS" })]))).toEqual([[TASK]]);
  });

  test("leaves out what its spec files for later or holds, and nothing that only says when", () => {
    const later = (spec: string): boolean => isFiledForLater({ tags: "[]", spec });
    expect(later("## Summary\n\nBacklog. Test it some day.")).toBe(true);
    expect(later("Don't start until Eugene has answered.")).toBe(true);
    expect(later("Starts only after the first baseline exists.")).toBe(true);
    expect(later("This is stage 2. Start stage 2 when stage 1 is merged.")).toBe(true);
    expect(later("- [ ] Eugene has chosen where the backup goes.")).toBe(true);
    expect(later("- When: after Eugene's reset of the Claude week.")).toBe(true);
    expect(later("- [x] Eugene has chosen where the backup goes.")).toBe(false);
    expect(later("The service starts when the Mac starts, and waits for a port.")).toBe(false);
    expect(isFiledForLater({ tags: '["backlog"]', spec: "" })).toBe(true);
  });
});

describe("one look", () => {
  const stalled = { chats: { ok: true as const, value: reading() } };

  test("a quiet hour gives no report and is counted", () => {
    const result = look({});
    expect(result.report).toBe(false);
    expect(Object.values(result.checks).map((check) => check.state)).toEqual([
      "clear",
      "clear",
      "clear",
    ]);
    expect(result.state).toMatchObject({ looks: 1, lastLookMs: NOW });
  });

  test("sends one message per stop, and a new one after the chat stopped again", () => {
    const first = look(stalled);
    expect(first.messages.map((message) => message.conversationId)).toEqual([CHAT]);
    expect(first.messages[0]?.text).toContain(`Start ${TASK} now`);
    expect(look(stalled, first.state, NOW + HOUR).messages).toEqual([]);
    const again = { chats: { ok: true as const, value: reading([chat({ stopId: "stop-2" })]) } };
    expect(look(again, first.state, NOW + HOUR).messages.map(({ n }) => n)).toEqual([2]);
  });

  test("names at most three tasks and counts the rest", () => {
    const ids = ["mt#1", "mt#2", "mt#3", "mt#4", "mt#5"];
    const value = reading(
      [chat({ ownTaskIds: ids })],
      ids.map((id) => task({ id }))
    );
    const text = look({ chats: { ok: true, value } }).messages[0]?.text ?? "";
    expect(text.match(/^- mt#\d/gm)).toHaveLength(3);
    expect(text).toContain("(2 more)");
  });

  test("holds messages back after twelve and remembers them once", () => {
    const sent = Array.from({ length: 12 }, (_, i) => ({
      n: i + 1,
      atMs: NOW - HOUR,
      key: `stop:${i}`,
      conversationId: "x",
      name: "x",
    }));
    const first = look(stalled, state({ sent }));
    expect(first).toMatchObject({ messages: [], report: false });
    expect(first.state.held).toHaveLength(1);
    expect(look(stalled, first.state, NOW + HOUR).state.held).toHaveLength(1);
  });

  test("a failed check is never clear, wakes the chat once, and again after it had worked", () => {
    const broken = { chats: { ok: false as const, reason: "no database" } };
    const first = look(broken);
    expect(first.checks.chats).toEqual({ state: "could-not-look", reason: "no database" });
    expect(first.report).toBe(true);
    const second = look(broken, first.state, NOW + HOUR);
    expect(second.checks.chats.state).toBe("could-not-look");
    expect(second.report).toBe(false);
    const worked = look({}, second.state, NOW + 2 * HOUR);
    expect(look(broken, worked.state, NOW + 3 * HOUR).report).toBe(true);
  });

  test("reports a gap of more than 90 minutes with the next report", () => {
    const missed = look({}, state({ lastLookMs: NOW - 91 * MINUTE }));
    expect(missed.state.gaps).toEqual([{ fromMs: NOW - 91 * MINUTE, toMs: NOW }]);
    expect(look({}, state({ lastLookMs: NOW - 89 * MINUTE })).state.gaps).toEqual([]);
    const next = look(stalled, missed.state, NOW + HOUR);
    expect(renderReport(next, missed.state, "restart")).toContain("Nobody looked from");
    expect(next.state.gapsReported).toBe(1);
  });
});

describe("a broken main", () => {
  const issue = { number: 7, title: "P0: main CI red", url: "https://example.test/7" };
  const main = { ok: true as const, value: [issue] };
  const owner = (idleSinceMs: number | null): WatchReadings["chats"] => ({
    ok: true,
    value: reading([chat({ name: TESTS_CHAT, ownTaskIds: [], idleSinceMs })], []),
  });

  test("one message per issue, a second after an hour only to an idle chat, no third", () => {
    const first = look({ main, chats: owner(null) });
    expect(first.messages.map(({ name }) => name)).toEqual([TESTS_CHAT]);
    expect(look({ main, chats: owner(null) }, first.state, NOW + HOUR).messages).toEqual([]);
    const second = look({ main, chats: owner(NOW) }, first.state, NOW + HOUR);
    expect(second.messages).toHaveLength(1);
    expect(look({ main, chats: owner(NOW) }, second.state, NOW + 2 * HOUR).messages).toEqual([]);
  });

  test("still gives the message when that chat is not running", () => {
    const [message] = look({ main }).messages;
    expect(message).toMatchObject({ name: TESTS_CHAT, address: null });
  });
});

describe("a reviewer without quota", () => {
  const fell = (
    to: string | null,
    atMs = NOW - MINUTE,
    cause: ReviewerFallback["cause"] = "usage"
  ): ReviewerFallback => ({ atMs, from: "openai", to, cause });

  test("one message a night while another provider takes over, and no ask", () => {
    const reviewer = { ok: true as const, value: [fell("anthropic")] };
    const first = look({ reviewer });
    expect(first.messages).toHaveLength(1);
    expect(first.ask).toBeNull();
    expect(look({ reviewer }, first.state, NOW + HOUR).report).toBe(false);
  });

  test("one ask when no provider is left", () => {
    const value = [fell("anthropic", NOW - 2 * MINUTE), fell(null)];
    const first = look({ reviewer: { ok: true, value } });
    expect(first.ask?.title).toContain("No reviewer");
    expect(renderReport(first, state(), "restart")).toContain('severity "incident"');
    expect(look({ reviewer: { ok: true, value } }, first.state, NOW + HOUR).ask).toBeNull();
  });

  test("never calls a refused sign-in a used-up plan, nor advises to wait for it", () => {
    const reviewer = { ok: true as const, value: [fell(null, NOW - MINUTE, "sign-in")] };
    const { messages, ask } = look({ reviewer });
    for (const text of [messages[0]?.text ?? "", ask?.question ?? ""]) {
      expect(text).toContain("sign-in is refused");
      expect(text).not.toMatch(/no usage left|renews|wait until/);
    }
  });

  test("the ask names each provider's own cause", () => {
    const other = { ...fell(null, NOW - MINUTE, "sign-in"), from: "anthropic" };
    const { ask } = look({ reviewer: { ok: true, value: [fell("anthropic"), other] } });
    expect(ask?.question).toContain("openai: plan has no usage left; anthropic: sign-in");
  });

  test("remembers when the log was last read, not when it was last tried", () => {
    const failed = look({ reviewer: { ok: false, reason: "gone" } }, state({ reviewerReadMs: 5 }));
    expect(failed.state.reviewerReadMs).toBe(5);
    expect(look({}, failed.state).state.reviewerReadMs).toBe(NOW);
  });

  test("no ask when a later review found a provider again", () => {
    const value = [fell(null, NOW - 2 * MINUTE), fell("anthropic")];
    expect(look({ reviewer: { ok: true, value } }).ask).toBeNull();
  });
});

describe("a night", () => {
  test("signing off again the same night keeps what was sent, a new night does not", () => {
    const sent = look({ chats: { ok: true, value: reading() } }).state;
    const ended = { ...sent, endedMs: NOW };
    expect(startNight(ended, COORDINATOR, NOW + MINUTE)).toMatchObject({
      sinceMs: NOW + MINUTE,
      endedMs: null,
      sent: sent.sent,
    });
    expect(startNight(ended, COORDINATOR, NOW + 20 * HOUR).sent).toEqual([]);
  });

  test("the first look comes one interval after the start, the next one after the last", () => {
    expect(nextLookMs(state())).toBe(NOW);
    expect(nextLookMs(state({ lastLookMs: NOW }))).toBe(NOW + HOUR);
  });

  test("the coordinating chat's own message is for itself, and the report ends in the restart", () => {
    const own = reading([chat({ conversationId: COORDINATOR })], [task({ lastClaimedBy: null })]);
    const result = look({ chats: { ok: true, value: own } });
    const text = renderReport(result, state(), WATCH);
    expect(text).toContain("For you,");
    expect(text).not.toContain("SendMessage");
    expect(text.endsWith(WATCH)).toBe(true);
  });

  test("the morning report gives the usage and names only what really never arrived", () => {
    const text = renderMorningReport(state(), {
      ok: true,
      value: {
        relay: [{ calls: 2, tokens: 700_000 }],
        woken: [
          { n: 1, state: "arrived", usage: { calls: 1, tokens: 5_000 } },
          { n: 2, state: "own" },
          { n: 3, state: "unknown" },
          { n: 4, state: "missing" },
        ],
      },
    });
    expect(text).toContain("700,000 tokens for 1 turns in this chat, 5,000 for");
    expect(text).toContain("Never arrived: message 4.");
    expect(text).toContain("Not known whether it arrived: message 3.");
    expect(text).not.toContain("message 2");
  });
});

/**
 * The night of 2026-12-21 to 22, in which four chats sat idle for 29 hours. Which tasks could
 * have been begun was judged by hand, from their specs as they were that night.
 */
describe("replay of the night of 2026-12-21", () => {
  const night = nightFixture as unknown as NightTimeline;
  const STARTABLE = new Set(
    [5795, 5798, 5799, 5804, 5811, 5823, 5825, 5828, 5880].map((n) => `mt#${n}`)
  );
  const starts = Array.from({ length: 12 }, (_, i) => i * 5);

  test("names only tasks that the chat could have begun, at any start minute", () => {
    const wrong = starts
      .flatMap((first) => replayNight(night, first))
      .flatMap(({ taskIds }) => taskIds)
      .filter((id) => !STARTABLE.has(id));
    expect(wrong).toEqual([]);
  });

  test("reaches the three chats with work of their own, and none that waited for Eugene", () => {
    for (const first of starts) {
      const names = new Set(replayNight(night, first).map(({ name }) => name));
      expect([...names].sort()).toEqual(["Conductor", "Design", "LocalProd"]);
    }
  });

  test("stays within five to eight messages", () => {
    const counts = starts.map((first) => replayNight(night, first).length);
    expect([Math.min(...counts), Math.max(...counts)]).toEqual([5, 8]);
  });
});
