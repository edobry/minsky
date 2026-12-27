import { describe, expect, test } from "bun:test";
import {
  SubscriptionSignInError,
  SubscriptionUsageLimitError,
} from "../../../../services/reviewer/src/subscription-limit-error";
import type { LiveConversation } from "../conversation-run-state/claude-code-session-roster";
import type { ChatRecord } from "./chat-record";
import { decideLook, newWatchState, type SentMessage } from "./hourly-watch";
import {
  hasPrincipalTypedSince,
  readChats,
  readMainRedIssues,
  readNightUsage,
  readReviewerFallbacks,
  type ChatsSources,
} from "./hourly-watch-readers";

const NOW = Date.parse("2026-12-22T07:00:00Z");
const MINUTE = 60_000;
const iso = (ms: number): string => new Date(ms).toISOString();

const conversation = (overrides: Partial<LiveConversation> = {}): LiveConversation => ({
  conversationId: "chat-a",
  surface: "claude-desktop",
  name: "Design supervisor",
  hostSessionId: "local_1",
  idleSinceMs: NOW - 20 * MINUTE,
  processStartedMs: NOW - 600 * MINUTE,
  ...overrides,
});

const chatRecord = (overrides: Partial<ChatRecord> = {}): ChatRecord => ({
  ownTaskIds: ["mt#1"],
  commands: [],
  nextTimerMs: () => null,
  stopId: "stop-1",
  stoppedMs: NOW - 20 * MINUTE,
  endedWithQuestion: false,
  pausedMs: null,
  explained: new Map(),
  ...overrides,
});

function sources(overrides: Partial<ChatsSources> = {}): ChatsSources {
  return {
    conversations: async () => ({ ok: true, conversations: [conversation()] }),
    record: async () => chatRecord(),
    tasksAndAsks: async () => ({ tasks: [], asks: [] }),
    ...overrides,
  };
}

const query = { nowMs: NOW, include: () => true };

async function* each<T>(items: T[]): AsyncGenerator<T> {
  yield* items;
}

describe("reading the chats", () => {
  test("asks for the tasks of all chats at once", async () => {
    const asked: string[][] = [];
    const reading = await readChats(
      query,
      sources({
        conversations: async () => ({
          ok: true,
          conversations: [conversation(), conversation({ conversationId: "chat-b" })],
        }),
        tasksAndAsks: async (taskIds, conversationIds) => {
          asked.push(taskIds, conversationIds);
          return { tasks: [], asks: [] };
        },
      })
    );
    expect(reading.ok).toBe(true);
    expect(asked).toEqual([["mt#1"], ["chat-a", "chat-b"]]);
  });

  test("does not read the transcript of a busy chat, but lists the chat", async () => {
    const reading = await readChats(
      query,
      sources({
        conversations: async () => ({
          ok: true,
          conversations: [conversation({ idleSinceMs: null })],
        }),
        record: async () => {
          throw new Error("not to be read");
        },
      })
    );
    expect(reading).toMatchObject({ ok: true, value: { chats: [{ idleSinceMs: null }] } });
  });

  test("counts idle time from the chat's last line, not from a later compaction", async () => {
    const stoppedMs = NOW - 90 * MINUTE;
    const reading = await readChats(
      query,
      sources({ record: async () => chatRecord({ stoppedMs }) })
    );
    expect(reading).toMatchObject({ ok: true, value: { chats: [{ idleSinceMs: stoppedMs }] } });
  });

  test("forgets commands of a process that is gone", async () => {
    const started = (id: string, startedMs: number) => ({
      id,
      command: "bun x",
      startedMs,
      monitor: false,
    });
    const processStartedMs = NOW - 60 * MINUTE;
    const reading = await readChats(
      query,
      sources({
        conversations: async () => ({
          ok: true,
          conversations: [conversation({ processStartedMs })],
        }),
        record: async () =>
          chatRecord({
            commands: [started("old", processStartedMs - 1), started("new", processStartedMs)],
          }),
      })
    );
    const commands = reading.ok ? reading.value.chats.flatMap((chat) => chat.commands) : [];
    expect(commands.map(({ id }) => id)).toEqual(["new"]);
  });

  const failures: Array<[string, Partial<ChatsSources>]> = [
    ["the roster cannot be read", { conversations: async () => ({ ok: false, reason: "torn" }) }],
    ["a transcript is missing", { record: () => Promise.reject(new Error("torn")) }],
    ["the task lookup fails", { tasksAndAsks: () => Promise.reject(new Error("torn")) }],
  ];
  test.each(failures)("could not look when %s, and never clear", async (_, broken) => {
    const chats = await readChats(query, sources(broken));
    expect(chats).toMatchObject({ ok: false, reason: expect.stringContaining("torn") });
    const nothing = { ok: true as const, value: [] };
    const look = decideLook(
      { chats, main: nothing, reviewer: nothing },
      newWatchState("coordinator", NOW),
      NOW
    );
    expect(look.checks.chats.state).toBe("could-not-look");
    expect(look.report).toBe(true);
  });
});

describe("reading the issues about a broken main", () => {
  test("returns them, and an empty list when there are none", async () => {
    const issue = { number: 7, title: "P0", url: "https://example.test/7" };
    const out = `${JSON.stringify(issue)}\n`;
    expect(await readMainRedIssues(async () => ({ code: 0, out, err: "" }))).toEqual({
      ok: true,
      value: [issue],
    });
    expect(await readMainRedIssues(async () => ({ code: 0, out: "", err: "" }))).toEqual({
      ok: true,
      value: [],
    });
  });

  test("could not look when GitHub does not answer", async () => {
    const reading = await readMainRedIssues(async () => ({ code: 1, out: "", err: "HTTP 503" }));
    expect(reading).toMatchObject({ ok: false, reason: expect.stringContaining("HTTP 503") });
  });
});

describe("reading the reviewer's log", () => {
  const event = "reviewer_route_fallback";
  const line = (atMs: number, nextProvider: string | null, error = ""): string =>
    JSON.stringify({
      event,
      exhaustedProvider: "openai",
      nextProvider,
      error,
      timestamp: iso(atMs),
    });
  const log = (changedMs: number, ...lines: string[]) => ({
    changedMs: async () => changedMs,
    lines: () => each(lines),
  });

  test("returns the fallbacks since the last look", async () => {
    // The torn-line case now requires an incomplete reading and has its own assertion below.
    const lines = [line(NOW - 90 * MINUTE, "anthropic"), line(NOW - 5 * MINUTE, null)];
    expect(await readReviewerFallbacks(log(NOW, ...lines), NOW - 60 * MINUTE, NOW)).toEqual({
      ok: true,
      coverage: expect.stringContaining("native"),
      value: [{ atMs: NOW - 5 * MINUTE, from: "openai", to: null, cause: "unknown" }],
    });
  });

  test("tells a used-up plan from a refused sign-in by the reviewer's own errors", async () => {
    const errors = [
      new SubscriptionUsageLimitError("openai", "limit_exceeded", "Try again later").message,
      new SubscriptionSignInError("openai", "HTTP 401").message,
      new SubscriptionSignInError("openai", "HTTP 403", "access").message,
    ];
    const reading = await readReviewerFallbacks(
      log(NOW, line(NOW - 1, null), ...errors.map((error) => line(NOW, null, error))),
      NOW - 1,
      NOW
    );
    const causes = reading.ok ? reading.value.map(({ cause }) => cause) : [];
    expect(causes).toEqual(["usage", "sign-in", "sign-in"]);
  });

  const since = NOW - MINUTE;
  const cluster = "local-minsky" as const;
  const record = (offset: number, text: string, source = "active") => ({ source, offset, text });
  const cri = (ms: number, text: string) => `${iso(ms)} stdout F ${text}`;
  const retained = (records: ReturnType<typeof record>[], complete = true) => ({
    cluster,
    complete,
    records: () => each(records),
  });

  test("combines retained CRI segments by identity and offset, preserving identical events", async () => {
    const first = record(0, cri(since, line(since, null)), "rotated");
    const last = record(0, cri(NOW, line(NOW, "anthropic")));
    const reading = await readReviewerFallbacks(
      retained([
        last,
        first,
        first,
        { ...first, offset: 1 },
        record(2, cri(since - 1, line(since - 1, null)), "earlier"),
        record(3, cri(NOW + 1, line(NOW + 1, null))),
      ]),
      since - 1,
      NOW
    );
    expect(reading.ok && reading.value.map(({ atMs, to }) => [atMs, to])).toEqual([
      [since, null],
      [since, null],
      [NOW, "anthropic"],
    ]);
    expect(reading.coverage).toContain(cluster);
    expect(reading.coverage).toContain(iso(since - 1));
    expect(reading.coverage).toContain(iso(NOW + 1));
  });

  test("only a complete quiet interval establishes zero", async () => {
    const quiet = record(0, cri(since, '{"event":"healthy"}'));
    expect(await readReviewerFallbacks(retained([quiet]), since, NOW)).toMatchObject({
      ok: true,
      value: [],
    });
    expect(await readReviewerFallbacks(retained([]), since, NOW)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("missing"),
    });
    const stale = record(0, cri(since - 1, "{}"));
    expect(await readReviewerFallbacks(retained([stale]), since, NOW)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("stale"),
    });
  });

  test("an empty active sample reports missing records even without rotation history", async () => {
    expect(await readReviewerFallbacks(retained([], false), since, NOW)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("missing"),
    });
  });

  test("overlapping segments preserve log order for fallbacks in the same millisecond", async () => {
    const exhausted = record(1, cri(since, line(since, null)));
    const recovered = record(2, cri(since, line(since, "anthropic")));
    const reading = await readReviewerFallbacks(
      retained([recovered, exhausted, recovered, record(0, line(since - 1, null))]),
      since - 1,
      NOW
    );

    expect(reading.ok && reading.value.map(({ to }) => to)).toEqual([null, "anthropic"]);
  });

  test("equally timed fallbacks from separate segments keep an ambiguous last provider unknown", async () => {
    const exhausted = record(1, cri(since, line(since, null)), "rotated");
    const recovered = record(0, cri(since, line(since, "anthropic")));
    const reading = await readReviewerFallbacks(
      retained([recovered, exhausted, record(2, line(since - 1, null), "older")]),
      since - 1,
      NOW
    );

    expect(reading).toMatchObject({ ok: false, reason: expect.stringContaining("order") });
    expect(reading.coverage).toContain("2 observed");
  });

  test("a torn prefix stops invalidating a later fully covered native window", async () => {
    const sample = log(NOW, "torn {", line(since - 1, null), line(NOW, null));
    expect((await readReviewerFallbacks(sample, since - MINUTE, NOW)).ok).toBe(false);
    const later = await readReviewerFallbacks(sample, since, NOW);
    expect(later.ok && later.value.map((item) => item.atMs)).toEqual([NOW]);
  });

  test("an out-of-order native stream cannot establish the age of an undated tear", async () => {
    const sample = log(
      NOW,
      "torn {",
      line(since - 1, null),
      line(since - 2, null),
      line(NOW, null)
    );
    const reading = await readReviewerFallbacks(sample, since, NOW);
    expect(reading).toMatchObject({ ok: false, reason: expect.stringContaining("partial") });
  });

  test("a fallback exactly at the saved cursor belongs only to the first look", async () => {
    const sample = log(NOW, line(since - 1, null), line(since, null), line(NOW, null));
    const first = await readReviewerFallbacks(sample, since - 1, since);
    const second = await readReviewerFallbacks(sample, since, NOW);
    expect(first.ok && first.value.map((item) => item.atMs)).toEqual([since]);
    expect(second.ok && second.value.map((item) => item.atMs)).toEqual([NOW]);
  });

  test("a torn native line makes the sample incomplete even beside a real fallback", async () => {
    const reading = await readReviewerFallbacks(log(NOW, "torn {", line(NOW, null)), NOW, NOW);
    expect(reading).toMatchObject({ ok: false, reason: expect.stringContaining("partial") });
  });

  test("partial samples neither exhaust providers nor move the last successful cursor", async () => {
    const exhausted = record(0, cri(since, line(since, null)));
    for (const sample of [
      retained([exhausted], false),
      retained([exhausted, record(1, cri(NOW, '{"private":'))]),
      retained([
        exhausted,
        record(1, cri(NOW, JSON.stringify({ event, exhaustedProvider: "openai" }))),
      ]),
      retained([exhausted, record(0, cri(NOW, "{}"))]),
      retained([record(0, cri(NOW, line(NOW, null)))]),
      retained([]),
    ]) {
      const reviewer = await readReviewerFallbacks(sample, since, NOW);
      const state = { ...newWatchState("coordinator", since), reviewerReadMs: since };
      const result = decideLook(
        {
          chats: { ok: true, value: { chats: [], tasks: [], asks: [] } },
          main: { ok: true, value: [] },
          reviewer,
        },
        state,
        NOW
      );
      expect(result.checks.reviewer.state).toBe("could-not-look");
      expect(result.state.reviewerReadMs).toBe(since);
      expect(result.ask).toBeNull();
      expect(result.messages).toEqual([]);
      expect(JSON.stringify(result)).not.toContain("private");
    }
  });

  test("a stale retry cannot exhaust providers or advance the native cursor", async () => {
    const cursor = Date.parse("2026-12-22T10:00:00Z");
    const interval = 60 * MINUTE;
    const missed = cursor + interval;
    const retry = missed + interval;
    const changed = cursor + 5 * MINUTE;
    const rows = [line(cursor - 5 * MINUTE, "google"), line(changed, null)];
    const state = {
      ...newWatchState("coordinator", cursor),
      reviewerReadMs: cursor,
      lastLookMs: missed,
    };

    // A recent file modification alone cannot make its old records current, or vice versa.
    for (const sample of [
      log(changed, ...rows),
      log(retry, ...rows),
      log(changed, ...rows, JSON.stringify({ timestamp: iso(retry), event: "healthy" })),
    ]) {
      const reviewer = await readReviewerFallbacks(sample, cursor, retry);
      const result = decideLook(
        {
          chats: { ok: true, value: { chats: [], tasks: [], asks: [] } },
          main: { ok: true, value: [] },
          reviewer,
        },
        state,
        retry
      );

      expect(result.checks.reviewer).toMatchObject({
        state: "could-not-look",
        reason: expect.stringContaining("stale"),
      });
      expect(result.state.reviewerReadMs).toBe(cursor);
      expect(result.ask).toBeNull();
      expect(result.messages).toEqual([]);
    }
  });

  test("could not look when the log stood still or is gone", async () => {
    const still = await readReviewerFallbacks(log(NOW - 61 * MINUTE), NOW - 60 * MINUTE, NOW);
    expect(still.ok).toBe(false);
    const gone = { ...log(NOW), changedMs: () => Promise.reject(new Error("ENOENT")) };
    expect((await readReviewerFallbacks(gone, NOW, NOW)).ok).toBe(false);
  });
});

describe("the coordinating chat", () => {
  const human = { origin: { kind: "human" } };
  const line = (atMs: number, extra: Record<string, unknown>) => ({
    timestamp: iso(atMs),
    ...extra,
  });

  test("the principal is back once something typed came after the start, also while busy", async () => {
    const typed = (atMs: number) =>
      line(atMs, { type: "user", ...human, message: { content: "hi" } });
    const queued = line(NOW + 1, {
      type: "attachment",
      attachment: { type: "queued_command", ...human, prompt: "hi" },
    });
    expect(await hasPrincipalTypedSince(each([typed(NOW - 1), typed(NOW)]), NOW)).toBe(false);
    expect(await hasPrincipalTypedSince(each([typed(NOW + 1)]), NOW)).toBe(true);
    expect(await hasPrincipalTypedSince(each([queued]), NOW)).toBe(true);
  });

  test("adds up the turns its reports started and the first turn of each woken chat", async () => {
    const usage = (id: string, tokens: number) =>
      line(NOW + 5, {
        type: "assistant",
        message: { id, usage: { output_tokens: tokens }, content: [] },
      });
    const command = "cd /x && bun scripts/hourly-watch.ts --execute --start";
    const content = [{ type: "tool_use", id: "t1", name: "Bash", input: { command } }];
    const notice = "<task-notification><task-id>b1</task-id><status>completed</status>";
    const coordinator = [
      line(NOW + 1, { type: "assistant", message: { content } }),
      line(NOW + 2, {
        type: "user",
        toolUseResult: { backgroundTaskId: "b1" },
        message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "" }] },
      }),
      usage("m0", 1),
      line(NOW + 3, { type: "user", message: { content: notice } }),
      usage("m1", 20),
    ];
    const woken = [
      line(NOW + 4, { type: "user", message: { content: "x [hourly-watch 1] Start" } }),
      usage("m2", 300),
    ];
    const targets = ["chat-a", "chat-a", "coordinator", null];
    const sent = targets.map(
      (conversationId, i): SentMessage => ({
        n: i + 1,
        atMs: NOW,
        key: `${i}`,
        conversationId,
        name: "A",
      })
    );
    const reading = await readNightUsage("coordinator", NOW, sent, (id) =>
      each<Record<string, unknown>>(id === "coordinator" ? coordinator : woken)
    );
    expect(reading).toEqual({
      ok: true,
      value: {
        relay: [{ calls: 1, tokens: 20 }],
        woken: [
          { n: 1, state: "arrived", usage: { calls: 1, tokens: 300 } },
          { n: 2, state: "missing" },
          { n: 3, state: "own" },
          { n: 4, state: "unknown" },
        ],
      },
    });
  });
});
