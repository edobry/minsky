/**
 * Tests for the dry-run historical capacity import preview (mt#5512).
 *
 * The preview must count, dedupe and exclude without persisting anything or
 * exposing identities, paths or transcript content; keep Claude cost as a
 * separate consumption series; and give the same report on every run.
 */
import { describe, expect, test } from "bun:test";
import {
  FileBudgetExceeded,
  TraversalLimitExceeded,
  GAP_THRESHOLD_MS,
  codexHistoryReport,
  collectJsonlFiles,
  createCodexHistoryPreview,
  previewClaudeCost,
  readBoundedText,
  splitLines,
  type ClaudeCostRejection,
  type CodexHistoryReport,
  type CodexOrigin,
  type EntryKind,
  type EventUnit,
  type FileTree,
  type LineEvent,
} from "./history-preview";
import { importHistory } from "./history-import";
import {
  prepareQuota,
  prepareConsumption,
  type QuotaObservation,
  type ClaudeConsumption,
} from "./history-store";
import { localHistoryOptions } from "./local-history-store";

import type { AllowanceKey, Observation } from "./types";
import { CODEX_SESSION_LOG_SOURCE, DAY, HOUR, SECOND, WEEK_MINUTES } from "./fixtures";

const ACCOUNT_A = "11111111-1111-4111-8111-111111111111";
const ACCOUNT_B = "22222222-2222-4222-8222-222222222222";
const SECRET_TEXT = "transcript body that must never be echoed";
const RESET_SECONDS = 1_798_321_752;
const SESSION_1 = "33333333-3333-4333-8333-333333333333";
const SESSION_2 = "44444444-4444-4444-8444-444444444444";

function meta(account: string | null, scoped = true, sessionId?: string): string {
  const payload: Record<string, unknown> = { account_scoped: scoped, cwd: "/private/path" };
  if (account !== null) payload.creator_account_id = account;
  if (sessionId !== undefined) payload.id = sessionId;
  return JSON.stringify({ type: "session_meta", timestamp: "2026-12-01T00:00:00Z", payload });
}

function tokenCount(timestamp: string, usedPercent: number, rateLimits?: unknown): string {
  // `null` is a real input here (a censored trace), so only `undefined` selects the default.
  const limits =
    rateLimits !== undefined
      ? rateLimits
      : {
          limit_id: "codex",
          primary: {
            used_percent: usedPercent,
            window_minutes: WEEK_MINUTES,
            resets_at: RESET_SECONDS,
          },
        };
  return JSON.stringify({
    type: "event_msg",
    timestamp,
    payload: { type: "token_count", info: { total: 9 }, rate_limits: limits },
  });
}

const message = JSON.stringify({
  type: "response_item",
  payload: { content: `${SECRET_TEXT} token_count` },
});

async function* chunksOf(text: string, size = 7): AsyncGenerator<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  for (let i = 0; i < bytes.length; i += size) yield bytes.slice(i, i + size);
}

async function collect(events: AsyncIterable<LineEvent>): Promise<LineEvent[]> {
  const out: LineEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

type FileSpec = readonly [CodexOrigin, readonly string[], boolean?];

async function preview(files: readonly FileSpec[], maxDistinctEvents?: number, maxLine = 4096) {
  const history = createCodexHistoryPreview(maxDistinctEvents);
  for (const [origin, lines, unterminated] of files) {
    const text = lines.join("\n") + (unterminated ? "" : "\n");
    await history.addFile(origin, splitLines(chunksOf(text), maxLine));
  }
  return history.report();
}

const T1 = "2026-12-10T10:00:00.000Z";
const T2 = "2026-12-10T11:00:00.000Z";
const T3 = "2026-12-10T12:00:00.000Z";
const MISSING_IDENTITY = "missing-identity";

const CONFLICTING = "conflicting-identity";
const UNSUPPORTED: ClaudeCostRejection = "unsupported-format";
const MALFORMED: ClaudeCostRejection = "malformed-report";

describe("splitLines", () => {
  test("splits across chunk boundaries, strips CR and marks the unterminated tail", async () => {
    const events = await collect(splitLines(chunksOf("ab\r\ncd\nef", 1), 100));
    expect(events).toEqual([
      { kind: "line", text: "ab", terminated: true },
      { kind: "line", text: "cd", terminated: true },
      { kind: "line", text: "ef", terminated: false },
    ]);
  });

  test("discards an oversized line without buffering it", async () => {
    const events = await collect(splitLines(chunksOf(`${"x".repeat(50)}\nok\n`, 3), 10));
    expect(events).toEqual([{ kind: "oversized" }, { kind: "line", text: "ok", terminated: true }]);
  });

  test("applies the line cap the same way whatever the chunk layout", async () => {
    const over = `${"x".repeat(11)}\n`;
    const atCap = `${"y".repeat(10)}\n`;
    const expected: LineEvent[] = [
      { kind: "oversized" },
      { kind: "line", text: "y".repeat(10), terminated: true },
    ];
    for (const size of [1, 11, 12, 64]) {
      expect(await collect(splitLines(chunksOf(over + atCap, size), 10))).toEqual(expected);
    }
    expect(await collect(splitLines(chunksOf("z".repeat(11), 64), 10))).toEqual([
      { kind: "oversized" },
    ]);
  });
});

type FakeNode = "file" | "link" | { readonly [name: string]: FakeNode };

/** An in-memory tree; `pulled` counts directory entries handed out. */
function fakeTree(root: Record<string, FakeNode>, extra?: () => AsyncIterable<string>) {
  const state = { pulled: 0 };
  const lookup = (path: string): FakeNode | undefined =>
    path
      .split("/")
      .filter((part) => part !== "")
      .reduce<FakeNode | undefined>(
        (node, part) => (typeof node === "object" ? node[part] : undefined),
        root
      );
  const kindOf = (node: FakeNode | undefined): EntryKind =>
    node === "file" ? "file" : typeof node === "object" ? "directory" : "other";
  const tree: FileTree = {
    kind: async (path) => (path === "/endless" ? "directory" : kindOf(lookup(path))),
    async *entries(dir) {
      if (dir === "/endless" && extra !== undefined) {
        for await (const name of extra()) {
          state.pulled += 1;
          yield { name, kind: "file" };
        }
        return;
      }
      const node = lookup(dir);
      if (typeof node !== "object") return;
      for (const [name, child] of Object.entries(node)) {
        state.pulled += 1;
        yield { name, kind: kindOf(child) };
      }
    },
  };
  return { tree, state };
}

describe("collectJsonlFiles", () => {
  test("walks only the given roots for jsonl files, skipping links, in sorted order", async () => {
    const { tree } = fakeTree({
      logs: { "b.jsonl": "file", "a.jsonl": "file", "notes.txt": "file", "x.jsonl": "link" },
      deep: { "2026": { "c.jsonl": "file" } },
      "single.json": "file",
    });
    const files = await collectJsonlFiles(
      ["/logs", "/deep", "/single.json", "/missing"],
      {
        remaining: 10,
      },
      tree
    );
    expect(files).toEqual(["/deep/2026/c.jsonl", "/logs/a.jsonl", "/logs/b.jsonl", "/single.json"]);
  });

  test("shares one budget across calls and stops listing once it is spent", async () => {
    async function* endless(): AsyncGenerator<string> {
      for (let i = 0; ; i += 1) yield `f${i}.jsonl`;
    }
    const { tree, state } = fakeTree({ active: { "a.jsonl": "file", "b.jsonl": "file" } }, endless);
    const budget = { remaining: 3 };
    expect(await collectJsonlFiles(["/active"], budget, tree)).toHaveLength(2);
    await expect(collectJsonlFiles(["/endless"], budget, tree)).rejects.toBeInstanceOf(
      FileBudgetExceeded
    );
    expect(state.pulled).toBe(4);
  });

  test("stops listing a stream of nonmatching entries at the traversal limit", async () => {
    let pulled = 0;
    const tree: FileTree = {
      kind: async () => "directory",
      // Finite only so an unbounded walk fails this test instead of hanging it.
      async *entries() {
        while (pulled < 1_000) {
          pulled += 1;
          yield { name: `note-${pulled}.txt`, kind: "file" };
        }
      },
    };
    const budget = { remaining: 10, entriesRemaining: 5 };
    await expect(collectJsonlFiles(["/notes"], budget, tree)).rejects.toBeInstanceOf(
      TraversalLimitExceeded
    );
    expect(pulled).toBe(5);
    expect(budget.remaining).toBe(10);
  });

  test("charges directories, links and revisited roots to one shared traversal limit", async () => {
    const { tree } = fakeTree({ a: { b: { c: {} }, "x.jsonl": "link" } });
    // One pass over /a costs 4: the root, b, c and the link.
    const budget = { remaining: 10, entriesRemaining: 6 };
    expect(await collectJsonlFiles(["/a"], budget, tree)).toEqual([]);
    expect(budget.entriesRemaining).toBe(2);
    await expect(collectJsonlFiles(["/a"], budget, tree)).rejects.toBeInstanceOf(
      TraversalLimitExceeded
    );
  });

  test("closes each directory before opening the next, at any depth", async () => {
    let open = 0;
    let maxOpen = 0;
    const depth = 6;
    const tree: FileTree = {
      kind: async () => "directory",
      async *entries(dir) {
        open += 1;
        maxOpen = Math.max(maxOpen, open);
        try {
          const level = dir.split("/").length - 1;
          if (level < depth) yield { name: `d${level}`, kind: "directory" };
          yield { name: `f${level}.jsonl`, kind: "file" };
        } finally {
          open -= 1;
        }
      },
    };
    const files = await collectJsonlFiles(["/r"], { remaining: 100 }, tree);
    expect(files).toHaveLength(depth);
    expect(maxOpen).toBe(1);
  });
});

describe("readBoundedText", () => {
  test("returns the text when it fits the byte limit", async () => {
    expect(await readBoundedText(chunksOf("héllo", 2), 6)).toBe("héllo");
  });

  test("stops reading and returns null once the limit is exceeded", async () => {
    let pulled = 0;
    async function* endless(): AsyncGenerator<Uint8Array> {
      for (;;) {
        pulled += 1;
        yield new Uint8Array(4);
      }
    }
    expect(await readBoundedText(endless(), 10)).toBeNull();
    expect(pulled).toBe(3);
  });
});

describe("Codex history preview", () => {
  test("counts an event duplicated across active and archived logs once", async () => {
    const lines = [meta(ACCOUNT_A), tokenCount(T1, 12), message];
    const report = await preview([
      ["active", lines],
      ["archived", lines],
    ]);
    expect(report.files).toEqual({
      active: 1,
      archived: 1,
      verified: 2,
      [MISSING_IDENTITY]: 0,
      "unverified-identity": 0,
      [CONFLICTING]: 0,
    });
    expect(report.acceptedEvents).toBe(1);
    expect(report.duplicates).toEqual({ total: 1, acrossActiveAndArchived: 1 });
    expect(report.records.ignored).toBe(2);
  });

  test("keeps distinct observations at an equal percent and preserves timestamps", async () => {
    const report = await preview([
      ["active", [meta(ACCOUNT_A), tokenCount(T1, 40), tokenCount(T2, 40), tokenCount(T3, 41)]],
    ]);
    expect(report.acceptedEvents).toBe(3);
    expect(report.duplicates.total).toBe(0);
    expect(report.series).toEqual([
      {
        account: "account-1",
        source: "codex-session-log",
        limitId: "codex",
        scope: "none",
        durationMinutes: WEEK_MINUTES,
        observations: 3,
        firstObservedAt: T1,
        lastObservedAt: T3,
        distinctResetAts: 1,
        receivedAt: "unavailable",
      },
    ]);
    expect(report.receiptTime).toBe("unavailable");
  });

  test("quarantines missing and unverified identities", async () => {
    const report = await preview([
      ["active", [tokenCount(T1, 5), tokenCount(T2, 6)]],
      ["active", [meta(null), tokenCount(T1, 5)]],
      ["archived", [meta(ACCOUNT_A, false), tokenCount(T3, 7)]],
    ]);
    expect(report.quarantined).toEqual({
      [MISSING_IDENTITY]: 3,
      "unverified-identity": 1,
      [CONFLICTING]: 0,
    });
    expect(report.acceptedEvents).toBe(0);
    expect(report.series).toEqual([]);
  });

  test("excludes conflicting accounts within a file and across files", async () => {
    // The second and third files are copies of one session (shared `payload.id`)
    // attributed to different accounts: a true provenance conflict.
    const report = await preview([
      ["active", [meta(ACCOUNT_A), tokenCount(T1, 5), meta(ACCOUNT_B)]],
      ["active", [meta(ACCOUNT_A, true, SESSION_1), tokenCount(T2, 9)]],
      ["archived", [meta(ACCOUNT_B, true, SESSION_1), tokenCount(T2, 9), tokenCount(T3, 10)]],
    ]);
    expect(report.files[CONFLICTING]).toBe(1);
    expect(report.quarantined[CONFLICTING]).toBe(1);
    expect(report.conflictingAccountEvents).toBe(3);
    expect(report.acceptedEvents).toBe(0);
    expect(report.distinctAccounts).toBe(2);
    expect(report.series).toEqual([]);
  });

  test("keeps coincident readings from independent sessions and accounts", async () => {
    const report = await preview([
      ["active", [meta(ACCOUNT_A, true, SESSION_1), tokenCount(T1, 5)]],
      ["archived", [meta(ACCOUNT_B, true, SESSION_2), tokenCount(T1, 5)]],
    ]);
    expect(report.conflictingAccountEvents).toBe(0);
    expect(report.duplicates.total).toBe(0);
    expect(report.acceptedEvents).toBe(2);
    expect(report.distinctAccounts).toBe(2);
    expect(report.series.map((s) => [s.account, s.observations])).toEqual([
      ["account-1", 1],
      ["account-2", 1],
    ]);
  });

  test("dedupes a copied session but keeps the same account's independent sessions", async () => {
    const session = [meta(ACCOUNT_A, true, SESSION_1), tokenCount(T1, 5)];
    const report = await preview([
      ["active", session],
      ["archived", session],
      ["active", [meta(ACCOUNT_A, true, SESSION_2), tokenCount(T1, 5)]],
    ]);
    expect(report.duplicates).toEqual({ total: 1, acrossActiveAndArchived: 1 });
    expect(report.acceptedEvents).toBe(2);
    expect(report.conflictingAccountEvents).toBe(0);
  });

  test("selects the earliest events at the cap, whatever the file order", async () => {
    const files: FileSpec[] = [
      ["active", [meta(ACCOUNT_A), tokenCount(T1, 5), tokenCount(T1, 5)]],
      ["archived", [meta(ACCOUNT_A), tokenCount(T2, 6)]],
    ];
    const forward = await preview(files, 1);
    expect(await preview([...files].reverse(), 1)).toEqual(forward);
    expect(forward.duplicates.total).toBe(1);
    expect(forward.excludedOverLimit).toBe(1);
    expect(forward.series.map((s) => s.firstObservedAt)).toEqual([T1]);
  });

  test("breaks timestamp ties at the cap deterministically", async () => {
    const files: FileSpec[] = [
      ["active", [meta(ACCOUNT_A, true, SESSION_1), tokenCount(T1, 5)]],
      ["active", [meta(ACCOUNT_B, true, SESSION_2), tokenCount(T1, 7)]],
      ["archived", [meta(ACCOUNT_B, true, SESSION_2), tokenCount(T3, 1), tokenCount(T2, 2)]],
    ];
    const forward = await preview(files, 1);
    expect(await preview([...files].reverse(), 1)).toEqual(forward);
    expect(forward.acceptedEvents).toBe(1);
    expect(forward.excludedOverLimit).toBe(3);
    expect(forward.series.map((s) => s.firstObservedAt)).toEqual([T1]);
  });

  test("bounds a single file's events to the earliest under the cap", async () => {
    const report = await preview(
      [
        [
          "active",
          [
            meta(ACCOUNT_A),
            tokenCount(T3, 3),
            tokenCount(T2, 2),
            tokenCount(T3, 3),
            tokenCount(T1, 1),
            tokenCount(T1, 1),
          ],
        ],
      ],
      1
    );
    expect(report.acceptedEvents).toBe(1);
    expect(report.duplicates.total).toBe(1);
    expect(report.excludedOverLimit).toBe(3);
    expect(report.series.map((s) => s.firstObservedAt)).toEqual([T1]);
  });

  test("counts censored traces and corrupt records by reason", async () => {
    const report = await preview([
      [
        "active",
        [
          meta(ACCOUNT_A),
          "{not json token_count",
          tokenCount(T1, 5, null),
          tokenCount("2026-02-30T00:00:00Z", 5),
          tokenCount(T2, 5, {
            limit_id: "codex",
            primary: { used_percent: 140, window_minutes: 5 },
          }),
          tokenCount(T3, 5).slice(0, 40),
        ],
        true,
      ],
    ]);
    expect(report.records).toEqual({
      read: 6,
      ignored: 0,
      oversized: 0,
      corrupt: 1,
      truncated: 1,
    });
    expect(report.refused).toEqual({
      "no-rate-limits": 1,
      "invalid-timestamp": 1,
      "invalid-units": 1,
    });
    expect(report.acceptedEvents).toBe(0);
  });

  test("gives the same report on repeat and in any file order", async () => {
    const files: FileSpec[] = [
      ["active", [meta(ACCOUNT_B), tokenCount(T1, 5), tokenCount(T2, 6)]],
      ["archived", [meta(ACCOUNT_A), tokenCount(T1, 30), tokenCount(T1, 30)]],
      ["active", [tokenCount(T3, 1)]],
    ];
    const first = await preview(files);
    expect(await preview(files)).toEqual(first);
    expect(await preview([...files].reverse())).toEqual(first);
  });

  test("skips unrelated and oversized records without parsing them", async () => {
    const big = JSON.stringify({ type: "response_item", payload: { text: "y".repeat(500) } });
    const report = await preview(
      [["active", [meta(ACCOUNT_A), '{"type":"turn_context"}', big, tokenCount(T1, 5)]]],
      undefined,
      400
    );
    expect(report.records).toEqual({
      read: 4,
      ignored: 1,
      oversized: 1,
      corrupt: 0,
      truncated: 0,
    });
    expect(report.acceptedEvents).toBe(1);
  });

  test("excludes new events past the distinct-event bound and says so", async () => {
    const report = await preview(
      [["active", [meta(ACCOUNT_A), tokenCount(T1, 5), tokenCount(T2, 6), tokenCount(T1, 5)]]],
      1
    );
    expect(report.excludedOverLimit).toBe(1);
    expect(report.acceptedEvents).toBe(1);
    expect(report.duplicates.total).toBe(1);
  });

  test("excludes an unknown limit_id under a fixed category and never echoes it", async () => {
    const leaky = `codex ${ACCOUNT_A} ${SECRET_TEXT}`;
    const slot = { used_percent: 5, window_minutes: WEEK_MINUTES, resets_at: RESET_SECONDS };
    const report = await preview([
      [
        "active",
        [
          meta(ACCOUNT_B),
          tokenCount(T1, 5, { limit_id: leaky, primary: slot }),
          tokenCount(T2, 5, { limit_id: "Codex", primary: slot }),
          tokenCount(T3, 5),
        ],
      ],
    ]);
    expect(report.unknownLimitIds).toBe(2);
    expect(report.acceptedEvents).toBe(1);
    expect(report.series.map((s) => s.limitId)).toEqual(["codex"]);
    const text = JSON.stringify(report);
    for (const secret of [ACCOUNT_A, ACCOUNT_B, SECRET_TEXT, "Codex"]) {
      expect(text).not.toContain(secret);
    }
  });

  const SERIES_START = Date.parse(T1);
  /**
   * `count` readings one second apart from T1, in the form ingestion holds them.
   * Yielded one at a time, so the series is large but never all in memory.
   */
  function* heldSeries(count: number): Generator<EventUnit> {
    const key: AllowanceKey = {
      provider: "openai",
      accountRef: ACCOUNT_A,
      limitId: "codex",
      scope: "none",
      durationMinutes: WEEK_MINUTES,
    };
    for (let i = 0; i < count; i += 1) {
      const at = SERIES_START + i * SECOND;
      const observation: Observation = {
        key,
        source: CODEX_SESSION_LOG_SOURCE,
        usedPercent: 5,
        observedAt: at,
        resetAt: RESET_SECONDS * SECOND,
        receivedAt: at,
        share: null,
        planType: null,
      };
      yield {
        session: null,
        key: String(i),
        at,
        account: ACCOUNT_A,
        observations: [observation],
        plans: undefined,
        occurrences: 1,
        origins: 1,
      };
    }
  }
  const reportOnSeries = (counts: CodexHistoryReport, count: number) =>
    codexHistoryReport(counts, {
      events: { size: count, values: () => heldSeries(count) },
      owners: new Map(),
      accounts: new Set([ACCOUNT_A]),
    });

  test("reports generated events exactly as it does the same events ingested from a log", async () => {
    const readings = [0, 1, 2].map((i) =>
      tokenCount(new Date(SERIES_START + i * SECOND).toISOString(), 5)
    );
    const ingested = await preview([["active", [meta(ACCOUNT_A), ...readings]]]);
    expect(ingested.acceptedEvents).toBe(readings.length);
    expect(reportOnSeries(ingested, readings.length)).toEqual(ingested);
  });

  // Parsing and holding 2M events took over a minute on a busy CI runner (mt#5775), so they
  // are generated as the report reads them; the test above ties them to ingested events.
  // 2M observations: 300k did not overflow `Math.min(...values)` in Bun, 2M did.
  const LARGE_SERIES_TIMEOUT_MS = 60_000;
  test(
    "reports a very large series without overflowing the call stack",
    async () => {
      const count = 2_000_000;
      const report = reportOnSeries(await preview([["active", [meta(ACCOUNT_A)]]]), count);
      expect(report.series.map((s) => [s.observations, s.firstObservedAt])).toEqual([[count, T1]]);
      expect(report.series[0]?.lastObservedAt).toBe(
        new Date(SERIES_START + (count - 1) * SECOND).toISOString()
      );
    },
    LARGE_SERIES_TIMEOUT_MS
  );

  test("detects conflicting copies that fall on opposite sides of the cap", async () => {
    const files: FileSpec[] = [
      ["active", [meta(ACCOUNT_A, true, SESSION_1), tokenCount(T1, 5)]],
      ["archived", [meta(ACCOUNT_B, true, SESSION_1), tokenCount(T1, 5)]],
      ["active", [meta(ACCOUNT_B, true, SESSION_2), tokenCount(T2, 6)]],
    ];
    const forward = await preview(files, 1);
    expect(await preview([...files].reverse(), 1)).toEqual(forward);
    expect(forward.conflictingAccountEvents).toBe(1);
    expect(forward.acceptedEvents).toBe(0);
    expect(forward.excludedOverLimit).toBe(2);
    expect(forward.series).toEqual([]);
  });

  test("never exposes raw identities, paths or transcript content", async () => {
    const report = await preview([
      ["active", [meta(ACCOUNT_A), message, tokenCount(T1, 5)]],
      ["archived", [meta(ACCOUNT_B), tokenCount(T1, 5)]],
    ]);
    const text = JSON.stringify(report);
    for (const secret of [ACCOUNT_A, ACCOUNT_B, SECRET_TEXT, "/private/path"]) {
      expect(text).not.toContain(secret);
    }
  });
});

function claudeReport(header: unknown, format: unknown = 1): string {
  const encoded = Buffer.from(JSON.stringify(header)).toString("base64");
  return JSON.stringify({ format, header: encoded });
}

const BASE = Date.UTC(2026, 11, 1);

function slice(offsetMs: number, tokens: number, cost: number, complete = true) {
  return {
    timestampUnixMs: BASE + offsetMs,
    totalTokens: tokens,
    costUSD: cost,
    costIsComplete: complete,
    tokensAreComplete: true,
  };
}

const header = (quotaSlices: unknown[]) => ({
  version: 1,
  reportSemanticsVersion: 14,
  quotaSlices,
});

describe("Claude cost preview", () => {
  test("summarizes slices as consumption, keeping incomplete totals labelled", () => {
    const result = previewClaudeCost(
      claudeReport(
        header([
          slice(2 * DAY, 300, 0.75, false),
          slice(0, 100, 0.25),
          slice(HOUR, 200, 0.5),
          slice(HOUR, 200, 0.5),
          { timestampUnixMs: "soon", totalTokens: 1 },
        ])
      )
    );
    expect(result).toEqual({
      kind: "preview",
      report: {
        series: "consumption",
        account: "unattributed",
        limitsInferred: false,
        slices: 3,
        duplicates: 1,
        malformedSlices: 1,
        incompleteCostSlices: 1,
        incompleteTokenSlices: 0,
        totalTokens: 600,
        costUSD: 1.5,
        totalsComplete: false,
        firstAt: new Date(BASE).toISOString(),
        lastAt: new Date(BASE + 2 * DAY).toISOString(),
        gaps: { thresholdMs: GAP_THRESHOLD_MS, count: 1, largestMs: 2 * DAY - HOUR },
      },
    });
  });

  test("stays separate from measured quota: no percent, limit or reset field", () => {
    const result = previewClaudeCost(claudeReport(header([slice(0, 100, 0.25)])));
    if (result.kind !== "preview") throw new Error(result.reason);
    expect(result.report.totalsComplete).toBe(true);
    const keys = Object.keys(result.report).join(" ");
    expect(keys).not.toMatch(/percent|reset|limitId|duration/i);
  });

  test("counts out-of-range slice values as malformed instead of aborting", () => {
    const beyondDate = { ...slice(0, 1, 0), timestampUnixMs: 8_640_000_000_000_001 };
    const result = previewClaudeCost(
      claudeReport(header([beyondDate, slice(0, 1, 1e300), slice(HOUR, 100, 0.25)]))
    );
    if (result.kind !== "preview") throw new Error(result.reason);
    expect(result.report.malformedSlices).toBe(2);
    expect(result.report.slices).toBe(1);
    expect(result.report.totalsComplete).toBe(false);
    expect(result.report.lastAt).toBe(new Date(BASE + HOUR).toISOString());
  });

  test("reports totals that cannot be held exactly as unavailable, never complete", () => {
    const result = previewClaudeCost(
      claudeReport(
        header([slice(0, Number.MAX_SAFE_INTEGER, 9e9), slice(HOUR, 1, 9e9), slice(2 * HOUR, 1, 0)])
      )
    );
    if (result.kind !== "preview") throw new Error(result.reason);
    expect(result.report.totalTokens).toBeNull();
    expect(result.report.costUSD).toBeNull();
    expect(result.report.totalsComplete).toBe(false);
  });

  test("never marks a total complete when it rounds away sub-microdollar cost", () => {
    const result = previewClaudeCost(
      claudeReport(header([slice(0, 10, 4e-7), slice(HOUR, 10, 4e-7), slice(2 * HOUR, 10, 0.25)]))
    );
    if (result.kind !== "preview") throw new Error(result.reason);
    expect(result.report.slices).toBe(3);
    expect(result.report.totalsComplete).toBe(false);
  });

  test("keeps slices distinct when their costs differ below a microdollar", () => {
    const result = previewClaudeCost(
      claudeReport(header([slice(0, 10, 4e-7), slice(0, 10, 3e-7)]))
    );
    if (result.kind !== "preview") throw new Error(result.reason);
    expect(result.report.slices).toBe(2);
    expect(result.report.duplicates).toBe(0);
  });

  test("rejects unknown formats and malformed reports", () => {
    const cases: Array<[string, ClaudeCostRejection]> = [
      [claudeReport(header([]), 2), UNSUPPORTED],
      [claudeReport({ ...header([]), version: 2 }), UNSUPPORTED],
      [claudeReport({ ...header([]), reportSemanticsVersion: 15 }), UNSUPPORTED],
      [claudeReport({ version: 1, reportSemanticsVersion: 14 }), MALFORMED],
      [JSON.stringify({ format: 1, header: "not*base64" }), MALFORMED],
      [JSON.stringify({ format: 1, header: btoa("{oops") }), MALFORMED],
      ["{oops", MALFORMED],
    ];
    for (const [text, reason] of cases) {
      expect(previewClaudeCost(text)).toEqual({ kind: "rejected", reason });
    }
  });
});

describe("importHistory", () => {
  async function add(history: ReturnType<typeof createCodexHistoryPreview>, ...lines: string[]) {
    await history.addFile("active", splitLines(chunksOf(lines.join("\n")), 4096));
  }

  test("excludes fractional reset milliseconds from both preview and storage", async () => {
    const history = createCodexHistoryPreview();
    await add(
      history,
      meta(ACCOUNT_A),
      tokenCount(T1, 5, {
        limit_id: "codex",
        primary: {
          used_percent: 5,
          window_minutes: WEEK_MINUTES,
          resets_at: RESET_SECONDS + 0.0005,
        },
      })
    );
    expect(history.report()).toMatchObject({
      acceptedEvents: 0,
      rejected: { "malformed-reading": 1 },
    });
    expect([...history.quotaRows()]).toEqual([]);
  });

  test("quarantines the entire disputed session even when other windows differ", async () => {
    const history = createCodexHistoryPreview();
    const primary = { used_percent: 5, window_minutes: WEEK_MINUTES, resets_at: RESET_SECONDS };
    const both = tokenCount(T1, 5, {
      limit_id: "codex",
      primary,
      secondary: { ...primary, window_minutes: 300 },
    });
    await add(history, meta(ACCOUNT_A, true, SESSION_1), tokenCount(T1, 5), tokenCount(T2, 6));
    await add(history, meta(ACCOUNT_B, true, SESSION_1), both);
    expect(history.report()).toMatchObject({ acceptedEvents: 0, conflictingAccountEvents: 3 });
    expect(prepareQuota([...history.quotaRows()])).toEqual([]);
  });

  test("persists only accepted observations with native identities and no receipt or epoch", async () => {
    const history = createCodexHistoryPreview();
    const event = tokenCount(T1, 30);
    const disputed = tokenCount(T2, 40);
    await add(history, meta(ACCOUNT_A, true, SESSION_1), event, event, disputed);
    await add(history, meta(ACCOUNT_A, true, SESSION_2), event);
    const independent = "55555555-5555-4555-8555-555555555555";
    await add(history, meta(ACCOUNT_A, true, independent), event);
    await add(history, meta(ACCOUNT_B, true, SESSION_1), disputed);
    await add(history, meta(null), event);
    const rows: QuotaObservation[] = [];
    const result = await importHistory(history, [], {
      appendQuota: async (batch) =>
        rows.push(...prepareQuota(typeof batch === "function" ? [...batch()] : batch)),
      appendConsumption: async () => {
        throw new Error("unexpected consumption");
      },
    });
    expect(history.report().acceptedEvents).toBe(2);
    expect(result.quota).toEqual({ accepted: 2, inserted: 2, duplicates: 0 });
    expect(rows.map((r) => r.sessionRef).sort()).toEqual([independent, SESSION_2].sort());
    for (const row of rows)
      expect(row).toMatchObject({
        accountRef: ACCOUNT_A,
        observedAt: Date.parse(T1),
        receivedAt: null,
        epoch: null,
      });
    expect(JSON.stringify(result)).not.toContain(ACCOUNT_A);
  });

  test("refuses a capped or oversized input before either series writes", async () => {
    const history = createCodexHistoryPreview(1);
    await add(history, meta(ACCOUNT_A), tokenCount(T1, 10), tokenCount(T2, 20));
    const oversized = createCodexHistoryPreview();
    await add(oversized, "x".repeat(4097));
    for (const input of [history, oversized]) {
      const writes: number[] = [];
      const append = async () => writes.push(1);
      await expect(
        importHistory(
          input,
          [{ at: BASE, cost: 0, tokens: 1, costComplete: true, tokensComplete: true }],
          { appendQuota: append, appendConsumption: append }
        )
      ).rejects.toThrow("partial-preview");
      expect(writes).toEqual([]);
    }
  });

  test("resumes interrupted consumption batches, preserving incomplete source values", async () => {
    const costs = Array.from({ length: 1001 }, (_, i) => slice(i, i, 0.0000001, false));
    const rows: ClaudeConsumption[] = [];
    const report = previewClaudeCost(claudeReport(header([...costs, costs[0]])), rows);
    expect(report).toMatchObject({ report: { slices: 1001, duplicates: 1 } });
    const seen = new Set<string>();
    let attempts = 0;
    const store = {
      appendQuota: async () => {
        throw new Error("unexpected quota");
      },
      appendConsumption: async (batch: readonly ClaudeConsumption[]) => {
        if (++attempts === 2) throw new Error("interrupted");
        const before = seen.size;
        for (const row of prepareConsumption(batch)) seen.add(row.id);
        return seen.size - before;
      },
    };
    await expect(importHistory(null, rows, store)).rejects.toThrow("interrupted");
    expect(seen.size).toBe(1000);
    expect(rows[0]).toEqual({
      at: BASE,
      cost: 0.0000001,
      tokens: 0,
      costComplete: false,
      tokensComplete: true,
    });
    expect((await importHistory(null, rows, store)).consumption).toEqual({
      accepted: 1001,
      inserted: 1,
      duplicates: 1000,
    });
    expect((await importHistory(null, rows, store)).consumption.inserted).toBe(0);
  });
});

test("pins the local connection and refuses alternate hosts and query overrides", () => {
  expect(localHistoryOptions("postgresql://user:a%40b@localhost:5433/test")).toMatchObject({
    host: "127.0.0.1",
    port: 5433,
    database: "test",
    password: "a@b",
  });
  for (const host of [
    "[::1]",
    "example.org",
    "localhost@remote",
    "remote,localhost",
    "localhost/test?host=remote",
    "localhost%2Cremote",
  ]) {
    expect(() => localHistoryOptions(`postgres://${host}/test`)).toThrow("invalid-local-target");
  }
});

test("pins the capacity client to loopback even with a verified service certificate", () => {
  const deps = {
    env: { MINSKY_PERSISTENCE_POSTGRES_TLS_DIR: "/private/fixture" },
    isDirectory: () => true,
    readFile: (path: string) => {
      const kind = path.endsWith(".key") ? "PRIVATE KEY" : "CERTIFICATE";
      return `-----BEGIN ${kind}-----\nQ0E=\n-----END ${kind}-----`;
    },
  };
  const dsn = "postgres://sampler:fixture@localhost:51282/history?sslmode=verify-full";
  expect(localHistoryOptions(dsn, deps)).toMatchObject({
    host: "127.0.0.1",
    port: 51282,
    socket: expect.any(Function),
    ssl: { servername: "localhost", rejectUnauthorized: true },
  });
  expect(() => localHistoryOptions(dsn.replace("localhost", "remote.test"), deps)).toThrow(
    "invalid-local-target"
  );
  expect(() => localHistoryOptions(dsn.replace("verify-full", "disable"), deps)).toThrow();
  expect(() => localHistoryOptions(dsn.split("?")[0] ?? "", deps)).toThrow();
});

test("capacity local options follow the managed commit-durability profile (mt#5674)", () => {
  const env = {
    MINSKY_PERSISTENCE_POSTGRES_TLS_DIR: "/run/db-tls",
    MINSKY_PERSISTENCE_POSTGRES_REQUIRE_SYNC_COMMIT: "true",
  };
  const base = {
    isDirectory: () => true,
    readFile: (path: string) => {
      const kind = path.endsWith(".key") ? "PRIVATE KEY" : "CERTIFICATE";
      return `-----BEGIN ${kind}-----\nQ0E=\n-----END ${kind}-----`;
    },
  };
  const dsn = "postgres://sampler:fixture@localhost:51282/history?sslmode=verify-full";
  const options = localHistoryOptions(dsn, { ...base, env });
  expect(JSON.stringify(Object.keys(options))).not.toContain("synchronous");
  expect(() =>
    localHistoryOptions(dsn, { ...base, env: { ...env, PGOPTIONS: "-c synchronous_commit=on" } })
  ).toThrow();
  expect(() =>
    localHistoryOptions(dsn, {
      ...base,
      env: { MINSKY_PERSISTENCE_POSTGRES_REQUIRE_SYNC_COMMIT: "true" },
    })
  ).toThrow();
});

describe("native session ownership", () => {
  const a = "11111111-1111-4111-8111-111111111111";
  const b = "22222222-2222-4222-8222-222222222222";
  const session = "33333333-3333-4333-8333-333333333333";
  const other = "44444444-4444-4444-8444-444444444444";
  function add(history: ReturnType<typeof createCodexHistoryPreview>, ...lines: string[]) {
    return history.addFile("active", splitLines(chunksOf(lines.join("\n")), 4096));
  }
  test("quarantines a session owned by two accounts even at disjoint timestamps", async () => {
    const history = createCodexHistoryPreview();
    await add(history, meta(a, true, session), tokenCount(T1, 5));
    await add(history, meta(b, true, session), tokenCount(T2, 6));
    await add(history, meta(a, true, other), tokenCount(T1, 5));
    expect(history.report()).toMatchObject({ acceptedEvents: 1, conflictingAccountEvents: 2 });
    expect([...history.quotaRows()].map((row) => row.sessionRef)).toEqual([other]);
  });
  test("settles ownership before any 1,000-row import batch can commit", async () => {
    const history = createCodexHistoryPreview();
    const events = Array.from({ length: 1001 }, (_, i) =>
      tokenCount(new Date(Date.parse(T1) + i).toISOString(), 5)
    );
    await add(history, meta(a, true, session), ...events);
    await add(history, meta(b, true, session), tokenCount(T2, 8));
    let calls = 0;
    const write = async () => ++calls;
    const result = await importHistory(history, [], {
      appendQuota: write,
      appendConsumption: write,
    });
    expect(calls).toBe(0);
    expect(result.quota).toEqual({ accepted: 0, inserted: 0, duplicates: 0 });
    expect(history.report().conflictingAccountEvents).toBe(1002);
  });
  test("quarantines the whole file when session_meta switches sessions under one account", async () => {
    const history = createCodexHistoryPreview();
    await add(
      history,
      meta(a, true, session),
      tokenCount(T1, 5),
      meta(a, true, other),
      tokenCount(T2, 6)
    );
    expect(history.report()).toMatchObject({
      acceptedEvents: 0,
      quarantined: { "conflicting-identity": 2 },
    });
    expect([...history.quotaRows()]).toEqual([]);
  });
});

test("counts each disputed owner claim once across duplicate archives", async () => {
  const first = [meta(ACCOUNT_A, true, SESSION_1), tokenCount(T1, 5)];
  const second = [meta(ACCOUNT_B, true, SESSION_1), tokenCount(T1, 5)];
  const report = await preview([
    ["active", first],
    ["archived", first],
    ["archived", second],
  ]);
  expect(report).toMatchObject({
    acceptedEvents: 0,
    conflictingAccountEvents: 2,
    excludedOverLimit: 0,
  });
});

describe("Codex history preview — plan evidence on merged duplicates (mt#5623)", () => {
  const withPlan = (planType: unknown) =>
    tokenCount(T1, 12, {
      limit_id: "codex",
      plan_type: planType,
      primary: { used_percent: 12, window_minutes: WEEK_MINUTES, resets_at: RESET_SECONDS },
    });
  const plansFor = async (files: [CodexOrigin, string[]][]) => {
    const history = createCodexHistoryPreview();
    for (const [origin, lines] of files) {
      await history.addFile(origin, splitLines(chunksOf(`${lines.join("\n")}\n`), 4096));
    }
    return [...history.quotaRows()].map((row) => row.planType ?? null);
  };

  test("a copy that carries the plan enriches an identical copy that lacks it, either order", async () => {
    const bare = [meta(ACCOUNT_A), withPlan(undefined)];
    const known = [meta(ACCOUNT_A), withPlan("pro")];
    expect(
      await plansFor([
        ["active", bare],
        ["archived", known],
      ])
    ).toEqual(["pro"]);
    expect(
      await plansFor([
        ["active", known],
        ["archived", bare],
      ])
    ).toEqual(["pro"]);
  });

  test("copies naming two different plans leave the event's plan unknown, either order", async () => {
    const plus = [meta(ACCOUNT_A), withPlan("plus")];
    const pro = [meta(ACCOUNT_A), withPlan("pro")];
    expect(
      await plansFor([
        ["active", plus],
        ["archived", pro],
      ])
    ).toEqual([null]);
    expect(
      await plansFor([
        ["active", pro],
        ["archived", plus],
      ])
    ).toEqual([null]);
  });

  test("a plan outside the allowlist stays unknown", async () => {
    expect(await plansFor([["active", [meta(ACCOUNT_A), withPlan("platinum-ultra")]]])).toEqual([
      null,
    ]);
  });

  test("a plan survives a later bare copy in a third file, whatever the order", async () => {
    const bare = [meta(ACCOUNT_A), withPlan(undefined)];
    const known = [meta(ACCOUNT_A), withPlan("pro")];
    const orders: [CodexOrigin, string[]][][] = [
      [
        ["active", bare],
        ["archived", known],
        ["archived", bare],
      ],
      [
        ["active", known],
        ["archived", bare],
        ["archived", bare],
      ],
      [
        ["active", bare],
        ["archived", bare],
        ["archived", known],
      ],
    ];
    for (const files of orders) expect(await plansFor(files)).toEqual(["pro"]);
  });

  test("a conflict between two plans is not undone by a third copy naming one of them", async () => {
    const plus = [meta(ACCOUNT_A), withPlan("plus")];
    const pro = [meta(ACCOUNT_A), withPlan("pro")];
    expect(
      await plansFor([
        ["active", plus],
        ["archived", pro],
        ["archived", pro],
      ])
    ).toEqual([null]);
  });

  test("events without any plan report no plan", async () => {
    const bare = [meta(ACCOUNT_A), withPlan(undefined)];
    expect(
      await plansFor([
        ["active", bare],
        ["archived", bare],
      ])
    ).toEqual([null]);
  });
});

describe("Codex history preview across verified files", () => {
  test("iterates the first file's events before earlier and later arrivals in the next file", async () => {
    const first = [meta(ACCOUNT_A, true, SESSION_1), tokenCount(T2, 6)];
    const second = [meta(ACCOUNT_A, true, SESSION_1), tokenCount(T1, 5), tokenCount(T3, 7)];
    const files: FileSpec[] = [
      ["active", first],
      ["archived", second],
    ];
    const history = createCodexHistoryPreview();
    for (const [origin, lines] of files) {
      await history.addFile(origin, splitLines(chunksOf(`${lines.join("\n")}\n`), 4096));
    }
    const report = history.report();
    expect(report.acceptedEvents).toBe(3);
    expect(report.duplicates.total).toBe(0);
    expect([...history.quotaRows()].map((row) => row.observedAt)).toEqual(
      [T2, T1, T3].map((at) => Date.parse(at))
    );
  });

  test("a later file displaces the earlier file's latest events at the cap and counts them", async () => {
    const first = [meta(ACCOUNT_A, true, SESSION_1), tokenCount(T2, 6), tokenCount(T3, 7)];
    const second = [meta(ACCOUNT_A, true, SESSION_1), tokenCount(T1, 5)];
    const forward = await preview(
      [
        ["active", first],
        ["archived", second],
      ],
      2
    );
    expect(forward.acceptedEvents).toBe(2);
    expect(forward.excludedOverLimit).toBe(1);
    expect(forward.series[0]?.firstObservedAt).toBe(T1);
    expect(forward.series[0]?.lastObservedAt).toBe(T2);
    const reversed = await preview(
      [
        ["archived", second],
        ["active", first],
      ],
      2
    );
    expect(reversed).toEqual(forward);
  });

  test("a file over the cap on its own still reports what it excluded when merged later", async () => {
    const first = [meta(ACCOUNT_A, true, SESSION_1), tokenCount(T1, 5)];
    const second = [
      meta(ACCOUNT_A, true, SESSION_1),
      tokenCount(T2, 6),
      tokenCount(T3, 7),
      tokenCount(T3, 7),
    ];
    const report = await preview(
      [
        ["active", first],
        ["archived", second],
      ],
      1
    );
    expect(report.acceptedEvents).toBe(1);
    expect(report.excludedOverLimit).toBe(3);
  });

  test("quarantined files do not seed the held events a later file merges into", async () => {
    const anonymous = [meta(null), tokenCount(T1, 5)];
    const verified = [meta(ACCOUNT_A, true, SESSION_1), tokenCount(T1, 5)];
    const report = await preview([
      ["active", anonymous],
      ["archived", verified],
    ]);
    expect(report.acceptedEvents).toBe(1);
    expect(report.quarantined[MISSING_IDENTITY]).toBe(1);
    expect(report.duplicates.total).toBe(0);
  });
});

test("the last representable instant counts toward consumption", () => {
  const last = 8_640_000_000_000_000;
  const slices = [last - 1, last, last + 1].map((timestampUnixMs) => ({
    ...slice(0, 1, 0),
    timestampUnixMs,
  }));
  expect(previewClaudeCost(claudeReport(header(slices)))).toMatchObject({
    kind: "preview",
    report: { slices: 2, malformedSlices: 1, lastAt: new Date(last).toISOString() },
  });
});
