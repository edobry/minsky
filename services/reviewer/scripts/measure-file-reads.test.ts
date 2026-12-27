import { expect, test } from "bun:test";
import { clock } from "@minsky/shared/test-support/fake-clock";
import { TimeoutError } from "../src/with-timeout";
import { executeFileTool } from "../src/providers";
import type { ReadFileResult, ReviewerToolContext } from "../src/tools";
import { measureAttempt, offlineExample } from "./measure-file-reads";

const file = "sample.ts";
const toolName = "read_file";
const complete = { kind: "text", content: "one\ntwo\nthree", truncated: false } as const;

test("keeps the real tool envelope and classifies by successful path, independent of offset", async () => {
  let reads = 0;
  const original: ReviewerToolContext = {
    readFile: async () => {
      reads++;
      return complete;
    },
    listDirectory: async () => [],
  };
  const attempt = measureAttempt(original.readFile);
  const measured = { ...original, readFile: attempt.readFile };
  const run = (tools: ReviewerToolContext, path: string, offset: number) =>
    executeFileTool(tools, toolName, { path, offset }, 10000);
  for (const [path, offset] of [
    [file, 2],
    ["./sample.ts", 1],
  ] as const) {
    expect(await run(measured, path, offset)).toBe(await run(original, path, offset));
  }
  expect(reads).toBe(4);
  expect(attempt.report().first.count).toBe(1);
  expect(attempt.report().repeat.count).toBe(1);
});

test("an observed idle attempt has zero calls and fresh attempts share no identity", async () => {
  const read = async () => complete;
  const first = measureAttempt(read);
  await first.readFile(file);
  const next = measureAttempt(read);
  expect(next.report().calls).toBe(0);
  await next.readFile(file);
  expect(next.report().first.count).toBe(1);
  expect(next.report().repeat.count).toBe(0);
});

test("does not mark partial, binary, missing or failed results as reusable", async () => {
  const values: Array<ReadFileResult | null> = [
    { ...complete, truncated: true },
    { kind: "binary", size: 4, truncated: false },
    null,
    complete,
  ];
  const error = new Error("private failure");
  const attempt = measureAttempt(async () => {
    const value = values.shift();
    if (value === undefined) throw error;
    return value;
  });
  for (let i = 0; i < 4; i++) await attempt.readFile(file);
  await expect(attempt.readFile(file)).rejects.toBe(error);
  const report = attempt.report();
  for (const key of ["partial", "binary", "missing", "failed", "first"] as const) {
    expect(report[key].count).toBe(1);
  }
  expect(report.repeat.count).toBe(0);
  for (const value of [file, complete.content, error.message]) {
    expect(JSON.stringify(report)).not.toContain(value);
  }
});

test("forwards aborts unchanged and distinguishes cancellation from failure", async () => {
  const controller = new AbortController();
  const attempt = measureAttempt(async (_, signal) => {
    expect(signal).toBe(controller.signal);
    controller.abort();
    signal?.throwIfAborted();
    return complete;
  });
  await expect(attempt.readFile(file, controller.signal)).rejects.toBe(controller.signal.reason);
  expect(attempt.report().cancelled.count).toBe(1);
  expect(attempt.report().failed.count).toBe(0);
});

test("isolates concurrent reads and counts overlapping repeat time only once", async () => {
  let now = 0;
  const pending: Array<() => void> = [];
  const attempt = measureAttempt(
    () => new Promise((resolve) => pending.push(() => resolve(complete))),
    () => now
  );
  const finish = async (at: number, call: Promise<unknown>) => {
    now = at;
    const resolve = pending.shift();
    if (!resolve) throw new Error("No pending fixture read");
    resolve();
    await call;
  };
  const a = attempt.readFile(file);
  const duplicate = attempt.readFile(file);
  const b = attempt.readFile("second.ts");
  expect(attempt.report().pending).toBe(3);
  await finish(1, a);
  await finish(2, duplicate);
  await finish(3, b);
  const again = attempt.readFile(file);
  now = 5;
  const also = attempt.readFile("second.ts");
  await finish(10, again);
  await finish(13, also);
  expect(attempt.report()).toMatchObject({
    pending: 0,
    concurrent: { count: 1, ms: 2 },
    first: { count: 2, ms: 4 },
    repeat: { count: 2, ms: 15 },
    repeatUnionMs: 10,
  });
});

test("the first complete result establishes a baseline even when the older request fails", async () => {
  let rejectFirst: (reason: Error) => void = () => {
    throw new Error("No first request");
  };
  let calls = 0;
  const attempt = measureAttempt(async () => {
    if (calls++ === 0)
      return new Promise<never>((_, reject) => {
        rejectFirst = reject;
      });
    return complete;
  });
  const first = attempt.readFile(file);
  await attempt.readFile(file);
  const failure = new Error("read failed");
  rejectFirst(failure);
  await expect(first).rejects.toBe(failure);
  await attempt.readFile(file);
  expect(attempt.report()).toMatchObject({
    overlappingStarts: 1,
    failed: { count: 1 },
    first: { count: 1 },
    repeat: { count: 1 },
  });
});

function invokeTool(readFile: ReviewerToolContext["readFile"]) {
  return executeFileTool({ readFile, listDirectory: async () => [] }, toolName, { path: file }, 20);
}

test("the tool returns identical missing, binary and partial envelopes and propagates failures", async () => {
  const results: Array<ReadFileResult | null> = [
    null,
    { kind: "binary", size: 3, truncated: false },
    { ...complete, truncated: true },
  ];
  for (const result of results) {
    const read = async () => result;
    expect(await invokeTool(measureAttempt(read).readFile)).toBe(await invokeTool(read));
  }
  const failure = new Error("reader failed");
  const fail = async () => {
    throw failure;
  };
  await expect(invokeTool(fail)).rejects.toBe(failure);
  await expect(invokeTool(measureAttempt(fail).readFile)).rejects.toBe(failure);
});

test("the real tool timeout aborts the reader with or without measurement", async () => {
  clock.useFakeTimers();
  try {
    const signals: AbortSignal[] = [];
    const wait: ReviewerToolContext["readFile"] = async (_, signal) => {
      if (!signal) throw new Error("Missing signal");
      signals.push(signal);
      await new Promise<void>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      return complete;
    };
    const measured = measureAttempt(wait);
    for (const reader of [wait, measured.readFile]) {
      const result = invokeTool(reader);
      clock.advanceTimersByTime(20);
      await expect(result).rejects.toBeInstanceOf(TimeoutError);
    }
    expect(signals.map((s) => s.aborted)).toEqual([true, true]);
    expect(measured.report().cancelled.count).toBe(1);
    expect(measured.report().pending).toBe(0);
  } finally {
    clock.useRealTimers();
  }
});

test("reports the known offline fixture duration without estimating live savings", async () => {
  const times = [0, 11, 12, 19];
  const now = () => {
    const time = times.shift();
    if (time === undefined) throw new Error("Unexpected clock read");
    return time;
  };
  expect(await offlineExample(now)).toMatchObject({
    source: "offline-blob-fixture",
    bytes: 1440009,
    blobReads: 2,
    productionSavingsMs: null,
    measurement: {
      calls: 2,
      first: { count: 1, ms: 11 },
      repeat: { count: 1, ms: 7 },
      repeatUnionMs: 7,
    },
  });
});
