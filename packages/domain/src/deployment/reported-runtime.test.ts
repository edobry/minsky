/** Tests for reading a service's self-reported runtime facts off a health body (mt#5483). */
import { describe, expect, test } from "bun:test";
import {
  NOTHING_REPORTED,
  readReportedRestartWait,
  readReportedRuntime,
  readReportedSchema,
} from "./reported-runtime";

describe("readReportedRuntime", () => {
  test("reads commit, startedAt, schema and pid", () => {
    expect(
      readReportedRuntime({
        status: "ok",
        commit: "c4773be4f98c00b5f1ec72522b0fa3254f2abdde",
        startedAt: "2026-12-19T22:55:47.398Z",
        schema: { state: "current", checkedAt: "2026-12-19T23:46:06.823Z" },
        pid: 4242,
      })
    ).toEqual({
      commit: "c4773be4f98c00b5f1ec72522b0fa3254f2abdde",
      startedAt: "2026-12-19T22:55:47.398Z",
      schema: { state: "current" },
      pid: 4242,
      restartWait: null,
    });
  });

  test("a body that reports none of them reads as nothing reported, not as a failure", () => {
    expect(readReportedRuntime({ status: "ok" })).toEqual(NOTHING_REPORTED);
    expect(readReportedRuntime(null)).toEqual(NOTHING_REPORTED);
    expect(readReportedRuntime("<html>")).toEqual(NOTHING_REPORTED);
    expect(readReportedRuntime({ commit: "", startedAt: "not a date", pid: 1.5 })).toEqual(
      NOTHING_REPORTED
    );
  });

  test("epoch-millisecond start is read when the ISO field is absent", () => {
    expect(readReportedRuntime({ processStartedAtMs: 1_797_724_800_000 }).startedAt).toBe(
      new Date(1_797_724_800_000).toISOString()
    );
  });

  test("an epoch-millisecond start of zero is no start time, while one millisecond is", () => {
    expect(readReportedRuntime({ processStartedAtMs: 0 }).startedAt).toBeNull();
    expect(readReportedRuntime({ processStartedAtMs: 1 }).startedAt).toBe(
      "1970-01-01T00:00:00.001Z"
    );
  });
});

describe("readReportedSchema", () => {
  test("behind carries the pending tags and the apply command the service names", () => {
    expect(
      readReportedSchema({
        state: "behind",
        pending: 2,
        pendingTags: ["0121_a", 7, "0122_b"],
        apply: "minsky persistence migrate --execute",
      })
    ).toEqual({
      state: "behind",
      pendingTags: ["0121_a", "0122_b"],
      apply: "minsky persistence migrate --execute",
    });
    expect(readReportedSchema({ state: "behind" })).toEqual({
      state: "behind",
      pendingTags: [],
      apply: null,
    });
  });

  test("unknown carries its reason; an unrecognised state is not a schema report", () => {
    expect(readReportedSchema({ state: "unknown", reason: "ledger unreadable" })).toEqual({
      state: "unknown",
      reason: "ledger unreadable",
    });
    expect(readReportedSchema({ state: "unknown" })).toEqual({
      state: "unknown",
      reason: "no reason given",
    });
    expect(readReportedSchema({ state: "migrating" })).toBeNull();
    expect(readReportedSchema(undefined)).toBeNull();
  });
});

describe("readReportedRestartWait", () => {
  test("reads both kinds of wait, and nothing it cannot use", () => {
    const request = {
      waitsFor: "request",
      checkIntervalSeconds: 60,
      secondsSinceCheck: null,
    } as const;
    const work = { waitsFor: "running-work", waitedSeconds: 3, maxWaitSeconds: 2080 } as const;
    expect(readReportedRestartWait(request)).toEqual(request);
    expect(readReportedRestartWait(work)).toEqual(work);
    for (const bad of [
      undefined,
      "request",
      { waitsFor: "request", secondsSinceCheck: 1 },
      { waitsFor: "running-work", waitedSeconds: 3 },
      { waitsFor: "running-work", waitedSeconds: -1, maxWaitSeconds: 2080 },
    ]) {
      expect(readReportedRestartWait(bad)).toBeNull();
    }
  });
});
