/**
 * End-to-end delegation offer tests (mt#5592): the real `recommendFromLocal`, the real flow, the
 * real offer and telemetry stores (in memory) and the real worker-interval wrapper, with every
 * edge injected. Nothing reads a client file, a provider, a clock or the user's state directory.
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { CLAUDE_USAGE_SOURCE } from "@minsky/domain/capacity/claude-source";
import type { CapacitySnapshot } from "@minsky/domain/capacity/collector";
import { answerOf, type CachedReading } from "@minsky/domain/capacity/snapshot-cache";
import { verifyNativeClaudeAccount } from "@minsky/domain/capacity/subscriptions";
import type { CaptureDeps } from "@minsky/domain/capacity/decision-capture";
import { SqliteTelemetryStore } from "@minsky/domain/capacity/decision-telemetry-store";
import { SqliteOfferStore, type OfferStore } from "@minsky/domain/capacity/delegation-offer-store";
import type { FlowDeps } from "@minsky/domain/capacity/delegation-offer-flow";
import { captureWorker } from "@minsky/domain/capacity/worker-interval-recorder";
import { SqliteWorkerEventStore } from "@minsky/domain/capacity/sqlite-worker-interval-store";
import { WorkerIntervalLog, parseWorkerMeta } from "@minsky/domain/capacity/worker-intervals";
import { main } from "../../../../scripts/offer-delegation";
import {
  parseRecommendParams,
  recommendFromLocal,
  type RecommendCommandDeps,
} from "./capacity-recommend";

const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const NATIVE = "aabbccdd-0000-4444-8333-000000000001";
const DEMAND = { "all/300": { low: 2, high: 5 }, "all/10080": 3 };
const UNCONFIRMED = "capture-not-confirmed";
const SUP_A = "supervisor-a";
const SUP_B = "supervisor-b";

const reading = (scope: string, durationMinutes: number, usedPercent: number): CachedReading => ({
  provider: "anthropic",
  accountRef: NATIVE,
  limitId: "claude",
  scope,
  durationMinutes,
  source: CLAUDE_USAGE_SOURCE,
  usedPercent,
  observedAt: NOW - 10_000,
  resetAt: scope === "all" && durationMinutes === 300 ? NOW + 2 * HOUR : NOW + 48 * HOUR,
  receivedAt: NOW - 10_000,
  share: null,
  epoch: 0,
});
const snapshot = (short: number): CapacitySnapshot => {
  const readings = [reading("all", 300, short), reading("all", 10_080, 30)];
  return {
    kind: "collected",
    provider: "anthropic",
    accountRef: NATIVE,
    readings,
    accountState: { latestAnswer: answerOf(readings), boundaries: {} },
  };
};

function harness(options: { telemetry?: "on" | "off" | "persist-fails" } = {}) {
  const mode = options.telemetry ?? "on";
  const state = { shortUsed: 20, tick: NOW, trusted: true };
  const telemetry = new SqliteTelemetryStore(new Database(":memory:"));
  const offerDb = new Database(":memory:");
  const offers = new SqliteOfferStore(offerDb);
  const workerLog = new WorkerIntervalLog(new SqliteWorkerEventStore(new Database(":memory:")));
  const jobs: Array<() => void> = [];
  const capture: CaptureDeps = {
    enabled: () => mode !== "off",
    persist: (observation, continues) => {
      if (mode === "persist-fails") throw new Error("disk");
      return telemetry.append(observation, { continues });
    },
    schedule: (job) => {
      jobs.push(job);
    },
  };
  const flush = () => {
    for (let job = jobs.shift(); job !== undefined; job = jobs.shift()) job();
  };
  const recommendDeps: RecommendCommandDeps = {
    env: () => ({}),
    transports: () => new Set(["stdio"]),
    claudeVersion: async () => "2.1.353",
    collect: async (request) =>
      request.provider === "anthropic"
        ? snapshot(state.shortUsed)
        : { kind: "unknown", provider: request.provider, reason: "no-reading" },
    verify: async (request, ref) => {
      if (request.provider !== "anthropic") return null;
      const proof = verifyNativeClaudeAccount({
        accountUuid: NATIVE,
        usageCache: { accountUuid: NATIVE },
      });
      return proof.matches(ref) ? proof : null;
    },
    codexModels: async () => [],
    now: () => NOW,
    capture,
  };
  const shared: OfferStore = {
    append: (e) => offers.append(e),
    all: () => offers.all(),
    close: () => undefined,
  };
  const flow: FlowDeps = {
    recommend: async (request) => {
      const params = parseRecommendParams(request);
      if (params === null) throw new Error("bad-request");
      const result = await recommendFromLocal(
        params,
        recommendDeps,
        state.trusted ? { kind: "local", env: {} } : { kind: "untrusted" }
      );
      if (flushOnRecommend) flush();
      return result;
    },
    openOffers: async () => (mode === "off" ? null : shared),
    readOffers: () => offers.all(),
    readIntervals: () => ({
      records: workerLog.records(),
      corruptEvents: 0,
      inconsistentEvents: 0,
    }),
    readTelemetry: () => telemetry.all(),
    now: () => (state.tick += MIN),
  };
  let flushOnRecommend = true;
  const run = (...argv: string[]) => main(argv, flow);
  const offer = (supervisor: string, extra: Record<string, unknown> = {}) =>
    run(
      "offer",
      "--supervisor",
      supervisor,
      "--kind",
      "implementation",
      "--size",
      "m",
      "--request",
      JSON.stringify({ demand: DEMAND, ...extra })
    );
  /** Runs the wrapper exactly as a supervisor would after copying the printed adopt command. */
  const launch = async (printed: string, spawn: "ok" | "fails" = "ok") => {
    const id = /--decision-id (dec_[0-9a-f]{24})/.exec(printed)?.[1];
    const meta = parseWorkerMeta({
      provider: "anthropic",
      model: /--model (\S+)/.exec(printed)?.[1],
      kind: "implementation",
      size: "m",
      ...(id === undefined ? {} : { decisionId: id }),
    });
    let n = 0;
    return captureWorker(["worker"], meta, {
      now: () => (state.tick += MIN),
      log: workerLog,
      newId: () => `run${(n += 1)}`,
      probeSubscription: async () => null,
      spawn: () => {
        if (spawn === "fails") throw new Error("no such command");
        return { exited: Promise.resolve({ code: 0, signal: null }), kill: () => undefined };
      },
      forwardSignals: () => () => undefined,
      warn: () => undefined,
    });
  };
  return {
    run,
    offer,
    launch,
    flush,
    state,
    offers,
    offerDb,
    telemetry,
    deferCapture: () => {
      flushOnRecommend = false;
    },
  };
}
const idOf = (text: string) => /dec_[0-9a-f]{24}/.exec(text)?.[0] as string;

describe("delegation offer, end to end", () => {
  test("offer, acknowledge, wrapper launch and status carry one decision id through every stage", async () => {
    const h = harness();
    const offered = await h.offer(SUP_A);
    expect(offered.exitCode).toBe(0);
    const id = idOf(offered.output);
    expect(offered.output).toContain(
      "adopt: MINSKY_WORKER_INTERVALS=1 bun scripts/run-worker-interval.ts"
    );
    expect(offered.output).toMatch(
      /--provider anthropic --model claude-[a-z0-9.-]+ --kind implementation --size m --decision-id dec_/
    );
    expect(offered.output).toContain("override:");
    expect(offered.output).toContain("fallback:");
    expect(
      (await h.run("ack", "--decision-id", id, "--supervisor", SUP_A, "--choice", "adopt")).exitCode
    ).toBe(0);
    expect(await h.launch(offered.output)).toBe(0);
    const status = JSON.parse(
      (
        await h.run(
          "status",
          "--decision-id",
          id,
          "--manual-handoffs",
          "5",
          "--manual-request-to-start-minutes",
          "25"
        )
      ).output
    );
    expect(status.track.stages.requested.state).toBe("observed");
    expect(status.track.stages.delivered.supervisors).toBe(1);
    expect(status.track.stages.acknowledged).toMatchObject({ choice: "adopt", current: true });
    expect(status.track.stages.started.count).toBe(1);
    expect(status.track.stages.completed).toMatchObject({ count: 1, succeeded: 1 });
    expect(status.track.flags).toEqual([]);
    // 1 delivery + 1 acknowledgment + 1 launch against five written handoffs; times are measured.
    expect(status.comparison.offered.supervisorActions).toBe(3);
    expect(status.comparison.delta.supervisorActions).toBe(-2);
    expect(status.comparison.offered.requestToStartMs).toBeLessThan(25 * MIN);
    expect(status.evidence).toEqual({
      offerRowsCorrupt: 0,
      workerRowsCorrupt: 0,
      workerEventsInconsistent: 0,
    });
  });

  test("an identical second offer is quiet, and the notice never repeats for the same supervisor", async () => {
    const h = harness();
    const first = await h.offer(SUP_A);
    const again = await h.offer(SUP_A);
    // A repeat call mints a new decision (no decision id passed), so quiet applies per decision:
    // retry the same one.
    const id = idOf(first.output);
    const retry = await h.run(
      "offer",
      "--supervisor",
      SUP_A,
      "--request",
      JSON.stringify({ demand: DEMAND, decisionId: id })
    );
    expect(idOf(again.output)).not.toBe(id);
    expect(retry.output).toBe(
      `offer ${id}: unchanged since the last notice to ${SUP_A} (${/\(([0-9a-f]{16})\)/.exec(retry.output)?.[1]})`
    );
    expect(retry.output.split("\n")).toHaveLength(1);
  });

  test("a second supervisor on the same decision gets one notice of its own", async () => {
    const h = harness();
    const id = idOf((await h.offer(SUP_A)).output);
    const request = JSON.stringify({ demand: DEMAND, decisionId: id });
    const b1 = await h.run("offer", "--supervisor", SUP_B, "--request", request);
    const b2 = await h.run("offer", "--supervisor", SUP_B, "--request", request);
    expect(b1.output).toContain("adopt:");
    expect(b2.output.split("\n")).toHaveLength(1);
    const status = JSON.parse((await h.run("status", "--decision-id", id)).output);
    expect(status.track.stages.delivered.supervisors).toBe(2);
  });

  test("changed constraints before a retry are surfaced with the changed fields, and a stale acknowledgment is flagged", async () => {
    const h = harness();
    const first = await h.offer(SUP_A);
    const id = idOf(first.output);
    await h.run("ack", "--decision-id", id, "--supervisor", SUP_A, "--choice", "adopt");
    h.state.shortUsed = 99;
    const retry = await h.run(
      "offer",
      "--supervisor",
      SUP_A,
      "--request",
      JSON.stringify({ demand: DEMAND, decisionId: id })
    );
    expect(retry.output).toContain("changed since last notice:");
    expect(retry.output).toContain("recommendation");
    expect(retry.output).not.toContain("adopt:");
    const status = JSON.parse((await h.run("status", "--decision-id", id)).output);
    expect(status.track.stages.acknowledged.current).toBe(false);
    expect(status.track.flags).toContain("acknowledgment-predates-changed-notice");
  });

  test("a pinned request keeps the fixed experiment: no override path", async () => {
    const h = harness();
    const out = await h.offer(SUP_A, { pin: { account: "claude", model: "opus" } });
    expect(out.output).toContain("[pinned]");
    expect(out.output).toContain("adopt:");
    expect(out.output).not.toContain("override:");
  });

  test("a failed launch is tracked apart from the acknowledgment and from a start", async () => {
    const h = harness();
    const offered = await h.offer(SUP_A);
    const id = idOf(offered.output);
    await h.run("ack", "--decision-id", id, "--supervisor", SUP_A, "--choice", "adopt");
    expect(await h.launch(offered.output, "fails")).toBe(127);
    const status = JSON.parse((await h.run("status", "--decision-id", id)).output);
    expect(status.track.stages.acknowledged.choice).toBe("adopt");
    expect(status.track.stages.launchFailed).toBe(1);
    expect(status.track.stages.started.count).toBe(0);
  });

  test("a remote caller gets the local command and no balance, id or write", async () => {
    const h = harness();
    h.state.trusted = false;
    const out = await h.offer(SUP_A);
    expect(out.output).toContain("bun scripts/offer-delegation.ts offer");
    expect(out.output).not.toContain("dec_");
    expect(out.output).not.toContain("adopt:");
    expect(h.offers.all().events).toHaveLength(0);
    expect(h.telemetry.all()).toHaveLength(0);
  });

  test("telemetry off: the offer still prints, says it is untracked, and nothing is recorded", async () => {
    const h = harness({ telemetry: "off" });
    const out = await h.offer(SUP_A);
    expect(out.output).toContain("(untracked: disabled)");
    expect(out.output).not.toContain("--decision-id");
    expect(h.offers.all().events).toHaveLength(0);
  });

  test("a capture write that fails leaves the delivery visible but the request unconfirmed", async () => {
    const h = harness({ telemetry: "persist-fails" });
    const out = await h.offer(SUP_A);
    const id = idOf(out.output);
    const status = JSON.parse((await h.run("status", "--decision-id", id)).output);
    expect(status.track.stages.requested.state).toBe("unobserved");
    expect(status.track.stages.delivered.supervisors).toBe(1);
    expect(status.track.flags).toContain(UNCONFIRMED);
    expect(status.track.timing).toBeNull();
  });

  test("a capture still pending reads as unconfirmed, then confirmed once it lands", async () => {
    const h = harness();
    h.deferCapture();
    const id = idOf((await h.offer(SUP_A)).output);
    const before = JSON.parse((await h.run("status", "--decision-id", id)).output);
    expect(before.track.flags).toContain(UNCONFIRMED);
    h.flush();
    const after = JSON.parse((await h.run("status", "--decision-id", id)).output);
    expect(after.track.stages.requested.state).toBe("observed");
    expect(after.track.flags).not.toContain(UNCONFIRMED);
  });

  test("an acknowledgment needs a delivered notice for that supervisor, and bad input is refused", async () => {
    const h = harness();
    const id = idOf((await h.offer(SUP_A)).output);
    expect(
      (await h.run("ack", "--decision-id", id, "--supervisor", SUP_B, "--choice", "adopt")).exitCode
    ).toBe(1);
    expect(
      (await h.run("ack", "--decision-id", id, "--supervisor", SUP_A, "--choice", "maybe")).output
    ).toBe("bad-choice");
    expect(
      (await h.run("ack", "--decision-id", "dec_x", "--supervisor", SUP_A, "--choice", "adopt"))
        .output
    ).toBe("bad-decision-id");
    expect((await h.run("offer", "--supervisor", "bad label!")).output).toBe(
      "bad-supervisor-label"
    );
    expect((await h.run("offer", "--supervisor", SUP_A, "--request", "{nope")).output).toBe(
      "bad-request"
    );
    expect(
      (await h.run("offer", "--supervisor", SUP_A, "--request", JSON.stringify({ surprise: 1 })))
        .output
    ).toBe("offer-failed");
  });

  test("stored rows that no longer parse are counted, not trusted", async () => {
    const h = harness();
    const id = idOf((await h.offer(SUP_A)).output);
    h.offerDb.run("INSERT INTO delegation_offer_event (body) VALUES ('{broken')");
    const status = JSON.parse((await h.run("status", "--decision-id", id)).output);
    expect(status.evidence.offerRowsCorrupt).toBe(1);
    expect(status.track.stages.delivered.supervisors).toBe(1);
  });

  test("an offer record holds no command text, free text or account identifier", async () => {
    const h = harness();
    await h.offer(SUP_A);
    const stored = JSON.stringify(h.offers.all().events);
    expect(stored).not.toContain(NATIVE);
    expect(stored).not.toContain("worker command");
    expect(stored).not.toContain("run-worker-interval");
  });
});
