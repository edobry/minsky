import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { AnswerPath } from "@minsky/domain/ask/types";
import type { Request, Response } from "express";
import { pacePlanSchema, type StoredPacePlan } from "@minsky/domain/capacity/pace-plan";
import { NO_PACE_HISTORY } from "@minsky/domain/capacity/pace-history";
import { createMcpAuthGate } from "../../../commands/mcp/start-command";
import { hasPersonalPaceRequest, withDaemonHostReads } from "../../../mcp/transport-locality";
import { createSharedCommandRegistry } from "../command-registry";
import {
  CAPACITY_PACE_PLAN_COMMAND_ID,
  registerCapacityPaceCommands,
  type PaceCommandDeps,
} from "./capacity-pace";

const NOW = Date.parse("2026-03-14T11:30:00Z");
const CHOSEN = NOW - 60_000;
const END = NOW + 86_400_000;
const ASK = "11111111-2222-4333-8444-555555555555";
const PROJECT = "33333333-2222-4111-8444-555555555555";
const LABEL = "Share with workers, keep 5% for me";
const OPTION = "share-reserve-five";
const TOOL = "capacity_pace-plan";
const UNTRUSTED_CALLER = "untrusted-caller";
const WHEN = new Date(CHOSEN).toISOString();

const proposal = pacePlanSchema.parse({
  name: LABEL,
  why: LABEL,
  strategy: "other",
  setBy: "Eugene",
  source: { kind: "ask", id: ASK, at: CHOSEN },
  ask: "ask#12",
  chosenAt: CHOSEN,
  validUntil: END,
  reservePoints: 5,
  stopLinePercent: 95,
});

function evidence() {
  return {
    project: PROJECT,
    superseded: false,
    ask: {
      id: ASK,
      shortId: "ask#12",
      projectId: PROJECT,
      kind: "direction.decide" as const,
      routingTarget: "operator",
      state: "closed" as const,
      respondedAt: WHEN,
      closedAt: WHEN,
      createdAt: new Date(CHOSEN - 5_000).toISOString(),
      options: [
        { value: OPTION, label: LABEL },
        { value: "share-no-reserve", label: "Share with workers, no personal reserve" },
        { value: "personal-week", label: "Keep this week for me" },
      ],
      response: {
        responder: "operator",
        answeredVia: "cockpit-remote" as AnswerPath,
        payload: { chosen: OPTION, option: OPTION },
      },
      metadata: {},
    },
  };
}

function reading(observedAt: number) {
  return {
    observedAt,
    receivedAt: observedAt,
    limitId: "claude",
    scope: "all",
    durationMinutes: 10_080,
    resetAt: END,
    usedPercent: 36,
  };
}

function setup() {
  const rows: StoredPacePlan[] = [];
  const registry = createSharedCommandRegistry();
  const state = {
    now: NOW,
    account: { nativeId: "invented-account", binding: "0123456789abcdef" },
    decision: evidence(),
    revoked: false,
    weekly: [reading(CHOSEN - 1000), reading(NOW)],
  };
  let afterDecision = () => {};
  let onAccount = () => {};
  const deps: PaceCommandDeps = {
    env: () => ({}),
    transports: () => new Set(["http"]),
    now: () => state.now,
    source: {
      account: async () => {
        onAccount();
        return state.account;
      },
      plans: () => ({
        history: async () => [...rows],
        async record() {
          throw new Error("Unexpected local record");
        },
        async recordIfUnchanged(_binding, now, plan, guard) {
          if (
            !(await guard.revalidate()) ||
            !guard.authorized() ||
            guard.previous !== (rows.at(-1) ?? null)
          )
            return null;
          const stored = { seq: rows.length + 1, recordedAt: now, plan };
          rows.push(stored);
          return stored;
        },
      }),
      history: async () => ({ ...NO_PACE_HISTORY, weekly: state.weekly }),
      promotions: async () => [],
      linkFor: async () => () => undefined,
    },
    decision: async () => {
      const snapshot = structuredClone(state.decision);
      afterDecision();
      return snapshot;
    },
  };
  registerCapacityPaceCommands(registry, () => deps);
  const command = registry.getCommand(CAPACITY_PACE_PLAN_COMMAND_ID);
  if (!command) throw new Error("Missing pace command");
  const run = async (params: object = { plan: proposal }, local = true, name = TOOL) => {
    const key = crypto.randomUUID();
    const gate = createMcpAuthGate(key, { current: undefined }, local);
    const response = new EventEmitter();
    const result = Promise.withResolvers<unknown>();
    onAccount = () => {
      if (state.revoked) response.emit("close");
    };
    const req = {
      header: () => `Bearer ${key}`,
      method: "POST",
      body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: params } },
    };
    await gate(req as unknown as Request, response as unknown as Response, () => {
      result.resolve(command.execute(params, { interface: "mcp" }));
    });
    try {
      return (await result.promise) as Record<string, unknown>;
    } finally {
      response.emit("finish");
    }
  };
  return {
    run,
    rows,
    state,
    onDecision: (f: () => void) => {
      afterDecision = f;
    },
  };
}

describe("personal daemon pace plan", () => {
  test("the authenticated command previews the signed-in week without writing", async () => {
    const { run, rows } = setup();
    const result = await run();
    expect(result).toMatchObject({ kind: "preview", plan: proposal, replaces: null });
    expect(result.confirmation).toEqual(expect.any(String));
    expect(rows).toEqual([]);
  });

  test("the prior plan and a lost reply survive confirmation and replay", async () => {
    const { run, rows } = setup();
    const prior = {
      seq: 1,
      recordedAt: CHOSEN - 5000,
      plan: pacePlanSchema.parse({
        name: "Earlier",
        why: "A previous decision",
        setBy: "Eugene",
        strategy: "other",
        chosenAt: CHOSEN - 5000,
      }),
    };
    rows.push(prior);
    const { confirmation } = await run();
    const params = { plan: proposal, execute: true, confirmation };
    const result = await run(params);
    expect(result).toMatchObject({ kind: "recorded", plan: proposal, recordedAt: NOW });
    expect(await run(params)).toMatchObject({ kind: "already-recorded" });
    expect(rows).toEqual([prior, { seq: 2, recordedAt: NOW, plan: proposal }]);
  });

  test("a newer direction during the final account read stops this confirmation", async () => {
    const { run, rows, onDecision, state } = setup();
    const { confirmation } = await run();
    onDecision(() => {
      state.decision.superseded = true;
    });
    const result = await run({ plan: proposal, execute: true, confirmation });
    expect(result).toMatchObject({ kind: "unknown" });
    expect(rows).toEqual([]);
  });

  test("a separate read scope cannot inherit the outer plan operation", async () => {
    const { run, onDecision } = setup();
    const grants: boolean[] = [];
    onDecision(() => {
      grants.push(hasPersonalPaceRequest());
      const reader = new EventEmitter();
      withDaemonHostReads(reader, () => grants.push(hasPersonalPaceRequest()));
      reader.emit("finish");
      grants.push(hasPersonalPaceRequest());
    });
    await run();
    expect(grants).toEqual([true, false, true]);
    expect(hasPersonalPaceRequest()).toBe(false);
  });

  test("a closed response cannot write after the account check", async () => {
    const { run, rows, state } = setup();
    const { confirmation } = await run();
    state.revoked = true;
    expect(await run({ plan: proposal, execute: true, confirmation })).toMatchObject({
      reason: UNTRUSTED_CALLER,
    });
    expect(rows).toEqual([]);
  });

  test("a pending privileged request cannot lend its permission to another call", async () => {
    const { run, rows } = setup();
    const { confirmation } = await run();
    const params = { plan: proposal, execute: true, confirmation };
    const [authorized, other] = await Promise.all([run(params), run(params, false)]);
    expect(authorized).toMatchObject({ kind: "recorded" });
    expect(other).toMatchObject({ reason: UNTRUSTED_CALLER });
    expect(rows).toHaveLength(1);
  });

  test.each([
    [
      "different binding",
      (s: State) => {
        s.account.binding = "9876543210abcdef";
      },
    ],
    [
      "new direction",
      (s: State) => {
        s.decision.superseded = true;
      },
    ],
    [
      "different response",
      (s: State) => {
        s.decision.ask.response.payload.option = "personal-week";
      },
    ],
    [
      "unverified origin",
      (s: State) => {
        s.decision.ask.response.answeredVia = "mcp";
      },
    ],
    [
      "edited option",
      (s: State) => {
        s.decision.ask.options = s.decision.ask.options.map((option) =>
          option.value === OPTION ? { ...option, label: "Keep 2%" } : option
        );
      },
    ],
    [
      "later period",
      (s: State) => {
        s.weekly = s.weekly.map((row) =>
          row.observedAt === NOW ? { ...row, resetAt: END + 86_400_000 } : row
        );
      },
    ],
    [
      "missing past evidence",
      (s: State) => {
        s.weekly.shift();
      },
    ],
    [
      "expired week",
      (s: State) => {
        s.now = END;
      },
    ],
  ] as const)("a %s after preview stops recording", async (_label, change) => {
    const { run, state, rows } = setup();
    const { confirmation } = await run();
    expect(confirmation).toEqual(expect.any(String));
    change(state);
    const denied = await run({ plan: proposal, execute: true, confirmation });
    expect(denied).toMatchObject({ kind: "unknown", next: expect.any(String) });
    expect(JSON.stringify(denied)).not.toContain(state.account.nativeId);
    expect(rows).toEqual([]);
  });

  test("a valid confirmation is tied to its plan, prior state and personal operation", async () => {
    const { run, rows } = setup();
    const { confirmation } = await run();
    const params = { plan: proposal, execute: true, confirmation };
    expect(await run({ ...params, confirmation: undefined })).toMatchObject({ kind: "unknown" });
    expect(await run({ ...params, plan: { ...proposal, dailySharePoints: 10 } })).toMatchObject({
      kind: "unknown",
    });
    expect(await run(params, false)).toMatchObject({ reason: UNTRUSTED_CALLER });
    expect(await run(params, true, "capacity_pace")).toMatchObject({ reason: UNTRUSTED_CALLER });
    const other = { seq: 1, recordedAt: CHOSEN - 1, plan: { ...proposal, source: null } };
    rows.push(other);
    expect(await run(params)).toMatchObject({ kind: "unknown", next: expect.any(String) });
    expect(rows).toEqual([other]);
  });
});

type State = ReturnType<typeof setup>["state"];
