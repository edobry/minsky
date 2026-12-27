/* eslint-disable custom/no-real-fs-in-tests -- the subject is the committed corpus file itself */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  loadMissedFaults,
  validateMissedFaultRow,
  type MissedFaultRow,
  type MissedFaultVerdict,
} from "./missed-faults-corpus";

const committed = readFileSync(
  join(import.meta.dir, "..", "eval", "corpus", "missed-faults-v1.jsonl"),
  "utf8"
);

const row: MissedFaultRow = {
  id: "pr-7-mf001",
  corpusVersion: "v1",
  source: "fresh-review-checked",
  prNumber: 7,
  mergeCommit: "a".repeat(40),
  firstReviewModel: "model-a",
  finding: { file: "src/a.ts", line: 3, lineEnd: null, summary: "s", details: "d" },
  check: {
    verdict: "REAL-MINOR",
    kind: "logic",
    checkedAt: "2026-01-02T03:04:05.000Z",
    claimOnlyVerdict: null,
  },
  codeContextWindow: "const a = 1;",
};

function errorFor(value: unknown): string {
  const result = validateMissedFaultRow(value);
  return result.ok ? "" : result.error;
}

describe("the committed missed-faults corpus", () => {
  const rows = loadMissedFaults(committed);
  const count = (verdict: MissedFaultVerdict) =>
    rows.filter((r) => r.check.verdict === verdict).length;

  test("holds 100 rows with the checked verdict counts", () => {
    expect(rows).toHaveLength(100);
    expect(count("REAL-SERIOUS")).toBe(30);
    expect(count("REAL-MINOR")).toBe(63);
    expect(count("FALSE")).toBe(3);
    expect(count("UNDECIDED")).toBe(2);
    expect(count("PRE-EXISTING")).toBe(2);
  });

  test("has 30 second checks, 29 with the same verdict", () => {
    const second = rows.filter((r) => r.check.claimOnlyVerdict !== null);
    expect(second).toHaveLength(30);
    expect(second.filter((r) => r.check.claimOnlyVerdict === r.check.verdict)).toHaveLength(29);
  });

  test("is half and half between the two first-review models", () => {
    const by = (model: string) => rows.filter((r) => r.firstReviewModel === model).length;
    expect(by("gpt-6.2-sol")).toBe(50);
    expect(by("gpt-6.1-terra")).toBe(50);
  });
});

describe("validateMissedFaultRow", () => {
  test("accepts a complete row", () => {
    expect(validateMissedFaultRow(row)).toEqual({ ok: true, row });
  });

  test("refuses a missing field and names the row and the field", () => {
    const { mergeCommit: _omitted, ...missing } = row;
    expect(errorFor(missing)).toContain("row pr-7-mf001: mergeCommit");
    const { lineEnd: _end, ...finding } = row.finding;
    expect(errorFor({ ...row, finding })).toContain("row pr-7-mf001: finding.lineEnd");
  });

  test("refuses an unknown verdict in either check", () => {
    const first = { ...row, check: { ...row.check, verdict: "REAL" } };
    expect(errorFor(first)).toContain("row pr-7-mf001: check.verdict");
    const second = { ...row, check: { ...row.check, claimOnlyVerdict: "MAYBE" } };
    expect(errorFor(second)).toContain("row pr-7-mf001: check.claimOnlyVerdict");
  });

  test("refuses a field the shape does not have", () => {
    expect(errorFor({ ...row, note: "x" })).toContain("row pr-7-mf001");
  });
});

describe("loadMissedFaults", () => {
  const line = JSON.stringify(row);

  test("refuses the whole file for one bad row", () => {
    const bad = JSON.stringify({ ...row, id: "pr-8-mf002", prNumber: "8" });
    expect(() => loadMissedFaults(`${line}\n${bad}\n`)).toThrow(/line 2: row pr-8-mf002: prNumber/);
  });

  test("refuses a repeated id and a line that is not JSON", () => {
    expect(() => loadMissedFaults(`${line}\n${line}\n`)).toThrow(/repeated id pr-7-mf001/);
    expect(() => loadMissedFaults("{\n")).toThrow(/line 1: not valid JSON/);
  });
});
