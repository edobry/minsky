/**
 * End-to-end delegation offer tests (mt#5592): the real `recommendFromLocal`, the real flow, the
 * real offer and telemetry stores (in memory) and the real worker-interval wrapper, with every
 * edge injected. Nothing reads a client file, a provider, a clock or the user's state directory.
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
// eslint-disable-next-line custom/no-real-fs-in-tests -- see "the surplus file is read once"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
// eslint-disable-next-line custom/no-real-fs-in-tests -- see "the surplus file is read once"
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { SqliteSurplusStore } from "@minsky/domain/capacity/surplus-claim-store";
import type { SurplusDeps } from "@minsky/domain/capacity/surplus-opportunity-flow";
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

function harness(
  options: { telemetry?: "on" | "off" | "persist-fails"; staleReads?: boolean } = {}
) {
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
    update: (decide) => offers.update(decide),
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
    // A stale snapshot models a reader that fetched history before a concurrent writer appended.
    readOffers: () => (options.staleReads === true ? { events: [], corrupt: 0 } : offers.all()),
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
    flow,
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

const CHOICE_NOT_OFFERED = "choice-not-offered";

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
      "--kind",
      "implementation",
      "--size",
      "m",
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

describe("delegation offer, review regressions", () => {
  const PINNED_UNAVAILABLE = (model: string) => ({
    pin: { account: "codex", model },
    demand: DEMAND,
  });
  const retry = (
    h: ReturnType<typeof harness>,
    supervisor: string,
    id: string,
    extra = {},
    flags: string[] = []
  ) =>
    h.run(
      "offer",
      "--supervisor",
      supervisor,
      "--decision-id",
      id,
      ...flags,
      "--request",
      JSON.stringify({ demand: DEMAND, ...extra })
    );

  test("a pinned answer with nothing to run offers no launch and no choice, and refuses an acknowledgment", async () => {
    const h = harness();
    const out = await h.offer(SUP_A, PINNED_UNAVAILABLE("gpt-x"));
    expect(out.output).toContain("[pinned]");
    expect(out.output).toContain("fallback: Pinned");
    expect(out.output).not.toContain("choose the worker yourself");
    expect(out.output).not.toContain("adopt:");
    const id = idOf(out.output);
    const ack = await h.run("ack", "--decision-id", id, "--supervisor", SUP_A, "--choice", "adopt");
    expect(ack).toEqual({ exitCode: 1, output: CHOICE_NOT_OFFERED });
    expect(h.offers.all().events.filter((e) => e.type === "acknowledged")).toHaveLength(0);
  });

  test("a changed pin is surfaced even though the answer is identical", async () => {
    const h = harness();
    const id = idOf((await h.offer(SUP_A, PINNED_UNAVAILABLE("gpt-x"))).output);
    const flags = ["--kind", "implementation", "--size", "m"];
    const same = await retry(h, SUP_A, id, PINNED_UNAVAILABLE("gpt-x"), flags);
    expect(same.output.split("\n")).toHaveLength(1);
    const changed = await retry(h, SUP_A, id, PINNED_UNAVAILABLE("gpt-y"), flags);
    expect(changed.output).toContain("changed since last notice: pin");
  });

  test("a changed demand, kind or size is surfaced although the assignment is the same", async () => {
    const h = harness();
    const first = await h.offer(SUP_A);
    const id = idOf(first.output);
    const demand = await retry(h, SUP_A, id, { demand: { "all/300": 3, "all/10080": 3 } }, [
      "--kind",
      "implementation",
      "--size",
      "m",
    ]);
    expect(demand.output).toContain("adopt:");
    expect(demand.output).toMatch(/changed since last notice: .*demand/);
    const size = await retry(h, SUP_A, id, { demand: { "all/300": 3, "all/10080": 3 } }, [
      "--kind",
      "implementation",
      "--size",
      "l",
    ]);
    expect(size.output).toMatch(/changed since last notice: size/);
    expect(size.output).toContain("--size l");
    // Negative control: repeating the last notice exactly is quiet.
    const again = await retry(h, SUP_A, id, { demand: { "all/300": 3, "all/10080": 3 } }, [
      "--kind",
      "implementation",
      "--size",
      "l",
    ]);
    expect(again.output.split("\n")).toHaveLength(1);
  });

  test("--decision-id on offer is honoured, validated and never silently ignored", async () => {
    const h = harness();
    const id = idOf((await h.offer(SUP_A)).output);
    expect(
      (await retry(h, SUP_A, id, {}, ["--kind", "implementation", "--size", "m"])).output
    ).toContain("unchanged");
    expect((await retry(h, SUP_A, "dec_nope")).output).toBe("bad-decision-id");
    const other = "dec_ffffffffffffffffffffffff";
    const conflict = await retry(h, SUP_A, id, { decisionId: other });
    expect(conflict).toEqual({ exitCode: 2, output: "conflicting-decision-id" });
    // Negative control: the same id in both places is accepted.
    expect(
      (await retry(h, SUP_A, id, { decisionId: id }, ["--kind", "implementation", "--size", "m"]))
        .exitCode
    ).toBe(0);
  });

  test("detailed and concise answers to the same question are one notice", async () => {
    const h = harness();
    const detailed = await h.offer(SUP_A, { detail: true });
    const id = idOf(detailed.output);
    expect(detailed.output).toContain("adopt:");
    const concise = await retry(h, SUP_A, id, {}, ["--kind", "implementation", "--size", "m"]);
    expect(concise.output).toContain("unchanged");
    // Negative control: a binding that really moved is a change in either shape.
    h.state.shortUsed = 70;
    const moved = await retry(h, SUP_A, id, { detail: true }, [
      "--kind",
      "implementation",
      "--size",
      "m",
    ]);
    expect(moved.output).toContain("changed since last notice:");
  });

  test("a pinned assignment offers adopt only and refuses an override acknowledgment", async () => {
    const h = harness();
    const free = await h.offer(SUP_A);
    const [account, model] = (/assign (\S+)\/(\S+)/.exec(free.output) ?? []).slice(1) as string[];
    const pinned = await h.offer(SUP_B, { pin: { account, model } });
    expect(pinned.output).toContain("[pinned]");
    expect(pinned.output).toContain("adopt:");
    expect(pinned.output).not.toContain("override:");
    const id = idOf(pinned.output);
    expect(
      (await h.run("ack", "--decision-id", id, "--supervisor", SUP_B, "--choice", "override"))
        .output
    ).toBe(CHOICE_NOT_OFFERED);
    expect(
      (await h.run("ack", "--decision-id", id, "--supervisor", SUP_B, "--choice", "adopt")).exitCode
    ).toBe(0);
  });

  test("a wait answer offers no choice to acknowledge", async () => {
    const h = harness();
    h.state.shortUsed = 99;
    const out = await h.offer(SUP_A);
    expect(out.output).not.toContain("adopt:");
    const ack = await h.run(
      "ack",
      "--decision-id",
      idOf(out.output),
      "--supervisor",
      SUP_A,
      "--choice",
      "adopt"
    );
    expect(ack.output).toBe(CHOICE_NOT_OFFERED);
  });

  test("two callers racing on one decision cannot both deliver the same notice", async () => {
    // Both callers read an EMPTY history before either writes; only the transaction decides.
    const h = harness({ staleReads: true });
    const id = idOf((await h.offer(SUP_A)).output);
    const [one, two] = await Promise.all([
      retry(h, SUP_B, id, {}, ["--kind", "implementation", "--size", "m"]),
      retry(h, SUP_B, id, {}, ["--kind", "implementation", "--size", "m"]),
    ]);
    const full = [one, two].filter((r) => r.output.includes("adopt:"));
    expect(full).toHaveLength(1);
    expect(
      h.offers.all().events.filter((e) => e.type === "delivered" && e.supervisor === SUP_B)
    ).toHaveLength(1);
    // Status reads through the stale view in this harness, so count the store itself.
    expect(h.offers.all().events.filter((e) => e.type === "delivered")).toHaveLength(2);
  });

  test("the offered launch note says the wrapper labels the run and the worker must select the model", async () => {
    const h = harness();
    const out = await h.offer(SUP_A);
    expect(out.output).toMatch(
      /note: wrapper flags only label the run; the worker command must itself select \S+\./
    );
  });
});

/** Pre-renewal surplus through the CLI (mt#5693): real flow and store, in memory. */
function surplusHarness(options: { telemetry?: "on" | "off" } = {}) {
  const surplusDb = new Database(":memory:");
  const store = new SqliteSurplusStore(surplusDb);
  const clock = { now: NOW };
  let n = 0;
  const deps: SurplusDeps = {
    openStore: async () =>
      options.telemetry === "off"
        ? null
        : { update: (d) => store.update(d), all: () => store.all(), close: () => undefined },
    readEvents: () => store.all(),
    now: () => clock.now,
    newClaimId: () => `clm_${(n += 1).toString(16).padStart(16, "0")}`,
  };
  const base = harness();
  const run = (...argv: string[]) => main(argv, base.flow, deps);
  return { run, store, clock, surplusDb, offers: base.offers, surplus: deps, flow: base.flow };
}

const RENEWS = NOW + 30 * MIN;
const BAD_SURPLUS_INPUT = "bad-surplus-input";
const surplusJson = (job: Record<string, unknown> | null = {}, usedPercent = 79) =>
  JSON.stringify({
    pools: [
      {
        id: "shared",
        models: ["*"],
        plan: "max",
        source: "provider",
        usedPercent,
        capturedAt: NOW - 2 * MIN,
        validForMinutes: 15,
        renewsAt: RENEWS,
      },
      {
        id: "fable",
        models: ["fable"],
        plan: "max",
        source: "provider",
        usedPercent: 99,
        capturedAt: NOW - 2 * MIN,
        validForMinutes: 15,
        renewsAt: RENEWS,
      },
    ],
    demand: {
      shared: {
        ordinaryHigh: 5,
        interactiveHigh: 4,
        unreflectedCommitments: 2,
        uncertainty: 3,
        provenance: "operator-stated",
      },
    },
    job:
      job === null
        ? null
        : {
            id: "review-5693",
            authorized: true,
            discretionary: true,
            pinned: false,
            userPriority: false,
            alreadyCommitted: false,
            currentModel: "sonnet",
            suggestedModel: "opus",
            strongerBenefit: "yes",
            incremental: { shared: { low: 2, high: 4 } },
            ...job,
          },
  });

describe("pre-renewal surplus advice, end to end", () => {
  test("preview suggests Opus for the discretionary review and records nothing", async () => {
    const h = surplusHarness();
    const out = await h.run("surplus-preview", "--supervisor", SUP_A, "--surplus", surplusJson());
    expect(out.exitCode).toBe(0);
    expect(out.output).toContain("surplus suggest for supervisor-a: Consider opus for review-5693");
    expect(out.output).toContain("preview: nothing recorded");
    expect(out.output).toContain("hard expiry");
    expect(h.store.all().events).toEqual([]);
  });

  test("the pinned benchmark abstains through the same path", async () => {
    const h = surplusHarness();
    const out = await h.run(
      "surplus-preview",
      "--supervisor",
      SUP_B,
      "--surplus",
      surplusJson({ id: "bench-1", pinned: true })
    );
    expect(out.output).toContain("surplus abstain");
    expect(out.output).toContain("pinned");
  });

  test("advice is suppressed when identical and withdrawn on new load", async () => {
    const h = surplusHarness();
    const first = await h.run("surplus", "--supervisor", SUP_A, "--surplus", surplusJson());
    expect(first.output).toContain("surplus suggest");
    const again = await h.run("surplus", "--supervisor", SUP_A, "--surplus", surplusJson());
    expect(again.output).toMatch(/unchanged \([0-9a-f]{16}\)$/);
    const loaded = await h.run("surplus", "--supervisor", SUP_A, "--surplus", surplusJson({}, 92));
    expect(loaded.output).toContain("withdrawn: the earlier suggestion no longer holds");
  });

  test("two supervisors racing for the same surplus: exactly one claim lands", async () => {
    const h = surplusHarness();
    const [a, b] = await Promise.all([
      h.run("claim", "--supervisor", SUP_A, "--surplus", surplusJson()),
      h.run("claim", "--supervisor", SUP_B, "--surplus", surplusJson({ id: "review-other" })),
    ]);
    expect([a?.exitCode, b?.exitCode].sort()).toEqual([0, 1]);
    const loser = a?.exitCode === 1 ? a : b;
    expect(loser?.output).toContain("not-claimable");
    expect(h.store.all().events.filter((e) => e.type === "claimed")).toHaveLength(1);
  });

  test("a claim is released only by its claimer, which frees the surplus", async () => {
    const h = surplusHarness();
    const claimed = await h.run("claim", "--supervisor", SUP_A, "--surplus", surplusJson());
    const id = /clm_[0-9a-f]{16}/.exec(claimed.output)?.[0] as string;
    expect(claimed.output).toContain(`release --supervisor ${SUP_A} --claim-id ${id}`);
    const wrong = await h.run("release", "--supervisor", SUP_B, "--claim-id", id);
    expect(wrong.output).toBe("no-active-claim-for-this-supervisor");
    expect((await h.run("release", "--supervisor", SUP_A, "--claim-id", id)).exitCode).toBe(0);
    const other = await h.run(
      "claim",
      "--supervisor",
      SUP_B,
      "--surplus",
      surplusJson({ id: "review-other" })
    );
    expect(other.exitCode).toBe(0);
  });

  test("with telemetry off a claim is refused rather than made non-exclusive", async () => {
    const h = surplusHarness({ telemetry: "off" });
    const out = await h.run("claim", "--supervisor", SUP_A, "--surplus", surplusJson());
    expect(out).toEqual({ exitCode: 1, output: "claim not recorded: telemetry is off" });
  });

  test("an offer with --surplus appends the advice; malformed input changes nothing", async () => {
    const h = surplusHarness();
    const offered = await h.run(
      "offer",
      "--supervisor",
      SUP_A,
      "--kind",
      "review",
      "--size",
      "s",
      "--request",
      JSON.stringify({ demand: DEMAND }),
      "--surplus",
      surplusJson()
    );
    expect(offered.exitCode).toBe(0);
    expect(offered.output).toMatch(/^offer /);
    expect(offered.output).toContain("surplus suggest for supervisor-a");
    const bad = await h.run("offer", "--supervisor", SUP_A, "--surplus", "{not json");
    expect(bad).toEqual({ exitCode: 2, output: BAD_SURPLUS_INPUT });
    const factor = JSON.parse(surplusJson()) as { pools: Record<string, unknown>[] };
    (factor.pools[0] as Record<string, unknown>).multiplier = 2;
    const refused = await h.run(
      "surplus-preview",
      "--supervisor",
      SUP_A,
      "--surplus",
      JSON.stringify(factor)
    );
    expect(refused).toEqual({ exitCode: 2, output: BAD_SURPLUS_INPUT });
  });
});

describe("pre-renewal surplus advice, review regressions", () => {
  test("an unreadable claim row refuses claims and affirmative advice", async () => {
    const h = surplusHarness();
    h.surplusDb.query("INSERT INTO surplus_event (body) VALUES (?)").run("{corrupt");
    const claimed = await h.run("claim", "--supervisor", SUP_A, "--surplus", surplusJson());
    expect(claimed).toEqual({
      exitCode: 1,
      output: "claim not recorded: claim-history-unreadable",
    });
    expect(h.store.all().events).toEqual([]);
    const advice = await h.run("surplus", "--supervisor", SUP_A, "--surplus", surplusJson());
    expect(advice.output).toContain("surplus abstain");
    expect(advice.output).toContain("claim-history-unreadable");
    const preview = await h.run(
      "surplus-preview",
      "--supervisor",
      SUP_A,
      "--surplus",
      surplusJson()
    );
    expect(preview.output).toContain("claim-history-unreadable");
  });

  test("a schema-invalid surplus records no offer", async () => {
    const h = surplusHarness();
    const bad = JSON.parse(surplusJson()) as { pools: Record<string, unknown>[] };
    (bad.pools[0] as Record<string, unknown>).multiplier = 2;
    const out = await h.run(
      "offer",
      "--supervisor",
      SUP_A,
      "--request",
      JSON.stringify({ demand: DEMAND }),
      "--surplus",
      JSON.stringify(bad)
    );
    expect(out).toEqual({ exitCode: 2, output: BAD_SURPLUS_INPUT });
    expect(h.offers.all().events).toEqual([]);
  });

  test("another supervisor is not advised to take a job someone has claimed", async () => {
    const h = surplusHarness();
    expect((await h.run("claim", "--supervisor", SUP_A, "--surplus", surplusJson())).exitCode).toBe(
      0
    );
    const other = await h.run("surplus", "--supervisor", SUP_B, "--surplus", surplusJson());
    expect(other.output).toContain("surplus abstain");
    expect(other.output).toContain("job-claimed-elsewhere");
  });

  test("a suggestion is withdrawn when the job disappears", async () => {
    const h = surplusHarness();
    await h.run("surplus", "--supervisor", SUP_A, "--surplus", surplusJson());
    const gone = await h.run("surplus", "--supervisor", SUP_A, "--surplus", surplusJson(null));
    expect(gone.output).toContain("withdrawn: the earlier suggestion no longer holds (no-job)");
    const again = await h.run("surplus", "--supervisor", SUP_A, "--surplus", surplusJson(null));
    expect(again.output).toMatch(/unchanged \([0-9a-f]{16}\)$/);
  });
});

describe("the surplus file is read once", () => {
  test("a file replaced while the offer runs cannot fail a recorded offer", async () => {
    /* eslint-disable custom/no-real-fs-in-tests -- the subject is the script's read of a real file */
    const dir = mkdtempSync(join(tmpdir(), "offer-surplus-"));
    const file = join(dir, "surplus.json");
    writeFileSync(file, surplusJson());
    const h = surplusHarness();
    const flow: FlowDeps = {
      ...h.flow,
      recommend: async (request) => {
        writeFileSync(file, "{");
        return h.flow.recommend(request);
      },
    };
    try {
      const result = await main(
        ["offer", "--supervisor", SUP_A, "--surplus-file", file],
        flow,
        h.surplus
      );
      expect(result.exitCode).toBe(0);
      expect(result.output).toContain("surplus suggest");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    /* eslint-enable custom/no-real-fs-in-tests */
  });
});
