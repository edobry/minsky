/** Every reading, account and token count here is invented. */
import { describe, expect, test } from "bun:test";
import type { MeterReading } from "../packages/domain/src/capacity/claude-cost";
import type { RecentReading } from "../packages/domain/src/capacity/recent-history";
import type { SourceUsage } from "../packages/domain/src/capacity/transcript-usage";
import { runCostReport, type CostReportDeps } from "./report-claude-cost";

const ACCOUNT = "aabbccdd-0000-4444-8333-000000000001";
const CHAT = "chat-with-a-private-name";
const NOW = Date.UTC(2026, 0, 12);
const START = Date.UTC(2026, 0, 10);
const POLL = 6 * 60_000;
const RANGE = ["--since", new Date(START).toISOString()];
const BOOST = { from: START + 6.5 * POLL, to: NOW };
const BOOST_FLAG = `${new Date(BOOST.from).toISOString()}/${new Date(BOOST.to).toISOString()}`;

const reading = (i: number, over: Partial<MeterReading> = {}): RecentReading => ({
  limitId: "claude",
  scope: "all",
  durationMinutes: 10_080,
  observedAt: START + i * POLL,
  receivedAt: START + i * POLL,
  usedPercent: 10 + i,
  resetAt: NOW + 86_400_000,
  ...over,
});

/** One message inside each of `count` six-minute windows. */
function chat(count: number, model = "claude-sonnet-5-6"): SourceUsage {
  const usages = Array.from({ length: count }, (_, i) => ({
    messageId: `private-message-${i}`,
    model,
    timeMs: START + i * POLL + 60_000,
    input: 100_000,
    output: 0,
    cacheWrite: 0,
    cacheRead: 2_400_000,
    cacheWrite1h: 0,
    cacheWriteUnsplit: 0,
    fast: false,
  }));
  return {
    id: CHAT,
    kind: "main",
    order: 0,
    agentType: null,
    metaModel: null,
    metaFinished: false,
    usages,
    snapshots: [],
    activityMs: [],
    startMs: null,
    lastMs: null,
    unreadableLines: 0,
    cutOff: false,
    turnEnded: true,
  };
}

function deps(over: Partial<CostReportDeps> = {}): CostReportDeps {
  return {
    now: () => NOW,
    account: async () => ACCOUNT,
    readings: async () => Array.from({ length: 7 }, (_, i) => reading(i)),
    boosts: async () => [],
    transcripts: async () => ({ sources: [chat(6)], unreadableFiles: 0, skippedOldFiles: 0 }),
    ...over,
  };
}

async function report(args: string[] = [], over: Partial<CostReportDeps> = {}) {
  const { code, text } = await runCostReport([...RANGE, ...args], deps(over));
  expect(code).toBe(0);
  return { text, json: JSON.parse(text) };
}

describe("runCostReport", () => {
  test("gives a figure per allowance, or says why there is none and what is missing", async () => {
    const { json } = await report();
    const [shared, fable] = json.allowances;
    // 220,000 weighted tokens per point.
    expect(shared.periods[0].cost).toMatchObject({
      pointsPerMillionWeightedTokens: 4.55,
      provisional: true,
    });
    expect(shared.periods[0].evidence).toBe(
      "6 usable windows. 14 more are needed before the figure stops being provisional."
    );
    expect(fable.scope).toBe("model:fable");
    expect(fable.periods[0].cost).toBeNull();
    expect(fable.periods[0].noFigureBecause).toBe("no-readings");
  });

  test("lists every window with its times and the reason it was left out", async () => {
    const { json } = await report([], {
      transcripts: async () => ({ sources: [chat(5)], unreadableFiles: 0, skippedOldFiles: 0 }),
    });
    const { windows, excludedWindows } = json.allowances[0].periods[0];
    expect(windows).toHaveLength(6);
    expect(windows[5]).toMatchObject({
      from: new Date(START + 5 * POLL).toISOString(),
      excluded: "no-local-tokens",
      points: 1,
      weightedTokens: 0,
    });
    expect(excludedWindows).toEqual({ "no-local-tokens": 1 });
  });

  test("--summary leaves the windows out and keeps the counts", async () => {
    const { json } = await report(["--summary"]);
    expect(json.allowances[0].periods[0].windows).toBeUndefined();
    expect(json.allowances[0].periods[0]).toMatchObject({ onePointRises: 6, usableWindows: 6 });
  });

  test("says what the numbers cannot show", async () => {
    const { json } = await report();
    const notes = json.notes.join("\n");
    expect(notes).toContain("can only push the ratio up");
    expect(notes).toContain("near the low end");
    expect(notes).toContain(
      "Cached tokens were 96% to 96% of all tokens in the usable windows of the shared week."
    );
    expect(notes).toContain("tokens and hours rise together");
  });

  test("says that every transcript is counted against one account's meter", async () => {
    const { json } = await report();
    expect(json.notes.join("\n")).toContain(
      "Every transcript on this machine is counted, but only the signed-in account's meter is read"
    );
  });

  test("unreadable transcripts are warned about beside the figure", async () => {
    const { json } = await report([], {
      transcripts: async () => ({ sources: [chat(6)], unreadableFiles: 2, skippedOldFiles: 0 }),
    });
    const warning =
      "2 transcript files or folders could not be read. Their tokens are missing, so points per " +
      "token may be too high.";
    expect(json.allowances[0].periods[0].cost.warning).toBe(warning);
    expect(json.notes[0]).toBe(warning);
  });

  test("damaged lines are counted in the warning, a line still being written is not", async () => {
    const damaged = { ...chat(6), unreadableLines: 3 };
    // A running chat's last line is often half written.
    const running = { ...chat(0), id: "b", unreadableLines: 1, cutOff: true };
    const { json } = await report([], {
      transcripts: async () => ({
        sources: [damaged, running],
        unreadableFiles: 1,
        skippedOldFiles: 0,
      }),
    });
    const warning =
      "1 transcript file or folder and 3 damaged lines could not be read. Their tokens are " +
      "missing, so points per token may be too high.";
    expect(json.notes[0]).toBe(warning);
    expect(json.allowances[0].periods[0].cost.warning).toBe(warning);
  });

  test("damaged lines alone are warned about", async () => {
    const { json } = await report([], {
      transcripts: async () => ({
        sources: [{ ...chat(6), unreadableLines: 1 }],
        unreadableFiles: 0,
        skippedOldFiles: 0,
      }),
    });
    expect(json.notes[0]).toStartWith("1 damaged line could not be read.");
  });

  test("with everything read there is no warning", async () => {
    const { text, json } = await report();
    expect(json.allowances[0].periods[0].cost.warning).toBeUndefined();
    expect(text).not.toContain("could not be read");
  });

  test("prints no account, chat, message or unlisted model name", async () => {
    const unlisted = chat(1, "secret-model");
    const usages = unlisted.usages.map((u) => ({ ...u, messageId: "private-message-x" }));
    const { text, json } = await report([], {
      transcripts: async () => ({
        sources: [chat(6), { ...unlisted, id: "b", usages }],
        unreadableFiles: 0,
        skippedOldFiles: 0,
      }),
    });
    expect(json.allowances[0].periods[0].excludedWindows).toEqual({ "unpriced-tokens": 1 });
    for (const secret of [ACCOUNT, CHAT, "private-message", "secret-model"]) {
      expect(text).not.toContain(secret);
    }
  });
});

describe("boost periods", () => {
  test("recorded boosts split the range and win over the flag", async () => {
    const other = `${new Date(START).toISOString()}/${new Date(START + POLL).toISOString()}`;
    const { json } = await report(["--boost", other], { boosts: async () => [BOOST] });
    expect(json.boosts.source).toBe("recorded promotions");
    expect(json.allowances[0].periods.map((p: { boost: boolean }) => p.boost)).toEqual([
      false,
      true,
    ]);
    expect(json.notes.join("\n")).toContain("--boost was ignored");
  });

  test("the flag is used when nothing is recorded", async () => {
    const { json } = await report(["--boost", BOOST_FLAG]);
    expect(json.boosts.source).toBe("--boost");
    expect(json.allowances[0].periods).toHaveLength(2);
  });

  test("with neither, the report warns that a boost would be mixed in", async () => {
    const { json } = await report();
    expect(json.boosts.source).toBe("none");
    expect(json.notes.join("\n")).toContain("No boost is recorded");
  });

  test("an unreadable promotion history stops the run unless the flag is given", async () => {
    const boosts = async () => {
      throw new Error("/private/path");
    };
    const stopped = await runCostReport(RANGE, deps({ boosts }));
    expect(stopped.code).toBe(1);
    expect(stopped.text).toContain("--boost");
    expect(stopped.text).not.toContain("/private/path");
    const { json } = await report(["--boost", BOOST_FLAG], { boosts });
    expect(json.boosts.source).toBe("--boost");
    expect(json.notes.join("\n")).toContain("recorded promotions could not be read");
  });
});

describe("stopping", () => {
  test("an account without stored readings stops the run before transcripts are read", async () => {
    let read = false;
    const result = await runCostReport(
      RANGE,
      deps({
        readings: async () => [],
        transcripts: async () => {
          read = true;
          return { sources: [], unreadableFiles: 0, skippedOldFiles: 0 };
        },
      })
    );
    expect(result.code).toBe(1);
    expect(result.text).toContain("no stored weekly readings for the signed-in account");
    expect(read).toBe(false);
  });

  test("no signed-in account stops the run", async () => {
    const result = await runCostReport(RANGE, deps({ account: async () => null }));
    expect(result).toEqual({ code: 1, text: "no signed-in Claude account was found" });
  });

  test("history that cannot be trusted whole stops the run", async () => {
    const result = await runCostReport(RANGE, deps({ readings: async () => null }));
    expect(result.code).toBe(1);
    expect(result.text).toContain("shorter range");
  });

  test("a failure names its class, never its message", async () => {
    const readings = async () => {
      throw new TypeError(`refused for ${ACCOUNT}`);
    };
    const result = await runCostReport(RANGE, deps({ readings }));
    expect(result).toEqual({ code: 1, text: "cost report failed: TypeError" });
  });

  test("unusable arguments are refused", async () => {
    const bad = [
      ["--since", "yesterday"],
      ["--days", "0"],
      ["--boost", "2026-01-10"],
      ["--boost", BOOST_FLAG.split("/").reverse().join("/")],
      ["--since", new Date(NOW).toISOString()],
      ["--unknown"],
    ];
    for (const args of bad) expect((await runCostReport(args, deps())).code).toBe(2);
  });
});
