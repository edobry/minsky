import { describe, expect, test } from "bun:test";
import {
  buildUsageReport,
  bucketUsage,
  createFileAccumulator,
  dedupeMessages,
  renderUsageReport,
  weighMessage,
  type SourceUsage,
} from "./transcript-usage";

const T0 = Date.parse("2026-01-10T12:00:00.000Z");
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();
const SONNET = "claude-sonnet-5-6";
const OPUS = "claude-opus-5-6";
const RANGE = { sinceMs: T0 - 3_600_000, untilMs: T0 + 3_600_000 };

interface LineOpts {
  id?: string;
  model?: string;
  seconds?: number;
  input?: number;
  output?: number;
  write?: number;
  read?: number;
  stop?: string | null;
  text?: string;
  extra?: Record<string, unknown>;
}

function line(opts: LineOpts = {}): string {
  return JSON.stringify({
    type: "assistant",
    timestamp: at(opts.seconds ?? 0),
    cwd: "/home/someone/secret-project",
    message: {
      id: opts.id ?? "msg_1",
      model: opts.model ?? SONNET,
      stop_reason: opts.stop === undefined ? "end_turn" : opts.stop,
      content: [{ type: "text", text: opts.text ?? "synthetic" }],
      usage: {
        input_tokens: opts.input ?? 1,
        output_tokens: opts.output ?? 10,
        cache_creation_input_tokens: opts.write ?? 100,
        cache_read_input_tokens: opts.read ?? 1000,
        ...opts.extra,
      },
    },
  });
}

function source(lines: string[], over: Partial<SourceUsage> = {}, tail = ""): SourceUsage {
  const acc = createFileAccumulator();
  for (const l of lines) acc.push(l);
  if (tail) acc.push(tail);
  return {
    id: "chat-a",
    kind: "main",
    order: 0,
    agentType: null,
    metaModel: null,
    metaFinished: false,
    ...acc.finish(),
    ...over,
  };
}

const report = (sources: SourceUsage[], bucketMs?: number) =>
  buildUsageReport(sources, {
    range: RANGE,
    agentTypes: new Set(["implementer"]),
    unreadableFiles: 0,
    skippedOldFiles: 0,
    ...(bucketMs === undefined ? {} : { bucketMs }),
  });

const userLine = (seconds: number) =>
  JSON.stringify({ type: "user", timestamp: at(seconds), message: { content: "x" } });

/** Ends in a nested closing brace but lacks the outer one, so it is not JSON. */
const MALFORMED = `{"type":"user","timestamp":"${at(9)}","message":{"content":"partial"}`;

describe("counting each message once", () => {
  test("one message on three lines counts once", () => {
    const r = report([source([line(), line(), line()])]);
    expect(r.totals.messages).toBe(1);
    expect(r.totals.tokens).toEqual({ input: 1, output: 10, cacheWrite: 100, cacheRead: 1000 });
  });

  test("the same message in a chat and its resumed copy counts once, for the original", () => {
    const r = report([
      source([line(), line({ id: "msg_2", seconds: 5 })], { id: "a00000000c", order: 2 }),
      source([line()], { id: "a00000000f", order: 1 }),
    ]);
    expect(r.totals.messages).toBe(2);
    expect(r.totals.tokens.output).toBe(20);
    expect(r.records.find((x) => x.id === "a00000000f")?.messages).toBe(1);
    expect(r.records.find((x) => x.id === "a00000000c")?.messages).toBe(1);
  });

  test("a partial line followed by the final one keeps the larger values", () => {
    const r = report([source([line({ output: 2, stop: null }), line({ output: 50 })])]);
    expect(r.totals.tokens.output).toBe(50);
  });

  test("usage reported only under iterations is counted", () => {
    const iteration = {
      type: "message",
      input_tokens: 2,
      output_tokens: 30,
      cache_creation_input_tokens: 5,
      cache_read_input_tokens: 70,
    };
    const zeroTop = line({
      input: 0,
      output: 0,
      write: 0,
      read: 0,
      extra: { iterations: [iteration] },
    });
    expect(report([source([zeroTop])]).totals.tokens).toEqual({
      input: 2,
      output: 30,
      cacheWrite: 5,
      cacheRead: 70,
    });
  });

  test("a message whose first, usage-free snapshot precedes the range is left out", () => {
    const beforeStart = -3_601;
    const early = line({ input: 0, output: 0, write: 0, read: 0, seconds: beforeStart });
    const final = line({ seconds: -3_599 });
    expect(report([source([early, final])]).totals.messages).toBe(0);
    // Also when the early snapshot lives only in another file.
    const split = report([source([final]), source([early], { id: "a00000000c", order: 1 })]);
    expect(split.totals.messages).toBe(0);
    expect(report([source([final])]).totals.messages).toBe(1);
  });

  test("the start of the range is included and the end is not", () => {
    const r = report([source([line({ seconds: -3_600 }), line({ id: "msg_2", seconds: 3_600 })])]);
    expect(r.totals.messages).toBe(1);
  });

  test("messages outside the range are left out", () => {
    const r = report([source([line(), line({ id: "old", seconds: -7200 })])]);
    expect(r.totals.messages).toBe(1);
  });
});

describe("records", () => {
  test("two models in one chat have separate totals", () => {
    const r = report([source([line(), line({ id: "msg_2", model: OPUS, output: 7 })])]);
    expect(r.byModel.map((m) => m.model).sort()).toEqual([OPUS, SONNET]);
    expect(r.records[0]?.byModel[OPUS]?.output).toBe(7);
    expect(r.records[0]?.byModel[SONNET]?.output).toBe(10);
  });

  test("a cut-off worker file counts its complete messages and is possibly unfinished", () => {
    const cut = line({ id: "msg_2" }).slice(0, 80);
    const r = report([source([line()], { kind: "worker", agentType: "implementer" }, cut)]);
    expect(r.totals.messages).toBe(1);
    expect(r.scan.unreadableLines).toBe(1);
    expect(r.records[0]?.looksFinished).toBe(false);
    expect(r.records[0]?.cutOff).toBe(true);
  });

  test("an ended turn looks finished, and a later user line reopens it", () => {
    expect(report([source([line()])]).records[0]?.looksFinished).toBe(true);
    const reopened = report([source([line(), userLine(9)])]).records[0];
    expect(reopened?.looksFinished).toBe(false);
    expect(reopened?.lastActivity).toBe(at(9));
    expect(reopened?.start).toBe(at(0));
  });

  test("a malformed line without usage is counted, at the end or in the middle", () => {
    const tail = report([source([line()], {}, MALFORMED)]);
    expect(tail.scan.unreadableLines).toBe(1);
    expect(tail.records[0]?.cutOff).toBe(true);
    expect(tail.records[0]?.looksFinished).toBe(false);

    const ended = report([source([line(), MALFORMED])]);
    expect(ended.scan.unreadableLines).toBe(1);
    expect(ended.records[0]?.cutOff).toBe(true);

    const middle = report([source([line(), MALFORMED, line({ id: "msg_2" })])]);
    expect(middle.scan.unreadableLines).toBe(1);
    expect(middle.records[0]?.cutOff).toBe(false);
    expect(middle.totals.messages).toBe(2);
  });

  test("a last line without a timestamp keeps the latest activity", () => {
    const bookkeeping = JSON.stringify({ type: "last-prompt" });
    const [record] = report([source([line(), userLine(9), bookkeeping])]).records;
    expect(record?.lastActivity).toBe(at(9));
    expect(record?.start).toBe(at(0));
  });

  test("a worker active in the range with no usage yet appears with zero tokens", () => {
    const cut = line().slice(0, 80);
    const worker = source(
      [userLine(1)],
      { kind: "worker", agentType: "implementer", metaModel: OPUS },
      cut
    );
    const r = report([worker]);
    expect(r.totals.workers).toBe(1);
    expect(r.records[0]).toMatchObject({
      model: OPUS,
      messages: 0,
      tokens: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 },
      looksFinished: false,
      lastActivity: at(1),
    });
  });

  test("a chat with no activity in the range is left out", () => {
    expect(report([source([userLine(-7200), userLine(7200)])]).records).toEqual([]);
  });

  test("a turn waiting on a tool is not finished, unless the harness says so", () => {
    const pending = [line({ stop: "tool_use" })];
    expect(report([source(pending)]).records[0]?.looksFinished).toBe(false);
    expect(report([source(pending, { metaFinished: true })]).records[0]?.looksFinished).toBe(true);
  });
});

describe("copied attachment lines", () => {
  /** A queued message copied into a worker file from its parent, with its old time. */
  const attachment = (seconds: number) =>
    JSON.stringify({
      type: "attachment",
      timestamp: at(seconds),
      isSidechain: true,
      attachment: { type: "queued_command" },
    });
  const prompt = userLine(0);
  const worker = () =>
    source([attachment(-3_000), prompt, line({ seconds: 5 })], { kind: "worker" });

  test("a worker starts at its own first prompt", () => {
    const [record] = report([worker()]).records;
    expect(record?.start).toBe(at(0));
    expect(record?.lastActivity).toBe(at(5));
  });

  test("a range holding only the copied line lists no worker", () => {
    const r = buildUsageReport([worker()], {
      range: { sinceMs: T0 - 3_100_000, untilMs: T0 - 2_900_000 },
      agentTypes: new Set(),
      unreadableFiles: 0,
      skippedOldFiles: 0,
    });
    expect(r.records).toEqual([]);
    expect(r.totals.workers).toBe(0);
  });

  test("a chat's start and last activity come from its messages", () => {
    const [record] = report([
      source([
        attachment(-3_000),
        prompt,
        line({ seconds: 5 }),
        attachment(7),
        line({ id: "msg_2", seconds: 10 }),
        attachment(3_000),
      ]),
    ]).records;
    expect(record?.start).toBe(at(0));
    expect(record?.lastActivity).toBe(at(10));
    expect(record?.messages).toBe(2);
  });
});

describe("records and totals agree", () => {
  const sum = (records: ReturnType<typeof report>["records"]) =>
    records.reduce(
      (all, r) => ({
        messages: all.messages + r.messages,
        input: all.input + r.tokens.input,
        output: all.output + r.tokens.output,
        cacheWrite: all.cacheWrite + r.tokens.cacheWrite,
        cacheRead: all.cacheRead + r.tokens.cacheRead,
      }),
      { messages: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0 }
    );

  test("an owner with no line in the range is kept when the message is counted", () => {
    // The worker's usage-free line is just inside the end; the main chat's usage is just after.
    const early = line({ input: 0, output: 0, write: 0, read: 0, seconds: 3_599 });
    const r = report([
      source([line({ seconds: 3_601 })], { id: "a00000000f" }),
      source([early], { id: "a00000000c", kind: "worker" }),
    ]);
    expect(r.totals.messages).toBe(1);
    expect(r.records.find((x) => x.id === "a00000000f")?.messages).toBe(1);
    expect(sum(r.records)).toEqual({ messages: 1, ...r.totals.tokens });
    expect(r.totals.mainChats).toBe(1);
  });

  test("per-record tokens and messages add up to the totals for several ranges", () => {
    const empty = { input: 0, output: 0, write: 0, read: 0 };
    const sources = [
      source([line({ seconds: 0 }), line({ id: "m2", seconds: 100, output: 3 })], {
        id: "a000000001",
      }),
      // A resumed copy with one more message of its own.
      source([line({ seconds: 0 }), line({ id: "m3", seconds: 200 })], {
        id: "a000000002",
        order: 1,
      }),
      source([line({ id: "m4", seconds: 300, ...empty }), line({ id: "m5", seconds: 500 })], {
        id: "a000000003",
        kind: "worker",
      }),
      // The main chat's usage for m4 is later than the worker's first line for it.
      source([line({ id: "m4", seconds: 400, model: OPUS })], { id: "a000000004" }),
      source([userLine(250)], { id: "a000000005", kind: "worker" }),
    ];
    const bounds = [-10, 0, 1, 100, 150, 250, 300, 301, 400, 401, 500, 501];
    for (const from of bounds) {
      for (const to of bounds.filter((b) => b > from)) {
        const r = buildUsageReport(sources, {
          range: { sinceMs: T0 + from * 1000, untilMs: T0 + to * 1000 },
          agentTypes: new Set(),
          unreadableFiles: 0,
          skippedOldFiles: 0,
        });
        expect({ from, to, ...sum(r.records) }).toEqual({
          from,
          to,
          messages: r.totals.messages,
          ...r.totals.tokens,
        });
        expect(r.records.length).toBe(r.totals.mainChats + r.totals.workers);
      }
    }
  });
});

describe("weights", () => {
  test("list-price ratios, relative to one reference input token", () => {
    const [m] = dedupeMessages([source([line({ input: 1, output: 1, write: 1, read: 1 })])]);
    // Sonnet 5.6: input 2, 5m write 2.5, read 0.1, output 10, divided by 2.
    expect(m && weighMessage(m)).toBeCloseTo(7.3, 10);
  });

  test("a one-hour cache write is priced as one", () => {
    const extra = {
      cache_creation: { ephemeral_1h_input_tokens: 100, ephemeral_5m_input_tokens: 0 },
    };
    const [m] = dedupeMessages([source([line({ input: 0, output: 0, read: 0, extra })])]);
    expect(m && weighMessage(m)).toBeCloseTo(200, 10);
  });

  const unsplit = (lines: string[]) =>
    report([source(lines)]).weighting.cacheWriteWithoutLifetimeAssumedFiveMinute;
  const lifetimes = (oneHour: number, fiveMinute: number) => ({
    cache_creation: {
      ephemeral_1h_input_tokens: oneHour,
      ephemeral_5m_input_tokens: fiveMinute,
    },
  });

  test("cache writes stated on no line are all counted, in either order", () => {
    const partial = line({ write: 0 });
    const final = line({ write: 100 });
    expect(unsplit([partial, final])).toBe(100);
    expect(unsplit([final, partial])).toBe(100);
  });

  test("a lifetime stated on one line of a message covers its other lines", () => {
    const bare = line({ write: 100 });
    const stated = line({ write: 100, extra: lifetimes(40, 60) });
    expect(unsplit([bare, stated])).toBe(0);
    expect(unsplit([stated, bare])).toBe(0);
    // Only what the stated lifetimes do not cover stays assumed.
    expect(unsplit([line({ write: 150 }), stated])).toBe(50);
  });

  test("an unlisted model is left unweighted and reported", () => {
    const r = report([source([line({ model: "claude-unreleased-9" })])]);
    expect(r.totals.weighted).toBe(0);
    expect(r.totals.unweightedMessages).toBe(1);
    expect(r.byModel[0]?.weighted).toBeNull();
    expect(r.weighting.unlistedModels).toEqual(["other-1"]);
    expect(r.weighting.note).toContain("assumption");
    expect(r.weighting.note).toContain("not a cost in allowance points");
  });
});

describe("time buckets", () => {
  test("usage splits by bucket and model", () => {
    const messages = dedupeMessages([source([line(), line({ id: "msg_2", seconds: 3_000 })])]);
    const buckets = bucketUsage(messages, RANGE, 60_000);
    expect(buckets.map((b) => b.start)).toEqual([at(0), at(3_000)]);
    expect(buckets[0]?.tokens.output).toBe(10);
  });
});

describe("privacy", () => {
  test("no text, path or email from a transcript reaches the output", () => {
    const secret = "person@example.com /home/someone/secret-project TOP SECRET";
    const r = report([
      source(
        [
          line({ text: secret, model: secret }),
          line({ id: secret, text: secret }),
          `{"type":"assistant","usage": ${secret}`,
        ],
        { kind: "worker", agentType: secret, id: secret }
      ),
    ]);
    const out = JSON.stringify(r);
    for (const needle of ["example.com", "secret-project", "TOP SECRET", "/home/"]) {
      expect(out).not.toContain(needle);
    }
    expect(r.records[0]?.agentType).toBe("other-1");
  });

  test("identifier-shaped private names become stable labels", () => {
    const agent = "alice.private-project";
    const model = "claude-alice-private-project";
    const r = report(
      [
        source([line({ model })], { kind: "worker", agentType: agent, id: "a00000000a" }),
        source([line({ id: "msg_2", model }), line({ id: "msg_3", model: "claude-bob-9" })], {
          kind: "worker",
          agentType: agent,
          id: "a00000000b",
          metaModel: "bob-private-project",
        }),
        source([userLine(1)], {
          kind: "worker",
          agentType: "Explore",
          id: "a00000000c",
          metaModel: "carol-private-project",
        }),
        source([line({ id: "msg_4" })], { kind: "worker", agentType: "implementer" }),
      ],
      60_000
    );
    const out = JSON.stringify(r);
    for (const needle of ["alice", "bob", "carol", "private"]) expect(out).not.toContain(needle);
    expect(r.records.map((x) => x.agentType).sort()).toEqual([
      "Explore",
      "implementer",
      "other-1",
      "other-1",
    ]);
    const labels = r.byModel.map((m) => m.model).filter((m) => m.startsWith("other-"));
    // One label per name, numbered apart from the agent types.
    expect(new Set(labels).size).toBe(2);
    expect(r.weighting.unlistedModels.sort()).toEqual(labels.sort());
  });
});

describe("output order", () => {
  test("totals come first, with and without the records", () => {
    const r = report([source([line()])], 60_000);
    for (const summary of [false, true]) {
      const parsed = JSON.parse(renderUsageReport(r, { summary })) as Record<string, unknown>;
      expect(Object.keys(parsed)[0]).toBe("totals");
      expect("records" in parsed).toBe(!summary);
    }
  });
});
