/**
 * Tests for the pace plan command and the one pace read (mt#6285). Every plan, reading and
 * account value here is made up.
 */
import { describe, expect, test } from "bun:test";
import { classifyTool } from "@minsky/shared/tool-effect";
import { NO_PACE_HISTORY, type PaceHistory } from "@minsky/domain/capacity/pace-history";
import type { StoredPacePlan } from "@minsky/domain/capacity/pace-plan";
import type { PacePlanStore } from "@minsky/domain/capacity/pace-plan-store";
import type { LinkFor } from "@minsky/domain/capacity/pace-read-blocks";
import { promotionChangeSchema, type PromotionEvent } from "@minsky/domain/capacity/promotions";
import type { RecentReading } from "@minsky/domain/capacity/recent-history";
import { EventEmitter } from "node:events";
import { withDaemonHostReads, type McpServerTransport } from "../../../mcp/transport-locality";
import { CommandCategory, createSharedCommandRegistry } from "../command-registry";
import {
  CAPACITY_PACE_COMMAND_ID,
  CAPACITY_PACE_PLAN_COMMAND_ID,
  registerCapacityPaceCommands,
  type PaceCommandDeps,
} from "./capacity-pace";

const NATIVE = "11111111-2222-4333-8444-555555555555";
const BINDING = "0123456789abcdef";
const CHOSEN = "2026-03-10T00:00:00+00:00";
const NOW = Date.parse("2026-03-10T12:00:00Z");
const HOUR = 3_600_000;
const RENEWS = NOW + 96 * HOUR;
const FABLE_FIRST = "Fable first, then spread";
const SPREAD = "Spread to the renewal";
const UNKNOWN = "unknown";
const STORE_ERROR = "/private/path/promotions.sqlite: EACCES";

/** In-memory store with the same per-binding, append-only contract as the file store. */
function memoryStore(fail: boolean) {
  const byBinding = new Map<string, StoredPacePlan[]>();
  const store: PacePlanStore = {
    async history(binding) {
      if (fail) throw new Error(STORE_ERROR);
      return [...(byBinding.get(binding) ?? [])];
    },
    async record(binding, now, plan) {
      if (fail) throw new Error(STORE_ERROR);
      const plans = byBinding.get(binding) ?? [];
      const stored: StoredPacePlan = { seq: plans.length + 1, recordedAt: now, plan };
      byBinding.set(binding, [...plans, stored]);
      return stored;
    },
  };
  return { store, byBinding };
}

/** Weekly readings half an hour apart, ending now. */
const weekly = (scope: string, levels: readonly number[]): RecentReading[] =>
  levels.map((usedPercent, i) => {
    const observedAt = NOW - (levels.length - 1 - i) * 30 * 60_000;
    return {
      limitId: "claude",
      scope,
      durationMinutes: 10_080,
      observedAt,
      receivedAt: observedAt,
      usedPercent,
      resetAt: RENEWS,
    };
  });

const WEEKLY = [...weekly("all", [40, 41.5, 43, 44.5, 46]), ...weekly("model:fable", [10, 10, 10])];
const HISTORY: PaceHistory = { weekly: WEEKLY, recent: [], fableShare: 0.5, resetHistory: WEEKLY };

interface Options {
  transports?: McpServerTransport[];
  fail?: boolean;
  signedIn?: boolean;
  history?: PaceHistory | "fails";
  promotions?: readonly PromotionEvent[] | "fails";
  linkFor?: LinkFor;
}

/** A Fable reset with one use, confirmed as shown at `confirmedAt`. */
const resetConfirmed = (confirmedAt: number): PromotionEvent[] =>
  [
    {
      action: "record",
      record: {
        id: "fable-reset-test",
        provider: "anthropic",
        plan: null,
        source: "operator-observed",
        observedAt: confirmedAt - HOUR,
        timezone: "UTC",
        start: { exact: confirmedAt - 2 * HOUR, notBefore: null, notAfter: null },
        endsAt: NOW + 720 * HOUR,
        terms: {
          kind: "reset-grant",
          count: 1,
          resetScope: ["model:fable"],
          models: ["fable"],
          surfaces: null,
        },
      },
    },
    { action: "confirm", id: "fable-reset-test", confirmedAt, availability: "shown" },
  ].map((raw, i) => ({
    seq: i + 1,
    appliedAt: confirmedAt,
    change: promotionChangeSchema.parse(raw),
  }));

function setup(opts: Options = {}) {
  const mem = memoryStore(opts.fail === true);
  let now = NOW;
  const asked: string[] = [];
  const askedSince: (number | null)[] = [];
  const deps: PaceCommandDeps = {
    env: () => ({}),
    transports: () => new Set(opts.transports ?? []),
    now: () => now,
    source: {
      account: async () =>
        opts.signedIn === false ? null : { nativeId: NATIVE, binding: BINDING },
      plans: () => mem.store,
      promotions: async () => {
        if (opts.promotions === "fails") throw new Error(STORE_ERROR);
        return opts.promotions ?? [];
      },
      history: async (nativeId, _now, resetSince) => {
        asked.push(nativeId);
        askedSince.push(resetSince);
        if (opts.history === "fails") throw new Error("connection refused at 10.0.0.1");
        return opts.history ?? HISTORY;
      },
      linkFor: async () => opts.linkFor ?? (() => undefined),
    },
  };
  const registry = createSharedCommandRegistry();
  registerCapacityPaceCommands(registry, () => deps);
  const run = async (id: string, params: object = {}, callerInterface = "cli") => {
    const command = registry.getCommand(id);
    if (command === undefined) throw new Error(`missing ${id}`);
    const result = await command.execute(params, { interface: callerInterface });
    return result as Record<string, unknown>;
  };
  return {
    ...mem,
    asked,
    askedSince,
    record: (plan: object, execute?: boolean, callerInterface?: string) =>
      run(CAPACITY_PACE_PLAN_COMMAND_ID, { plan, execute }, callerInterface),
    read: (callerInterface?: string) => run(CAPACITY_PACE_COMMAND_ID, {}, callerInterface),
    setNow: (t: number) => (now = t),
  };
}

const planInput = (over: object = {}) => ({
  name: FABLE_FIRST,
  why: "A Fable reset is unused, so Fable work goes first.",
  strategy: "fable-first-while-reset-unused",
  source: { kind: "ask", id: "ask#1", at: CHOSEN },
  ask: "ask#1",
  setBy: "the principal",
  chosenAt: CHOSEN,
  dailySharePoints: 12,
  stopLinePercent: 90,
  ...over,
});

describe("registration", () => {
  test("registers a mutating record and a read under observability", () => {
    const registry = createSharedCommandRegistry();
    registerCapacityPaceCommands(registry, () => {
      throw new Error("deps are built only when a command executes");
    });
    const record = registry.getCommand(CAPACITY_PACE_PLAN_COMMAND_ID);
    const read = registry.getCommand(CAPACITY_PACE_COMMAND_ID);
    expect([record?.category, record?.name]).toEqual([CommandCategory.OBSERVABILITY, "pace-plan"]);
    expect([read?.category, read?.name]).toEqual([CommandCategory.OBSERVABILITY, "pace"]);
    expect(classifyTool(CAPACITY_PACE_PLAN_COMMAND_ID)).toBe("mutates");
    expect(classifyTool(CAPACITY_PACE_COMMAND_ID)).toBe("reads");
  });
});

describe("capacity.pace-plan", () => {
  test("a dry run prints the plan and stores nothing", async () => {
    const t = setup();
    const preview = await t.record(planInput());
    expect(preview).toMatchObject({
      kind: "preview",
      plan: { name: FABLE_FIRST, chosenAt: Date.parse(CHOSEN) },
      replaces: null,
    });
    expect(t.byBinding.size).toBe(0);
    expect(await t.read()).toMatchObject({ kind: "pace", plan: { state: "none" } });
  });

  test("with execute the plan is stored, and the read returns it with its source and time", async () => {
    const t = setup();
    const recorded = await t.record(planInput(), true);
    expect(recorded).toMatchObject({ kind: "recorded", recordedAt: NOW, replaces: null });
    const at = Date.parse(CHOSEN);
    expect(await t.read()).toMatchObject({
      kind: "pace",
      assembledAt: NOW,
      plan: {
        state: "active",
        name: FABLE_FIRST,
        strategy: "fable-first-while-reset-unused",
        ask: { known: true, value: "ask#1" },
        source: {
          known: true,
          value: { kind: "ask", id: "ask#1", at, link: { known: false } },
        },
        setBy: "the principal",
        chosenAt: at,
        recordedAt: NOW,
        dailySharePoints: { known: true, value: 12 },
        stopLinePercent: { known: true, value: 90 },
      },
    });
  });

  test("a second plan replaces the first, which stays in the history", async () => {
    const t = setup();
    await t.record(planInput(), true);
    t.setNow(NOW + HOUR);
    const preview = await t.record(planInput({ name: SPREAD, strategy: "spread-evenly" }));
    expect(preview).toMatchObject({ kind: "preview", replaces: { name: FABLE_FIRST } });
    const second = await t.record(planInput({ name: SPREAD, strategy: "spread-evenly" }), true);
    expect(second).toMatchObject({
      kind: "recorded",
      recordedAt: NOW + HOUR,
      replaces: { name: FABLE_FIRST, recordedAt: NOW },
    });
    const read = await t.read();
    expect(read).toMatchObject({ plan: { state: "active", name: SPREAD } });
    expect(read.recentPlans).toMatchObject([
      { name: SPREAD, state: "active", recordedAt: NOW + HOUR },
      { name: FABLE_FIRST, state: "replaced", recordedAt: NOW },
    ]);
  });

  test("a task source carries the link the configured bases give, and no host of its own", async () => {
    const linkFor: LinkFor = (kind, id) => `https://cockpit.example/${kind}/${id}`;
    const t = setup({ linkFor });
    await t.record(planInput({ source: { kind: "task", id: "mt#1", at: CHOSEN } }), true);
    expect(await t.read()).toMatchObject({
      plan: {
        source: { value: { link: { known: true, value: "https://cockpit.example/task/mt#1" } } },
      },
    });
    const unlinked = setup();
    await unlinked.record(planInput({ source: { kind: "task", id: "mt#1", at: CHOSEN } }), true);
    expect(await unlinked.read()).toMatchObject({
      plan: { source: { value: { link: { known: false, reason: "no-link-configured" } } } },
    });
  });

  test("refuses a plan that is not valid, naming the fields and echoing no value", async () => {
    const t = setup();
    const result = await t.record(planInput({ stopLinePercent: 400, secret: "do-not-echo" }), true);
    expect(result.kind).toBe("invalid");
    expect(JSON.stringify(result)).not.toContain("do-not-echo");
    expect(t.byBinding.size).toBe(0);
  });
});

describe("capacity.pace", () => {
  test("returns the levels, the pace and the forecast from the stored readings", async () => {
    const t = setup();
    await t.record(planInput(), true);
    const read = await t.read();
    expect(read).toMatchObject({
      kind: "pace",
      levels: [
        { level: "shared-week", state: "read", usedPercent: 46, renewsAt: RENEWS, ageMs: 0 },
        { level: "fable-week", state: "read", usedPercent: 10 },
        { level: "five-hour", state: UNKNOWN, reason: "no-readings" },
      ],
      forecast: {
        inputs: { usedPercent: { known: true, value: 46 } },
        measured: { withoutReset: { newWorkStops: { state: "at", open: false } } },
      },
    });
    // Only the signed-in account's readings are asked for.
    expect(t.asked).toEqual([NATIVE]);
  });

  test("asks for the readings since the confirmation of a recorded reset, as recommend does", async () => {
    const confirmedAt = NOW - 14 * 24 * HOUR;
    const t = setup({ promotions: resetConfirmed(confirmedAt) });
    expect(await t.read()).toMatchObject({ kind: "pace", reset: { state: "not-yet" } });
    expect(t.askedSince).toEqual([confirmedAt]);
    // With no reset recorded, or a history that cannot be read, there is nothing to look back for.
    const none = setup();
    await none.read();
    expect(none.askedSince).toEqual([null]);
    const unread = setup({ promotions: "fails" });
    expect(await unread.read()).toMatchObject({
      reset: { state: "none", reason: "promotions-unreadable" },
    });
    expect(unread.askedSince).toEqual([null]);
  });

  test("a look-back for a used reset that cannot be read leaves the levels and marks what is left unknown", async () => {
    const t = setup({
      promotions: resetConfirmed(NOW - 14 * 24 * HOUR),
      history: { ...HISTORY, resetHistory: null },
    });
    expect(await t.read()).toMatchObject({
      levels: [{ level: "shared-week", state: "read", usedPercent: 46 }, {}, {}],
      reset: {
        state: "not-yet",
        left: { known: false, reason: "readings-unknown" },
        lastUsedAt: { known: false, reason: "readings-unknown" },
      },
    });
  });

  test("holds no account id, binding or error text, whatever was read", async () => {
    const t = setup();
    await t.record(planInput(), true);
    for (const result of [
      await t.read(),
      await t.record(planInput()),
      await t.record(planInput(), true),
    ]) {
      const text = JSON.stringify(result);
      expect(text).not.toContain(NATIVE);
      expect(text).not.toContain(BINDING);
      expect(text).not.toMatch(/accountBinding|accountRef|nativeId|subscription/i);
    }
  });

  test("when the readings cannot be read the plan still comes back and the levels say why", async () => {
    const t = setup({ history: "fails" });
    await t.record(planInput(), true);
    const read = await t.read();
    expect(read).toMatchObject({
      kind: "pace",
      plan: { state: "active", name: FABLE_FIRST },
      levels: [
        { level: "shared-week", state: UNKNOWN, reason: "history-unavailable" },
        { level: "fable-week", state: UNKNOWN },
        { level: "five-hour", state: UNKNOWN },
      ],
      verdict: { value: UNKNOWN },
    });
    expect(JSON.stringify(read)).not.toContain("10.0.0.1");
    // Updating test expectation: the history has a fourth part, the look-back for a used reset,
    // and it is null like the other three when nothing can be read.
    expect(NO_PACE_HISTORY).toEqual({
      weekly: null,
      recent: null,
      fableShare: null,
      resetHistory: null,
    });
  });

  test("an unreadable plan history is one fixed reason, with no path in it", async () => {
    const t = setup({ fail: true });
    const expected = { kind: UNKNOWN, reason: "store-unavailable", assembledAt: NOW };
    expect(await t.read()).toEqual(expected);
    expect(await t.record(planInput(), true)).toEqual(expected);
  });

  test("with no account signed in neither command reads or writes", async () => {
    const t = setup({ signedIn: false });
    const expected = { kind: UNKNOWN, reason: "not-signed-in", assembledAt: NOW };
    expect(await t.read()).toEqual(expected);
    expect(await t.record(planInput(), true)).toEqual(expected);
    expect(t.asked).toEqual([]);
  });

  test("a personal daemon read can inspect pace but cannot record a plan", async () => {
    const t = setup({ transports: ["http"] });
    const response = new EventEmitter();
    const reads = Promise.withResolvers<unknown>();
    const writes = Promise.withResolvers<unknown>();

    withDaemonHostReads(response, () => {
      reads.resolve(t.read("mcp"));
      writes.resolve(t.record(planInput(), true, "mcp"));
    });

    expect(await reads.promise).toMatchObject({ kind: "pace", plan: { state: "none" } });
    expect(await writes.promise).toEqual({
      kind: UNKNOWN,
      reason: "untrusted-caller",
      assembledAt: NOW,
      next: expect.stringContaining("personal"),
    });
    expect(t.byBinding.size).toBe(0);
    expect(t.asked).toEqual([NATIVE]);
  });

  test("a caller this process cannot vouch for gets nothing, and nothing is written", async () => {
    const t = setup({ transports: ["http"] });
    const expected = { kind: UNKNOWN, reason: "untrusted-caller", assembledAt: NOW };
    expect(await t.read("mcp")).toEqual(expected);
    expect(await t.record(planInput(), true, "mcp")).toEqual({
      ...expected,
      next: expect.stringContaining("personal"),
    });
    expect(t.byBinding.size).toBe(0);
    expect(t.asked).toEqual([]);
  });
});
