import { describe, expect, test } from "bun:test";
import { computeArgFingerprint } from "../transcripts/tool-call-projection-fields";
import { mineClusters } from "./sequence-mining";
import { toilMinerTick, type ToilMinerTickDeps } from "./toil-miner-tick";

const BASH = "Bash";
const EXEC = "session_exec";
const INPUT = computeArgFingerprint({ command: "rg pear orchard" });
const SECOND = computeArgFingerprint({ command: "rg apple orchard" });
const A = "invented-orchard";
const B = "invented-garden";
const C = "invented-field";

function row(agentSessionId: string, toolName = BASH, argFingerprint = INPUT, ordinal = 0) {
  return {
    agentSessionId,
    toolName,
    server: toolName === EXEC ? "minsky" : null,
    argFingerprint,
    turnIndex: 1,
    ordinal,
  };
}

// Return only selected fields, so a missing server in the real select cannot pass unnoticed.
function projection(rows: ReturnType<typeof row>[] | null, fail = false) {
  const selections: string[][] = [];
  const inserts: unknown[] = [];
  const db = {
    select(fields: Record<string, unknown>) {
      const names = Object.keys(fields);
      selections.push(names);
      return {
        from: () => ({
          where: () => ({
            orderBy: async () => {
              if (fail) throw new Error("synthetic read failure");
              return rows?.map((r) =>
                Object.fromEntries(Object.entries(r).filter(([name]) => names.includes(name)))
              );
            },
          }),
          orderBy: () => ({ limit: async () => [] }),
        }),
      };
    },
    insert: () => ({
      values: async (record: unknown) => {
        inserts.push(record);
      },
    }),
  };
  return { db: db as unknown as ToilMinerTickDeps["db"], selections, inserts };
}

const EMPTY = {
  observedCalls: 0,
  comparableCalls: 0,
  unsupportedCalls: 0,
  conversations: 0,
  distinctInputs: 0,
  recurringInputs: 0,
  recurringCalls: 0,
  recurringConversations: 0,
};

describe("projected command recurrence", () => {
  test("standalone inputs qualify without a single sequence or a second query", async () => {
    const source = projection([row(A), row(B), row(C)]);
    const result = await mineClusters(source.db);
    expect(result.clusters).toEqual([]);
    expect(result.turnsScanned).toBe(3);
    expect(source.selections).toHaveLength(1);
    expect(result.commandRecurrence).toEqual({
      projectedCalls: 3,
      minFrequency: 3,
      minConversations: 2,
      Bash: {
        observedCalls: 3,
        comparableCalls: 3,
        unsupportedCalls: 0,
        conversations: 3,
        distinctInputs: 1,
        recurringInputs: 1,
        recurringCalls: 3,
        recurringConversations: 3,
      },
      session_exec: EMPTY,
    });
  });

  test("overlapping windows do not multiply calls, groups or distinct conversations", async () => {
    const rows = [A, B].flatMap((id) =>
      [INPUT, INPUT, SECOND, SECOND].map((fp, i) => row(id, EXEC, fp, i))
    );
    const result = await mineClusters(projection(rows).db, { minFrequency: 2 });
    expect(result.clusters.map((c) => c.frequency).sort()).toEqual([2, 4, 6]);
    expect(result.commandRecurrence?.session_exec).toEqual({
      observedCalls: 8,
      comparableCalls: 8,
      unsupportedCalls: 0,
      conversations: 2,
      distinctInputs: 2,
      recurringInputs: 2,
      recurringCalls: 8,
      recurringConversations: 2,
    });
  });

  test("the configured floors apply per input and source, never pooled by name", async () => {
    const rows = [row(A), row(A, BASH, INPUT, 1), row(B), row(C, EXEC)];
    const source = projection(rows);
    const ordinary = await mineClusters(source.db);
    expect(ordinary.commandRecurrence?.Bash.recurringCalls).toBe(3);
    expect(ordinary.commandRecurrence?.session_exec.recurringCalls).toBe(0);
    for (const opts of [{ minFrequency: 4 }, { minSessions: 3 }]) {
      const result = await mineClusters(source.db, opts);
      expect(result.commandRecurrence?.Bash.recurringInputs).toBe(0);
      expect(result.commandRecurrence?.Bash.recurringConversations).toBe(0);
    }
  });

  test("reports gaps without pooling foreign servers, missing inputs or missing conversations", async () => {
    const rows = [
      row(A),
      row(B),
      { ...row(C), server: "invented-server" },
      row(A, EXEC),
      row(B, EXEC),
      { ...row(C, EXEC), server: null },
      row(A, BASH, ""),
      row(B, BASH, "invalid"),
      row(C, BASH, computeArgFingerprint(null)),
      row(C, BASH, computeArgFingerprint({})),
      row(""),
      row(C, "Read"),
    ];
    const { commandRecurrence: report } = await mineClusters(projection(rows).db);
    expect(report?.projectedCalls).toBe(12);
    expect(report?.Bash).toEqual({
      ...EMPTY,
      observedCalls: 8,
      comparableCalls: 2,
      unsupportedCalls: 6,
      conversations: 2,
      distinctInputs: 1,
    });
    expect(report?.session_exec).toEqual({
      ...EMPTY,
      observedCalls: 3,
      comparableCalls: 2,
      unsupportedCalls: 1,
      conversations: 2,
      distinctInputs: 1,
    });
    for (const privateValue of [INPUT, "invented", "invalid"]) {
      expect(JSON.stringify(report)).not.toContain(privateValue);
    }
  });

  test("empty and unavailable projection windows remain different", async () => {
    const empty = await mineClusters(projection([]).db);
    expect(empty.commandRecurrence?.projectedCalls).toBe(0);
    expect(empty.commandRecurrence?.Bash).toEqual(EMPTY);
    for (const source of [projection(null), projection([], true)]) {
      const missing = await mineClusters(source.db);
      expect(missing.commandRecurrence).toBeNull();
      expect(missing.clusters).toEqual([]);
    }
  });
});

async function runTick(rows: ReturnType<typeof row>[]) {
  const source = projection(rows);
  const events: unknown[] = [];
  const candidates: unknown[] = [];
  const deps: ToilMinerTickDeps = {
    db: source.db,
    taskService: {} as ToilMinerTickDeps["taskService"],
    cognitionProvider: {} as ToilMinerTickDeps["cognitionProvider"],
    taskSimilarityService: {} as ToilMinerTickDeps["taskSimilarityService"],
    ledgerService: {
      reconcileVerdicts: async () => ({ accepted: 0, rejected: 0 }),
      recordSuppressedBatch: async () => {},
      shouldPropose: async () => ({ propose: true }),
      recordSuppressedByBudget: async () => {},
      recordSuperseded: async () => {},
      recordProposed: async () => {},
    },
    analyzeClustersFn: async (_provider, clusters) => {
      candidates.push(...clusters);
      return new Map();
    },
    completionLogger: {
      info: (_message, event) => {
        events.push(event);
      },
    },
  };
  const counters = await toilMinerTick(deps);
  return { counters, candidates, events, source };
}

test("the normal tick emits only aggregates, without new proposal candidates or ledger fields", async () => {
  const { counters, candidates, events, source } = await runTick([row(A), row(B), row(C)]);
  expect(counters.commandRecurrence?.Bash.recurringCalls).toBe(3);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ commandRecurrence: counters.commandRecurrence });
  expect(candidates).toEqual([]);
  expect(counters.proposalsGenerated).toBe(0);
  expect(source.selections).toHaveLength(2);
  expect(source.inserts).toHaveLength(1);
  expect(source.inserts[0]).not.toHaveProperty("commandRecurrence");
  for (const marker of [INPUT, A, B, C]) expect(JSON.stringify(events)).not.toContain(marker);
});

test("unavailable identity and empty structured inputs cannot contribute support", async () => {
  const rows = [
    row(A),
    row(B),
    { ...row(C), agentSessionId: undefined } as unknown as ReturnType<typeof row>,
    ...[A, B, C].map((id) => row(id, EXEC, computeArgFingerprint([]))),
  ];
  const result = await mineClusters(projection(rows).db);
  expect(result.commandRecurrence?.Bash).toMatchObject({ unsupportedCalls: 1, recurringInputs: 0 });
  expect(result.commandRecurrence?.session_exec).toMatchObject({
    unsupportedCalls: 3,
    recurringInputs: 0,
  });
});

test("extra isolated calls change the counter but leave an existing candidate byte-for-byte intact", async () => {
  const pairs = [A, B, C].flatMap((id) => [row(id, "Read", SECOND), row(id, BASH, INPUT, 1)]);
  const plain = await runTick(pairs);
  const extended = await runTick([...pairs, ...["p", "q", "r"].map((id) => row(id, EXEC))]);
  expect(plain.candidates).toHaveLength(1);
  expect(plain.candidates[0]).toMatchObject({ toolSequence: ["Read", BASH], frequency: 3 });
  expect(extended.candidates).toEqual(plain.candidates);
  expect(plain.counters.commandRecurrence?.session_exec.recurringCalls).toBe(0);
  expect(extended.counters.commandRecurrence?.session_exec.recurringCalls).toBe(3);
  expect(extended.counters.clustersSentToLlm).toBe(1);
  expect(extended.source.selections).toHaveLength(2);
});
