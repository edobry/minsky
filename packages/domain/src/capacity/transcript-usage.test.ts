import { describe, expect, test } from "bun:test";
import {
  buildUsageReport,
  bucketUsage,
  createFileAccumulator,
  dedupeMessages,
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
  for (const l of lines) acc.push(l, true);
  if (tail) acc.push(tail, false);
  return {
    id: "chat-a",
    kind: "main",
    order: 0,
    agentType: null,
    metaFinished: false,
    ...acc.finish(),
    ...over,
  };
}

const report = (sources: SourceUsage[]) =>
  buildUsageReport(sources, { range: RANGE, unreadableFiles: 0, skippedOldFiles: 0 });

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
    const user = JSON.stringify({ type: "user", timestamp: at(9), message: { content: "x" } });
    const reopened = report([source([line(), user])]).records[0];
    expect(reopened?.looksFinished).toBe(false);
    expect(reopened?.lastActivity).toBe(at(9));
    expect(reopened?.start).toBe(at(0));
  });

  test("a turn waiting on a tool is not finished, unless the harness says so", () => {
    const pending = [line({ stop: "tool_use" })];
    expect(report([source(pending)]).records[0]?.looksFinished).toBe(false);
    expect(report([source(pending, { metaFinished: true })]).records[0]?.looksFinished).toBe(true);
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

  test("an unlisted model is left unweighted and reported", () => {
    const r = report([source([line({ model: "claude-unreleased-9" })])]);
    expect(r.totals.weighted).toBe(0);
    expect(r.totals.unweightedMessages).toBe(1);
    expect(r.byModel[0]?.weighted).toBeNull();
    expect(r.weighting.unlistedModels).toEqual(["claude-unreleased-9"]);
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
    expect(r.records[0]?.agentType).toBe("other");
  });
});
