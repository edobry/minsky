import { describe, expect, test } from "bun:test";
import { grokOwnerBinding } from "@minsky/domain/capacity/grok-identity";
import { emptyGrokObservation } from "@minsky/domain/capacity/grok-observation";
import { emptyGrokLifecycle } from "@minsky/domain/capacity/grok-observe-lifecycle";
import type { GrokOwnedResult } from "../src/adapters/shared/commands/grok-owned-read";
import type { GrokStoreState } from "../src/commands/ops/grok-observation-store";
import { runGrokObservation, type GrokObserveIo } from "./observe-grok-usage";

const start = Date.parse("2026-12-28T20:00:00Z");
const weekEnd = "2027-01-04T20:00:00Z";
const nextEnd = "2027-01-11T20:00:00Z";
const userId = "owner-one";
const email = "private@example.com";

function usageJson(patch: Record<string, unknown> = {}) {
  return JSON.stringify({
    status: "ok",
    plan: "Premium",
    period: "weekly",
    usedPercent: 42.5,
    resetsAt: weekEnd,
    payAsYouGo: { mode: "disabled" },
    partialFailure: null,
    ...patch,
  });
}

function whoamiJson(id = userId) {
  return JSON.stringify({ isAuthenticated: true, userInfo: { userId: id, email } });
}

function owned(stdout: string | null, patch: Partial<GrokOwnedResult> = {}): GrokOwnedResult {
  return {
    stdout,
    clientExited: true,
    helperAlive: false,
    interrupted: false,
    ...patch,
  };
}

function memory(startAt = start) {
  let stored: GrokStoreState | null = null;
  let now = startAt;
  let usage = owned(usageJson());
  let whoami = owned(whoamiJson());
  let reads = 0;
  const io: GrokObserveIo = {
    now: () => now,
    read: async () => stored,
    write: async (state) => {
      stored = state;
    },
    usage: async () => {
      reads++;
      return usage;
    },
    whoami: async () => whoami,
  };
  return {
    io,
    reads: () => reads,
    stored: () => stored,
    setNow: (value: number) => {
      now = value;
    },
    setUsage: (value: GrokOwnedResult) => {
      usage = value;
    },
    setWhoami: (value: GrokOwnedResult) => {
      whoami = value;
    },
  };
}

describe("idle Grok observation child", () => {
  test("records a first accepted sample without leaking email or raw client output", async () => {
    const mem = memory();
    const result = await runGrokObservation(mem.io);
    expect(result.spawned).toBe(true);
    expect(result.view.plan).toBe("Premium");
    expect(result.view.ownerPresent).toBe(true);
    expect(result.state.observation.accepted?.owner).toBe(grokOwnerBinding(userId));
    expect(JSON.stringify(result.view)).not.toContain(email);
    expect(JSON.stringify(result.view)).not.toContain(userId);
    expect(JSON.stringify(result.view)).not.toContain("usedPercent");
    expect(result.view.trial).toBe("unknown");
    expect(result.view.availability).toBe("unknown");
    expect(result.view.actionable).toBe(false);
  });

  test("a scheduled end with no newer reading does not invent a renewal", async () => {
    const mem = memory();
    await runGrokObservation(mem.io);
    mem.setNow(Date.parse(weekEnd) + 1_000);
    mem.setUsage(owned(null));
    const missed = await runGrokObservation(mem.io);
    expect(missed.view.resetsAt).toBe(weekEnd);
    expect(missed.view.change?.kind).not.toBe("renewed");
    expect(missed.view.availability).toBe("unknown");
  });

  test("a same-period correction is not a renewal", async () => {
    const mem = memory();
    await runGrokObservation(mem.io);
    mem.setNow(start + 60_000);
    mem.setUsage(owned(usageJson({ usedPercent: 40, resetsAt: "2027-01-04T19:00:00Z" })));
    const corrected = await runGrokObservation(mem.io);
    expect(corrected.view.change?.kind).toBe("corrected");
  });

  test("a verified later period for the same owner is one renewal", async () => {
    const mem = memory();
    await runGrokObservation(mem.io);
    const renewedAt = Date.parse(weekEnd) + 5_000;
    mem.setNow(renewedAt);
    mem.setUsage(owned(usageJson({ usedPercent: 0, resetsAt: nextEnd })));
    const renewed = await runGrokObservation(mem.io);
    expect(renewed.view.change).toMatchObject({
      kind: "renewed",
      previousResetsAt: weekEnd,
      resetsAt: nextEnd,
    });
    expect(renewed.view.holds).toEqual({ claude: "open", codex: "open", grok: "open" });
    const again = await runGrokObservation(mem.io);
    expect(again.view.change?.kind).toBe("renewed");
    expect(again.state.observation.lastChange?.key).toBe(
      renewed.state.observation.lastChange?.key ?? ""
    );
  });

  test("a shortened trial ends eligibility before the weekly renewal", async () => {
    const mem = memory();
    const trialEnd = start + 2 * 24 * 60 * 60 * 1000;
    mem.io.trial = { kind: "ends", endsAt: trialEnd };
    const observed = await runGrokObservation(mem.io);
    expect(observed.view.eligibleUntil).toBe(trialEnd);
    mem.setNow(trialEnd + 1);
    const after = await runGrokObservation(mem.io);
    expect(after.view.change?.kind).toBe("trial-ended");
    expect(after.view.availability).toBe("unknown");
  });

  test("missing continuity withholds an actionable renewal", async () => {
    const mem = memory();
    await runGrokObservation(mem.io);
    mem.setNow(Date.parse(weekEnd) + 5_000);
    mem.setUsage(owned(usageJson({ usedPercent: 0, resetsAt: nextEnd })));
    mem.setWhoami(owned(null));
    const unknown = await runGrokObservation(mem.io);
    expect(unknown.view.change?.kind).toBe("continuity-unknown");
    expect(unknown.view.actionable).toBe(false);
  });

  test("a new account does not reuse the previous owner's period", async () => {
    const mem = memory();
    await runGrokObservation(mem.io);
    mem.setNow(start + 60_000);
    mem.setWhoami(owned(whoamiJson("owner-two")));
    mem.setUsage(owned(usageJson({ usedPercent: 0 })));
    const switched = await runGrokObservation(mem.io);
    expect(switched.view.change?.kind).toBe("account-changed");
    expect(switched.view.actionable).toBe(false);
  });

  test("lost authentication is distinct from an outage", async () => {
    const mem = memory();
    await runGrokObservation(mem.io);
    mem.setNow(start + 60_000);
    mem.setUsage(owned(null));
    mem.setWhoami(owned(JSON.stringify({ isAuthenticated: false })));
    const lost = await runGrokObservation(mem.io);
    expect(lost.view.change?.kind).toBe("auth-lost");
  });

  test("a surviving helper blocks the next acquisition and starts no second read", async () => {
    const mem = memory();
    mem.setUsage(owned(usageJson(), { helperAlive: true }));
    const first = await runGrokObservation(mem.io);
    expect(first.view.cleanup).toBe("pending");
    expect(first.view.availability).toBe("unknown");
    const second = await runGrokObservation(mem.io);
    expect(second.spawned).toBe(false);
    expect(mem.reads()).toBe(1);
  });

  test("restart with a pending attempt does not launch another client", async () => {
    const mem = memory();
    await mem.io.write({
      observation: emptyGrokObservation(),
      lifecycle: {
        ...emptyGrokLifecycle(),
        attemptId: "grok:1",
        startedAt: start,
        pending: true,
        cleanup: "pending",
      },
      holds: { claude: "open", codex: "open", grok: "open" },
      availability: "unknown",
      actionable: false,
      eligibleUntil: null,
      ownerPresent: false,
      trial: "unknown",
    });
    const restarted = await runGrokObservation(mem.io);
    expect(restarted.spawned).toBe(false);
    expect(mem.reads()).toBe(0);
  });

  test("preview does not persist and an outage keeps the previous sample", async () => {
    const mem = memory();
    await runGrokObservation(mem.io);
    mem.setNow(start + 120_000);
    mem.setUsage(owned(null));
    const preview = await runGrokObservation(mem.io, "preview");
    expect(preview.view.change?.kind).toBe("outage");
    expect(mem.stored()?.observation.accepted?.resetsAt).toBe(weekEnd);
  });
});
