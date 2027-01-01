import { describe, expect, test } from "bun:test";
import { TEXT_LIMIT } from "../../compact-note/after-compaction";
import { createWorkingMemory } from "./service";
import type { Checkpoint, Evidence, Repository } from "./contract";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const scope = {
  principalId: id(1),
  projectId: id(2),
  assignmentId: id(3),
  registerId: id(4),
  area: "memory",
};
const owner = { holderId: id(5), holderApp: "codex", tenure: 1, appointmentRevision: 4 };
const position = {
  workspaceId: id(6),
  workspaceRevision: 1,
  taskId: "mt#12",
  taskRevision: 3,
  instructionRevision: 2,
  verifiedThrough: id(7),
};
const facts: Evidence["facts"] = [
  { kind: "goal", id: id(11), version: 1, text: "Finish the lighthouse repair." },
  { kind: "constraint", id: id(12), version: 3, text: "Keep the lamp lit." },
  { kind: "decision", id: id(13), version: 1, text: "Use brass.", reason: "It resists salt." },
  { kind: "open", id: id(14), version: 1, text: "Check the hinge." },
  { kind: "observed", id: id(15), version: 1, text: "The paint was drying." },
  { kind: "authority", id: id(16), version: 1 },
  { kind: "next", id: id(17), version: 2, text: "Verify the hinge moves." },
];

const save = { action: "save", expectedRevision: 0 };
const resume = { action: "resume" };
const transfer = { action: "transfer", expectedRevision: 1 };
const unavailable = { state: "verify" } as const;

function fixture() {
  const rows: Checkpoint[] = [];
  const supplied: unknown[] = facts;
  const state = {
    now: 100,
    permit: {
      scope,
      owner,
      actor: "parent",
      generation: id(8),
      expiresAtMs: 200,
      operation: save,
    } as Record<string, unknown>,
    evidence: {
      scope,
      owner,
      position,
      facts: supplied,
      complete: true,
      visible: true,
      active: true,
    },
    lookups: 0,
    transactions: 0,
    afterRead: () => {},
    afterCommit: () => {},
  };
  const repository: Repository = {
    async run(_permit, fresh, decide) {
      state.transactions++;
      const choice = await decide(rows.at(-1) ?? null, async () => {
        state.lookups++;
        const view = structuredClone(state.evidence);
        state.afterRead();
        return view;
      });
      if (!fresh()) throw new Error("revoked");
      if (choice.append) rows.push(structuredClone(choice.append));
      state.afterCommit();
      return choice.result;
    },
  };
  function call(input: object, grant: object = input) {
    state.permit.operation = grant;
    const run = createWorkingMemory({
      nowMs: () => state.now,
      current: () => state.permit,
      repository,
    });
    return run(input);
  }
  return { rows, state, call };
}

describe("assignment working memory", () => {
  test("a fresh reader resolves the ordered pointers, without persisting private prose", async () => {
    const { rows, state, call } = fixture();
    expect(await call(save)).toEqual({ state: "saved", revision: 1 });
    expect(state.lookups).toBe(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ scope, owner, revision: 1, writtenAtMs: 100, position });
    for (const fact of facts) {
      if ("text" in fact) expect(JSON.stringify(rows)).not.toContain(fact.text);
    }
    expect(JSON.stringify(rows)).not.toContain("resists salt");
    const result = await call(resume);
    expect(result.state).toBe("resumed");
    if (result.state !== "resumed") throw new Error("missing checkpoint");
    expect(result.revision).toBe(1);
    expect(result.position).toEqual(position);
    expect(result.facts).toEqual(facts);
    expect(result.warning).toContain("permissions");
    expect(result.warning).toContain("running");
    expect(state.lookups).toBe(2);
    expect(rows).toHaveLength(1);
  });

  test("an ambiguous caller or a forged selector never enters storage", async () => {
    const { state, call } = fixture();
    expect(await call({ ...save, owner }, save)).toEqual(unavailable);
    expect(await call(save, resume)).toEqual(unavailable);
    state.permit.actor = "worker";
    expect(await call(save)).toEqual(unavailable);
    expect(state.transactions).toBe(0);
  });

  test("a source change withholds every field", async () => {
    const { state, call } = fixture();
    await call(save);
    state.evidence.facts = facts.map((fact) =>
      fact.kind === "constraint" ? { ...fact, version: 4 } : fact
    );
    expect(await call(resume)).toEqual(unavailable);
  });

  test("only an explicit revision-bound handover changes who can see the work", async () => {
    const { state, rows, call } = fixture();
    await call(save);
    const successor = {
      ...owner,
      holderId: id(40),
      holderApp: "antigravity",
      tenure: 2,
      appointmentRevision: 8,
    };
    state.permit.owner = successor;
    state.evidence.owner = successor;
    expect(await call(resume)).toEqual(unavailable);
    expect(await call({ action: "save", expectedRevision: 1 })).toEqual(unavailable);
    expect(await call(transfer)).toEqual(unavailable);
    expect(await call(transfer, { ...transfer, from: successor })).toEqual(unavailable);
    expect(await call(transfer, { ...transfer, from: owner })).toEqual({
      state: "transferred",
      revision: 2,
    });
    expect(await call(transfer, { ...transfer, from: owner })).toEqual(unavailable);
    expect(await call(resume)).toMatchObject({ state: "resumed", revision: 2, facts });
    state.permit.owner = owner;
    state.evidence.owner = owner;
    expect(await call(resume)).toEqual(unavailable);
    const returned = { ...owner, tenure: 3, appointmentRevision: 10 };
    state.permit.owner = returned;
    state.evidence.owner = returned;
    expect(await call(resume)).toEqual(unavailable);
    const back = { action: "transfer", expectedRevision: 2 };
    expect(await call(back, { ...back, from: successor })).toMatchObject({ state: "transferred" });
    expect(await call(resume)).toMatchObject({ state: "resumed", revision: 3, facts });
    expect(rows.map((row) => row.owner.tenure)).toEqual([1, 2, 3]);
  });

  test("an appointment revision change fences the old grant without stranding the owner", async () => {
    const { state, call } = fixture();
    await call(save);
    const current = { ...owner, appointmentRevision: owner.appointmentRevision + 2 };
    state.permit.owner = current;
    state.evidence.owner = current;
    expect(await call(resume)).toEqual(unavailable);
    const refresh = { action: "save", expectedRevision: 1 };
    expect(await call(refresh)).toEqual({ state: "saved", revision: 2 });
    expect(await call(resume)).toMatchObject({ state: "resumed", revision: 2 });
    state.permit.owner = owner;
    state.evidence.owner = owner;
    expect(await call({ action: "save", expectedRevision: 2 })).toEqual(unavailable);
  });

  test("another subject cannot resolve the private sources", async () => {
    for (const change of [
      { principalId: id(31) },
      { projectId: id(32) },
      { assignmentId: id(33) },
      { registerId: id(34) },
      { area: "delivery" },
    ]) {
      const { state, call } = fixture();
      await call(save);
      state.permit.scope = { ...scope, ...change };
      state.evidence.scope = { ...scope, ...change };
      expect(await call(resume)).toEqual(unavailable);
      expect(state.lookups).toBe(1);
    }
    for (const change of [
      { holderId: id(31) },
      { holderApp: "antigravity" },
      { tenure: 2 },
      { appointmentRevision: 5 },
    ]) {
      const { state, call } = fixture();
      await call(save);
      state.permit.owner = { ...owner, ...change };
      state.evidence.owner = { ...owner, ...change };
      expect(await call(resume)).toEqual(unavailable);
      expect(state.lookups).toBe(1);
    }
  });

  test("incomplete, stale or hidden evidence never exposes a partial brief", async () => {
    const { state, call } = fixture();
    await call(save);
    const original = state.evidence;
    for (const change of [
      { complete: false },
      { visible: false },
      { active: false },
      { position: { ...position, instructionRevision: 9 } },
      { position: { ...position, verifiedThrough: id(90) } },
      { position: { ...position, workspaceId: id(50) } },
      { position: { ...position, taskRevision: 4 } },
      { owner: { ...owner, tenure: 7 } },
      { scope: { ...scope, area: "other" } },
      { facts: facts.slice(1) },
      { facts: facts.toReversed() },
      {
        facts: facts.map((fact) => (fact.kind === "open" ? { ...fact, text: "Different" } : fact)),
      },
    ]) {
      state.evidence = { ...original, ...change };
      expect(await call(resume)).toEqual(unavailable);
    }
    state.evidence = original;
    expect(await call(resume)).toMatchObject({ state: "resumed", facts });
  });

  test("invalid or over-budget snapshots never become active", async () => {
    for (const invalid of [
      facts.slice(1),
      facts.slice(0, -1),
      [...facts, facts[1]],
      facts.map((fact) =>
        fact.kind === "authority" ? { ...fact, text: "already approved" } : fact
      ),
      facts.map((fact) =>
        fact.kind === "constraint" ? { ...fact, text: "界".repeat(3500) } : fact
      ),
      facts.map((fact) => (fact.kind === "goal" ? { ...fact, text: "x".repeat(200_000) } : fact)),
    ]) {
      const { state, rows, call } = fixture();
      state.evidence.facts = invalid;
      expect(await call(save)).toEqual(unavailable);
      expect(rows).toHaveLength(0);
    }
  });

  test("loss during a read or just before return withholds the whole result", async () => {
    for (const stage of ["afterRead", "afterCommit"] as const) {
      const { state, call } = fixture();
      await call(save);
      state[stage] = () => {
        state.permit.generation = id(90);
      };
      expect(await call(resume)).toEqual(unavailable);
    }
    const { state, rows, call } = fixture();
    state.afterRead = () => {
      state.now = 200;
    };
    expect(await call(save)).toEqual(unavailable);
    expect(rows).toHaveLength(0);
  });

  test("a lost outcome requires a new read and no automatic replay", async () => {
    const { state, rows, call } = fixture();
    state.afterCommit = () => {
      throw new Error("private marker");
    };
    expect(await call(save)).toEqual(unavailable);
    expect(state.transactions).toBe(1);
    expect(rows).toHaveLength(1);
    state.afterCommit = () => {};
    expect(await call(resume)).toMatchObject({ state: "resumed", revision: 1 });
    const row = rows[0];
    if (row?.state !== "active") throw new Error("checkpoint absent");
    row.digest = "a".repeat(64);
    expect(await call(resume)).toEqual(unavailable);
  });

  test("returned failures cannot pass caller annotations to an unrelated host", async () => {
    const denied = await fixture().call(resume);
    try {
      Reflect.set(denied, "clientNote", "first host private note");
      expect(await fixture().call(resume)).toEqual(unavailable);
    } finally {
      Reflect.deleteProperty(denied, "clientNote");
    }
  });

  test("a handover checks the original sources again before changing ownership", async () => {
    const { state, rows, call } = fixture();
    await call(save);
    const grant = { ...transfer, from: owner };
    const successor = { ...owner, holderId: id(43), appointmentRevision: 5, tenure: 2 };
    state.permit.owner = successor;
    state.evidence.owner = successor;
    state.evidence.position = {
      ...position,
      instructionRevision: position.instructionRevision + 1,
    };
    expect(await call(transfer, grant)).toEqual(unavailable);
    state.evidence.position = position;
    state.evidence.visible = false;
    expect(await call(transfer, grant)).toEqual(unavailable);
    expect(rows).toHaveLength(1);
    state.evidence.visible = true;
    expect(await call(transfer, grant)).toEqual({ state: "transferred", revision: 2 });
  });

  test("a full UTF-8 packet is accepted, a single extra byte withholds every field", async () => {
    const { state, rows, call } = fixture();
    await call(save);
    const initial = await call(resume);
    expect(initial.state).toBe("resumed");
    const room = TEXT_LIMIT - Buffer.byteLength(JSON.stringify(initial), "utf8");
    const extra = "界".repeat(Math.floor(room / 3)) + "x".repeat(room % 3);
    const expanded = (suffix: string) =>
      facts.map((fact) =>
        fact.kind === "constraint" ? { ...fact, text: fact.text + suffix } : fact
      );
    state.evidence.facts = expanded(extra);
    expect(await call({ action: "save", expectedRevision: 1 })).toMatchObject({ state: "saved" });
    const full = await call(resume);
    expect(full).toMatchObject({ state: "resumed", facts: expanded(extra) });
    expect(Buffer.byteLength(JSON.stringify(full), "utf8")).toBe(TEXT_LIMIT);
    state.evidence.facts = expanded(`${extra}x`);
    expect(await call({ action: "save", expectedRevision: 2 })).toEqual(unavailable);
    expect(await call(resume)).toEqual(unavailable);
    expect(rows).toHaveLength(2);
  });

  test("the same holder may withdraw stale work without re-reading hidden evidence", async () => {
    const { state, rows, call } = fixture();
    await call(save);
    state.evidence.visible = false;
    const retire = { action: "retire", expectedRevision: 1 };
    const current = { ...owner, appointmentRevision: 6 };
    for (const change of [{ tenure: 2 }, { holderId: id(31) }, { holderApp: "antigravity" }]) {
      state.permit.owner = { ...current, ...change };
      expect(await call(retire)).toEqual(unavailable);
    }
    state.permit.owner = current;
    expect(await call(retire)).toEqual({ state: "retired", revision: 2 });
    expect(rows[1]).toMatchObject({ owner: current, state: "retired" });
    expect(state.lookups).toBe(1);
  });

  test("a successor needs the verified predecessor even after a transfer was cancelled", async () => {
    const { state, rows, call } = fixture();
    await call(save);
    const successor = { ...owner, holderId: id(44), tenure: 2, appointmentRevision: 8 };
    state.permit.owner = successor;
    state.evidence.owner = successor;
    const current = { ...owner, appointmentRevision: 6 };
    for (const change of [
      { tenure: 2 },
      { holderId: id(42) },
      { holderApp: "antigravity" },
      { appointmentRevision: 3 },
      { appointmentRevision: 8 },
    ]) {
      const from = { ...current, ...change };
      expect(await call(transfer, { ...transfer, from })).toEqual(unavailable);
    }
    expect(rows).toHaveLength(1);
    expect(await call(transfer, { ...transfer, from: current })).toEqual({
      state: "transferred",
      revision: 2,
    });
    expect(await call(resume)).toMatchObject({ state: "resumed", revision: 2 });
  });

  test("only one change can use a revision and retirement is final", async () => {
    const { rows, call } = fixture();
    await call(save);
    expect(await call(save)).toEqual(unavailable);
    expect(await call({ action: "retire", expectedRevision: 1 })).toEqual({
      state: "retired",
      revision: 2,
    });
    expect(await call(resume)).toEqual(unavailable);
    expect(await call({ action: "save", expectedRevision: 2 })).toEqual(unavailable);
    expect(rows).toHaveLength(2);
  });
});
