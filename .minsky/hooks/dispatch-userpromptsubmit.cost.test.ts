// Dispatch cost is a read boundary. Count calls rather than asserting a wall-clock threshold.
/* eslint-disable custom/no-real-fs-in-tests -- the block and tail readers are tested at exact byte offsets of a file in an isolated mkdtemp dir; a mock fs would test the mock. Precedent: agent-launch-join.test.ts. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MAX_DEDUPE_READ_BYTES } from "./transcript";
import { describe, expect, test } from "bun:test";
import {
  computeGuardHealthSummary,
  type GuardHealthEvent,
  type GuardInvocation,
} from "./guard-health";
import {
  PROMPT_TAIL_BYTES,
  promptEscalation,
  readPromptDecisionTail,
  readPromptDecisions,
} from "./guard-health-escalation-detector";

const now = new Date("2026-12-30T01:30:00Z");
const decisionAt = now.toISOString();
const failureAt = new Date(now.getTime() - 1_000).toISOString();
const guardName = "example";
const event = "PreToolUse";
const decided = {
  guardName,
  timestamp: decisionAt,
  event,
  guardOutcome: "decided",
  decision: "allow",
  durationMs: 1,
};
const line = JSON.stringify(decided);

function failures(name = guardName, timestamp = failureAt): GuardHealthEvent[] {
  return Array.from({ length: 3 }, () => ({
    guardName: name,
    timestamp,
    event,
    kind: "error",
    message: "failure",
  }));
}

function measure(
  events: GuardHealthEvent[],
  tail: string | undefined | ((bytes: number) => string | undefined),
  full: GuardInvocation[] = []
) {
  const reads: string[] = [];
  const summary = promptEscalation(events, now, {
    recent: (bytes) => {
      reads.push("recent");
      return typeof tail === "function" ? tail(bytes) : tail;
    },
    all: () => {
      reads.push("all");
      return full;
    },
  });
  return { reads, critical: summary?.criticalGuards ?? [], summary };
}

describe("prompt escalation reads only what a possible warning needs", () => {
  test("empty, below-threshold and aged out failures need no decision history", () => {
    for (const events of [[], failures().slice(1), failures(guardName, "2026-12-26T01:00:00Z")]) {
      expect(measure(events, undefined)).toEqual({ reads: [], critical: [], summary: null });
    }
  });

  test("a validated newer decision for each guard discharges all candidates", () => {
    const rows = [line, JSON.stringify({ ...decided, guardName: "other", decision: "deny" })];
    const result = measure([...failures(), ...failures("other")], `\n${rows.join("\n")}\n`);
    expect(result.reads).toEqual(["recent"]);
    expect(result.summary).toBeNull();
  });

  test("incomplete rows and nondecisions never certify recovery", () => {
    const invalid = [
      undefined,
      "",
      `${line}\n`,
      `\n${line}`,
      "\n{\n",
      ...[
        { guardOutcome: "crashed" },
        { guardOutcome: "deadline-skipped" },
        { guardOutcome: undefined },
        { guardName: "other" },
        { decision: "invalid" },
        { durationMs: undefined },
        { timestamp: failureAt },
        { timestamp: "bad" },
      ].map((fields) => `\n${JSON.stringify({ ...decided, ...fields })}\n`),
    ];
    for (const tail of invalid) {
      const result = measure(failures(), tail);
      expect(result.reads).toEqual(["recent", "recent", "all"]);
      expect(result.critical).toEqual([guardName]);
    }
  });

  test("partial proof still brings in the complete history, including earlier recoveries", () => {
    const events = [...failures(), ...failures("other")];
    const all = [decided, { guardName: "other", timestamp: "2026-12-30T01:25:00Z" }];
    const result = measure(events, `\n${line}\n`, all);
    expect(result.reads).toEqual(["recent", "recent", "all"]);
    expect(result.summary).toEqual(computeGuardHealthSummary(events, now, all));
    expect(result.critical).toEqual(["other"]);
    expect(
      measure(events, undefined, [...all, { guardName: "other", timestamp: decisionAt }]).critical
    ).toEqual([]);
  });

  test("a recovery just outside the first block is proved without the complete history", () => {
    // A guard that runs rarely can have its last clean decision a few thousand rows back.
    const result = measure(failures(), (bytes) =>
      bytes > PROMPT_TAIL_BYTES[0] ? `\n${line}\n` : "\n"
    );
    expect(result).toEqual({ reads: ["recent", "recent"], critical: [], summary: null });
  });

  test("the complete history is searched only for guards that could be critical", () => {
    const searched: string[] = [];
    const once = failures("failed-once").slice(2);
    const summary = promptEscalation([...once, ...failures()], now, {
      recent: () => undefined,
      all: (events) => {
        searched.push(...new Set(events.map((entry) => entry.guardName)));
        return [];
      },
    });
    expect(searched).toEqual([guardName]);
    expect(summary).toEqual(computeGuardHealthSummary([...once, ...failures()], now));
  });

  test("fallback keeps one latest validated decision per affected guard across read boundaries", () => {
    const dir = mkdtempSync(join(tmpdir(), "prompt-decisions-"));
    const file = join(dir, "synthetic.jsonl");
    const newer = { ...decided, guardName: "café", decision: "deny" };
    const second = JSON.stringify(newer);
    // Split the two-byte é across the first read boundary.
    const prefix = Buffer.byteLength(`${line}\n${second.slice(0, second.indexOf("é"))}`);
    const pad = " ".repeat(DEFAULT_MAX_DEDUPE_READ_BYTES - prefix - 1);
    const raw = [
      pad + line,
      second,
      "{",
      JSON.stringify({ ...newer, timestamp: "invalid" }),
      JSON.stringify({ ...newer, timestamp: failureAt }),
      JSON.stringify({ ...decided, guardName: "unaffected" }),
      JSON.stringify({ ...decided, guardName: "broken", guardOutcome: "crashed" }),
      JSON.stringify({ ...decided, guardName: "broken", durationMs: undefined }),
      JSON.stringify({ ...decided, guardName: "last" }),
    ].join("\n");
    const events = [...failures(), ...failures("café"), ...failures("broken"), ...failures("last")];
    try {
      expect(readPromptDecisions(events, file)).toEqual([]);
      writeFileSync(file, raw);
      const found = readPromptDecisions(events, file);
      expect(found).toHaveLength(3);
      const summary = computeGuardHealthSummary(events, now, found);
      expect(summary.criticalGuards).toEqual(["broken"]);
      expect(summary.byGuard["café"]?.lastCleanRunAt).toBe(decisionAt);
      expect(summary.byGuard["broken"]?.liveness).toBe("dormant");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("oversize rows cannot clear a warning or hide the following valid decision", () => {
    const dir = mkdtempSync(join(tmpdir(), "prompt-long-row-"));
    const file = join(dir, "synthetic.jsonl");
    const atLimit = line.padStart(DEFAULT_MAX_DEDUPE_READ_BYTES);
    const next = JSON.stringify({ ...decided, guardName: "next" });
    const affected = [...failures(), ...failures("next")];
    try {
      writeFileSync(file, `${atLimit}\n`);
      expect(readPromptDecisions(affected, file)).toHaveLength(1);

      // A suffix that looks valid after a long malformed row is still part of that row.
      const garbage = "x".repeat(3 * DEFAULT_MAX_DEDUPE_READ_BYTES);
      writeFileSync(file, [` ${atLimit}`, garbage + line, next, garbage + line].join("\n"));
      const found = readPromptDecisions(affected, file);
      const summary = computeGuardHealthSummary(affected, now, found);
      expect(summary.criticalGuards).toEqual([guardName]);
      expect(summary.byGuard.next?.lastCleanRunAt).toBe(decisionAt);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the recent recovery proof reads only the final block, including on a short log", () => {
    const dir = mkdtempSync(join(tmpdir(), "prompt-tail-"));
    const file = join(dir, "synthetic.jsonl");
    try {
      expect(readPromptDecisionTail(DEFAULT_MAX_DEDUPE_READ_BYTES, file)).toBeUndefined();
      writeFileSync(file, line);
      expect(readPromptDecisionTail(DEFAULT_MAX_DEDUPE_READ_BYTES, file)).toBe(line);
      const suffix = `\n${line}\n`;
      writeFileSync(file, "x".repeat(DEFAULT_MAX_DEDUPE_READ_BYTES) + suffix);
      const tail = readPromptDecisionTail(DEFAULT_MAX_DEDUPE_READ_BYTES, file);
      expect(tail).toHaveLength(DEFAULT_MAX_DEDUPE_READ_BYTES);
      expect(measure(failures(), tail).reads).toEqual(["recent"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
