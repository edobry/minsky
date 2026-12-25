import { describe, expect, test } from "bun:test";
import {
  buildMissedFaultRows,
  serializeMissedFaults,
  type CorpusInputs,
  type SampledFinding,
} from "./build-missed-faults-corpus";

const commit = "b".repeat(40);
const source = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join("\n");

function finding(id: number): SampledFinding {
  return {
    id,
    pr: id + 100,
    merge: commit,
    model: "model-a",
    file: "src/a.ts",
    line: 150,
    lineEnd: null,
    summary: "s",
    details: "d",
  };
}

function check(id: number, verdict: string | null = "REAL-SERIOUS") {
  return { id, pr: id + 100, verdict, kind: "logic", at: "2026-01-02T03:04:05.000Z" };
}

function inputs(overrides: Partial<CorpusInputs> = {}): CorpusInputs {
  return {
    findings: [finding(2), finding(1)],
    readCheck: (id, variant) => (variant === "full" ? check(id) : undefined),
    readFileAt: () => source,
    ...overrides,
  };
}

describe("buildMissedFaultRows", () => {
  test("orders rows by case number and gives the same bytes for any input order", () => {
    const rows = buildMissedFaultRows(inputs());
    expect(rows.map((r) => r.id)).toEqual(["pr-101-mf001", "pr-102-mf002"]);
    const reordered = buildMissedFaultRows(inputs({ findings: [finding(1), finding(2)] }));
    expect(serializeMissedFaults(reordered)).toBe(serializeMissedFaults(rows));
  });

  test("takes 80 lines each way around the finding's line", () => {
    const lines = buildMissedFaultRows(inputs())[0]?.codeContextWindow.split("\n");
    expect(lines).toHaveLength(161);
    expect(lines?.[0]).toBe("line 70");
    expect(lines?.at(-1)).toBe("line 230");
  });

  test("records the second check's verdict when there is one", () => {
    const rows = buildMissedFaultRows(
      inputs({
        readCheck: (id, variant) => check(id, variant === "full" ? "REAL-MINOR" : "FALSE"),
      })
    );
    expect(rows[0]?.check.verdict).toBe("REAL-MINOR");
    expect(rows[0]?.check.claimOnlyVerdict).toBe("FALSE");
  });

  test("names the case that has no check", () => {
    expect(() => buildMissedFaultRows(inputs({ readCheck: () => undefined }))).toThrow(
      "case 1 (pull request 101): no check"
    );
  });

  test("names the case with a verdict it does not know", () => {
    for (const verdict of ["REAL", null]) {
      expect(() => buildMissedFaultRows(inputs({ readCheck: (id) => check(id, verdict) }))).toThrow(
        "case 1 (pull request 101), full check: unknown verdict"
      );
    }
  });

  test("refuses a check record that belongs to another case", () => {
    expect(() => buildMissedFaultRows(inputs({ readCheck: () => check(9) }))).toThrow(
      "case 1 (pull request 101), full check: the record belongs to case 9"
    );
  });

  test("names the case whose file or line is not at the merge commit", () => {
    expect(() => buildMissedFaultRows(inputs({ readFileAt: () => undefined }))).toThrow(
      `case 1 (pull request 101): src/a.ts does not exist at ${commit}`
    );
    expect(() => buildMissedFaultRows(inputs({ readFileAt: () => "one line" }))).toThrow(
      "case 1 (pull request 101): src/a.ts has no line 150"
    );
  });
});
