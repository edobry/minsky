import { describe, expect, test } from "bun:test";
import { report, readInput } from "./memory-budget";

const MIB = 1024 ** 2;
const limit = 8192 * MIB;
const growth = 414 * MIB;
const plan = {
  allocatableKiB: 28689608,
  dockerBytes: limit,
  maxBytes: limit,
  systemBytes: 1024 * MIB,
  increaseBytes: growth,
  complete: true,
  workloads: [
    { requestBytes: MIB, limitBytes: 3754 * MIB },
    { requestBytes: MIB, limitBytes: 3000 * MIB },
  ],
};

describe("offline node budget", () => {
  test("reports proven disagreement even without enough readings for headroom", () => {
    for (const missing of ["maxBytes", "dockerBytes", "allocatableKiB"]) {
      expect(report({ ...plan, maxBytes: limit - 1, [missing]: null })).toMatchObject({
        mismatch: true,
        ceilingBytes: null,
        remainingBytes: null,
        verdict: "unknown",
      });
    }
    expect(report({ ...plan, allocatableKiB: null }).mismatch).toBeNull();
    expect(report({ ...plan, allocatableKiB: limit / 1024 }).mismatch).toBe(false);
    expect(report({ dockerBytes: limit }).mismatch).toBeNull();
  });

  test("bounds a proposal by all three ceilings and never calls exact fit spare capacity", () => {
    expect(report(plan)).toMatchObject({
      ceilingBytes: limit,
      mismatch: true,
      remainingBytes: 0,
      verdict: "at-limit",
      knownRequestsBytes: 2 * MIB,
      knownLimitsBytes: 6754 * MIB,
    });
    expect(report({ ...plan, increaseBytes: growth + 1 }).verdict).toBe("over-limit");
    expect(report({ ...plan, increaseBytes: 0 }).remainingBytes).toBe(growth);
    for (const smaller of [
      { allocatableKiB: 7340032 },
      { dockerBytes: 7168 * MIB },
      { maxBytes: 7168 * MIB },
    ]) {
      expect(report({ ...plan, ...smaller })).toMatchObject({
        ceilingBytes: 7168 * MIB,
        verdict: "over-limit",
      });
    }
  });

  test("retains partial totals without treating missing limits as free space", () => {
    const workloads = [
      { requestBytes: 1024 * MIB, limitBytes: 2560 * MIB },
      { requestBytes: 512 * MIB, limitBytes: 1024 * MIB },
      { requestBytes: 100 * MIB, limitBytes: 170 * MIB },
      { requestBytes: 70 * MIB },
      ...Array.from({ length: 9 }, () => ({})),
    ];
    expect(report({ ...plan, workloads })).toMatchObject({
      unknownRequests: 9,
      unknownLimits: 10,
      knownLimitsBytes: 3754 * MIB,
      knownRequestsBytes: 1706 * MIB,
      verdict: "unknown",
      remainingBytes: null,
    });
  });

  test("rejects invalid bounds, arithmetic overflow and incomplete plans", () => {
    for (const value of [
      undefined,
      null,
      "max",
      0,
      -1,
      0.1,
      NaN,
      Infinity,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      for (const key of ["allocatableKiB", "dockerBytes", "maxBytes", "systemBytes"]) {
        expect(report({ ...plan, [key]: value }).remainingBytes).toBeNull();
      }
    }
    for (const change of [
      { complete: false },
      { workloads: [] },
      { increaseBytes: -1 },
      { workloads: [{ requestBytes: 2, limitBytes: 1 }] },
      { workloads: [null] },
      { increaseBytes: Number.MAX_SAFE_INTEGER },
      { allocatableKiB: Number.MAX_SAFE_INTEGER },
    ])
      expect(report({ ...plan, ...change }).verdict).toBe("unknown");
  });
});

const sample = {
  atMs: 100,
  node: "a".repeat(64),
  boot: "b".repeat(32),
  controller: "c".repeat(32),
  current: 8424538112,
  inactiveFile: 6017003520,
  pressureUs: 17,
  max: 20597,
  oom: 0,
  oomKill: 0,
  exitCode: 137,
};

describe("separate controller lifetimes", () => {
  test("retains measurements without adding cache or inferring kills from a limit contact or exit", () => {
    const result = report({ ...plan, after: sample });
    expect(result.before).toBeNull();
    expect(result.after).toMatchObject({
      current: sample.current,
      inactiveFile: sample.inactiveFile,
      pressureUs: 17,
      max: 20597,
      oom: 0,
      oomKill: 0,
      exitCode: 137,
    });
    expect(result.delta).toBeNull();
    expect(result.remainingBytes).toBe(0);
  });

  test("only compares ordered samples of the same controller without counter resets", () => {
    const after = { ...sample, atMs: 200, oom: 1, oomKill: 1 };
    const compare = (changes: object) =>
      report({ before: sample, after: { ...after, ...changes } });
    expect(compare({}).delta).toEqual({ max: 0, oom: 1, oomKill: 1, pressureUs: 0 });
    for (const change of [
      { atMs: 100 },
      { node: "d".repeat(64) },
      { boot: "d".repeat(32) },
      { controller: "d".repeat(32) },
      { controller: null },
      { max: 0 },
      { oom: null },
      { pressureUs: 1 },
    ])
      expect(compare(change).delta).toBeNull();
    expect(
      report({ before: after, after: { ...sample, atMs: 300, boot: undefined } }).before?.oomKill
    ).toBe(1);
  });

  test("does not echo identifiers, extra fields or malformed values", () => {
    const out = report({ ...plan, before: { ...sample, raw: "sensitive", exitCode: "sensitive" } });
    expect(JSON.stringify(out)).not.toContain("sensitive");
    expect(JSON.stringify(out)).not.toContain(sample.node);
    expect(out.before?.exitCode).toBeNull();
  });

  test("bounds the input stream even when a document spans chunks", async () => {
    async function* chunks(data: string[]) {
      for (const part of data) yield new TextEncoder().encode(part);
    }
    expect(await readInput(chunks(["{", "}"]))).toEqual({});
    await expect(readInput(chunks(["{", " ".repeat(65536)]))).rejects.toThrow("input");
    await expect(readInput(chunks(["sensitive"]))).rejects.toThrow(/^Invalid input$/);
  });
});
