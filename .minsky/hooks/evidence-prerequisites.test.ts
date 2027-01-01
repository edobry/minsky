import { describe, expect, test } from "bun:test";
import { verifyIntegration } from "./branch-freshness-integration";
import { parseTranscriptRecords } from "./transcript";
import {
  buildDenialReason,
  codexSpecReads,
  DISPATCH_TOOL,
  SESSION_START_TOOL,
  STATUS_SET_TOOL,
  specWasSurfaced,
  specReadStatus,
} from "./check-task-spec-read";
import { checkExecutionEvidence, type PrFile } from "./require-execution-evidence-before-merge";

const ALL_CHECKS = "every original check";
const readCode = "[READY_SPEC_READ]";
const taskId = "mt#142";
const parts = ["## Summary\n", "Read ", "every ", "page ", "in ", "order."];
const spec = parts.join("");
const digest = new Bun.CryptoHasher("sha256").update(spec).digest("hex");
const read = (page: number) =>
  `text((await tools.mcp__minsky__tasks_spec_get({taskId:"mt#142",page:${page}})).content[0].text)`;

function record(
  number: number,
  input = read(number),
  sha256 = digest,
  overrides: Record<string, unknown> = {}
) {
  const call_id = `read-${number}`;
  const page = { number, total: parts.length, sha256 };
  const result = { success: true, taskId, task: { id: taskId }, content: parts[number - 1], page };
  const item = (payload: Record<string, unknown>) => ({ type: "response_item", payload });
  return [
    item({ type: "custom_tool_call", name: "exec", status: "completed", call_id, input }),
    item({
      type: "custom_tool_call_output",
      call_id,
      output: [
        { type: "input_text", text: "Script completed\nOutput:\n" },
        { type: "input_text", text: JSON.stringify({ ...result, ...overrides }) },
      ],
    }),
  ];
}

describe("evidence prerequisites stay separate from permission", () => {
  test("six literal pages count only for their own task and coherent revision", () => {
    const pages = parts.map((_, index) => record(index + 1));
    const later = pages.slice(1).flat();
    expect(codexSpecReads(pages.flat())).toEqual([{ id: "mt142", content: spec }]);
    expect(specWasSurfaced(pages.flat(), "mt143")).toBe(false);
    for (const first of [
      [],
      record(1, `${read(1)}\n${read(2)}`),
      record(1, `// @exec: {}\n${read(1)}`),
      record(1, read(1), "0".repeat(64)),
    ]) {
      expect(codexSpecReads([...first, ...later])).toEqual([]);
    }
  });

  test("a missing transcript cannot be classified as a missing prerequisite", () => {
    const check = (lines: Parameters<typeof codexSpecReads>[0]) =>
      specReadStatus("fictional", undefined, "mt142", () => ({ lines, complete: true }));
    expect(check([])).toBe("unknown");
    expect(check(record(1))).toBe("missing");
    expect(check(parts.flatMap((_, index) => record(index + 1)))).toBe("verified");
  });

  test("candidate discovery distinguishes an absent directory from failed enumeration", () => {
    const seen = record(1);
    const positive = parts.flatMap((_, index) => record(index + 1));
    const status = (lines: typeof seen, code: string) =>
      specReadStatus(
        "fictional.jsonl",
        undefined,
        "mt142",
        () => ({ lines, complete: true }),
        () => {
          throw Object.assign(new Error("listing unavailable"), { code });
        }
      );
    expect(status(seen, "ENOENT")).toBe("missing");
    expect(status(seen, "EACCES")).toBe("unknown");
    expect(status(seen, "EIO")).toBe("unknown");
    expect(status(positive, "EIO")).toBe("verified");
  });

  test("a pending or ambiguous result is unknown only for the task it could prove", () => {
    const full = parts.flatMap((_, index) => record(index + 1));
    const prefix = full.slice(0, -2);
    const last = full.slice(-2);
    const check = (lines: typeof full) =>
      specReadStatus("fictional", undefined, "mt142", () => ({ lines, complete: true }));
    expect(check(prefix)).toBe("missing");
    expect(check(full.slice(0, -1))).toBe("unknown");
    expect(check([...full, ...last.slice(1)])).toBe("unknown");
    expect(check([...prefix, ...record(6, read(6).replace("mt#142", "mt#143")).slice(0, 1)])).toBe(
      "missing"
    );
    expect(check([...full, ...record(7).slice(0, 1)])).toBe("verified");
  });

  test("only a coherent prefix can establish a missing page", () => {
    const check = (lines: ReturnType<typeof record>) =>
      specReadStatus("fictional", undefined, "mt142", () => ({ lines, complete: true }));
    const first = record(1);
    const page = { number: 1, total: parts.length, sha256: digest };
    const bad = (metadata: unknown) => record(1, read(1), digest, { page: metadata });
    const full = parts.flatMap((_, i) => record(i + 1));
    expect(check(full.slice(0, -2))).toBe("missing");
    expect(check(full)).toBe("verified");
    for (const lines of [
      bad(undefined),
      bad(null),
      bad({ ...page, number: 2 }),
      bad({ ...page, total: 0 }),
      bad({ ...page, total: 1.5 }),
      bad({ ...page, sha256: "short" }),
      [...first, ...record(2, read(2), digest, { page: { ...page, number: 2, total: 7 } })],
      [...first, ...record(2, read(2), "0".repeat(64))],
      [...first, ...record(3)],
      parts.flatMap((_, i) => record(i + 1, read(i + 1), "0".repeat(64))),
      record(1, read(1).replace(",page:1", "")),
    ]) {
      const decision = check(lines);
      expect(decision).toBe("unknown");
      if (decision === "verified") throw new Error("Invalid evidence was accepted");
      expect(buildDenialReason(STATUS_SET_TOOL, taskId, decision)).not.toContain(readCode);
    }
  });

  test("a partial JSONL record cannot certify absence or erase a positive read", () => {
    const lines = parts.flatMap((_, index) => record(index + 1)).map((r) => JSON.stringify(r));
    const partial = lines.slice(0, -1).join("\n");
    const status = (raw: string) =>
      specReadStatus("fictional", undefined, "mt142", () => parseTranscriptRecords(raw));
    // Five complete pairs establish a genuinely absent sixth page. An unmatched call does not.
    expect(status(lines.slice(0, -2).join("\n"))).toBe("missing");
    expect(status(partial)).toBe("unknown");
    for (const bad of ['{"truncated":', "null", "[1]", '"bad"']) {
      const result = status(`${partial}\n${bad}`);
      expect(result).toBe("unknown");
      if (result === "verified") throw new Error("Incomplete input unexpectedly verified");
      expect(buildDenialReason(STATUS_SET_TOOL, taskId, result)).not.toContain(readCode);
      expect(status(`${bad}\n${lines.join("\n")}`)).toBe("verified");
    }
  });

  test("an inconclusive pre-commit check stays blocked and needs no evidence code", () => {
    const proof = verifyIntegration(
      {
        repoDir: "/fixture",
        result: {
          currentBranch: "task/correction",
          branchRef: "origin/task/correction",
          mainRef: "origin/main",
          comparisonRan: true,
          blocked: true,
          aheadCount: 2,
          aheadSubjects: [],
          reason: "overlap",
          overlap: { overlaps: true, sharedFiles: ["guide.md"] },
        },
        refreshed: true,
        checkedPush: true,
        gitTimeout: 1000,
        fetchTimeout: 1000,
        deadline: Number.MAX_SAFE_INTEGER,
        remember: () => {
          throw new Error("A failed verification must not record a fresh base");
        },
      },
      () => ({ exitCode: 1, stdout: "", stderr: "lookup failed" })
    );
    expect(proof.verified).toBe(false);
    if (proof.verified) throw new Error("Expected an inconclusive branch check");
    expect(proof.reason).toContain("could not be verified");
    expect(proof.reason).not.toMatch(/READY_SPEC_READ|MERGE_EVIDENCE/);
  });

  test("only a known missing READY read has the corrective code", () => {
    const reason = buildDenialReason(STATUS_SET_TOOL, taskId, "missing");
    expect(reason).toStartWith(readCode);
    expect(reason).toContain(read(1));
    expect(reason).toContain("current");
    expect(reason).toContain(ALL_CHECKS);
    expect(reason).toContain("unchanged scope");
    expect(reason).not.toContain("one-recheck");
    expect(reason).not.toContain("Then re-attempt.");
    for (const other of [
      buildDenialReason(SESSION_START_TOOL, taskId, "missing"),
      buildDenialReason(DISPATCH_TOOL, taskId, "missing"),
      buildDenialReason(STATUS_SET_TOOL, undefined, "missing"),
      buildDenialReason(STATUS_SET_TOOL, taskId, "unknown"),
      buildDenialReason("permission-denied", taskId, "missing"),
    ]) {
      expect(other).not.toContain(readCode);
      expect(other).not.toContain("Then re-attempt.");
    }
  });

  test("a missing binding read is repairable but a dispatch may already have effects", () => {
    const bind = buildDenialReason(SESSION_START_TOOL, taskId, "missing");
    expect(bind).toContain(ALL_CHECKS);
    expect(bind).toContain("nothing was written");
    expect(bind).toContain("no other effect");
    expect(bind).toContain("An override requires separate permission");
    for (const unresolved of [
      buildDenialReason(DISPATCH_TOOL, taskId, "missing"),
      buildDenialReason(STATUS_SET_TOOL, taskId, "unknown"),
      buildDenialReason(STATUS_SET_TOOL, undefined, "missing"),
    ]) {
      expect(unresolved).toContain("Reconcile");
      expect(unresolved).not.toContain("retry without asking");
    }
  });

  test("the same passing output needs a marker, also after replacement", () => {
    const files: PrFile[] = ["first", "second"].map((name) => ({
      filename: `tests/${name}.test.ts`,
      status: "added",
    }));
    const result = "bun test first second existing\n30 pass, 0 fail across 3 files";
    const check = (body: string, title = "Verify task reads") =>
      checkExecutionEvidence(files, title, body);
    const blocked = check(`## Testing\n${result}`);
    expect(blocked.blocked).toBe(true);
    expect(blocked.newTestFiles).toHaveLength(2);
    expect(blocked.reasonCode).toBe("MERGE_EVIDENCE");
    expect(blocked.reason).toStartWith("[MERGE_EVIDENCE]");
    expect(blocked.reason).toContain("permission");
    expect(blocked.reason).toContain("unchanged scope");
    expect(blocked.reason).toContain(ALL_CHECKS);
    expect(blocked.reason).toContain("separate");
    expect(blocked.reason).not.toContain("at most one ordinary recheck");
    const corrected = check(`## Execution evidence\n${result}`);
    expect(corrected.blocked).toBe(false);
    expect(corrected.reasonCode).toBeUndefined();
    expect(check(`## Testing\n${result}`)).toEqual(blocked);
    const bypass = check("", "[unverified-tests] Verify task reads");
    expect(bypass.bypassDetected).toBe(true);
    expect(bypass.reasonCode).toBeUndefined();
  });
});
