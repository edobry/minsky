import { describe, expect, test } from "bun:test";
import { TEXT_LIMIT } from "../../compact-note/after-compaction";
import {
  facts,
  fixture,
  id,
  owner,
  position,
  resume,
  save,
  scope,
  transfer,
  unavailable,
} from "./service.fixture";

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
    expect(await call(resume)).toEqual({ state: "resumed", revision: 1 });
    const result = state.received[0];
    if (!result) throw new Error("missing checkpoint");
    expect(result.state).toBe("resumed");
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

  // mt#7231: a database withdrawal may commit before a cached permit changes.
  test("a competing withdrawal on unlock can never precede a private handoff", async () => {
    const { state, call } = fixture();
    await call(save);
    const events: string[] = [];
    state.accept = () => {
      events.push("handoff");
      return true;
    };
    state.afterCommit = () => {
      events.push("withdrawal");
      state.evidence.visible = false;
    };
    const receipt = await call(resume);
    expect(events).toEqual(["handoff", "withdrawal"]);
    expect(receipt).toEqual({ state: "resumed", revision: 1 });
    expect(state.received).toMatchObject([{ facts, position }]);
    expect(await call(resume)).toEqual(unavailable);
    expect(state.received).toHaveLength(1);
  });

  test("a withdrawal before the locked read defeats an unchanged permit", async () => {
    const { state, call } = fixture();
    await call(save);
    const original = structuredClone(state.permit);
    state.evidence.visible = false;
    expect(await call(resume)).toEqual(unavailable);
    expect(state.permit.generation).toBe(original.generation);
    expect(state.received).toHaveLength(0);
  });

  test("refused delivery never returns the private facts to the caller", async () => {
    const { state, call } = fixture();
    await call(save);
    state.accept = () => false;
    expect(await call(resume)).toEqual(unavailable);
    expect(state.received).toHaveLength(0);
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
    expect(await call(resume)).toEqual({ state: "resumed", revision: 2 });
    expect(state.received.at(-1)).toMatchObject({ revision: 2, facts });
    state.permit.owner = owner;
    state.evidence.owner = owner;
    expect(await call(resume)).toEqual(unavailable);
    const returned = { ...owner, tenure: 3, appointmentRevision: 10 };
    state.permit.owner = returned;
    state.evidence.owner = returned;
    expect(await call(resume)).toEqual(unavailable);
    const back = { action: "transfer", expectedRevision: 2 };
    expect(await call(back, { ...back, from: successor })).toMatchObject({ state: "transferred" });
    expect(await call(resume)).toEqual({ state: "resumed", revision: 3 });
    expect(state.received.at(-1)).toMatchObject({ revision: 3, facts });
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
    expect(state.received).toHaveLength(0);
    expect(await call(resume)).toEqual({ state: "resumed", revision: 1 });
    expect(state.received[0]?.facts).toEqual(facts);
  });

  // mt#7231: a host asserting complete still has to account for each category.
  test.each([
    ["constraint", "no-constraints"],
    ["decision", "no-decisions"],
    ["observed", "no-running-work"],
  ] as const)("missing %s evidence differs from a verified absence", async (kind, absence) => {
    const { state, rows, call } = fixture();
    const rest = facts.filter((fact) => fact.kind !== kind);
    const marker = { kind: absence, id: id(40), version: 1 };
    for (const invalid of [
      rest,
      [...facts, marker],
      [...rest, marker, { ...marker, id: id(41) }],
      [...rest, { ...marker, text: "Unverified" }],
    ]) {
      state.evidence.facts = invalid;
      expect(await call(save)).toEqual(unavailable);
      expect(rows).toHaveLength(0);
    }
    state.evidence.facts = [...rest, marker];
    expect(await call(save)).toEqual({ state: "saved", revision: 1 });
    expect(await call(resume)).toEqual({ state: "resumed", revision: 1 });
    expect(state.received[0]?.facts).toEqual([...rest, marker]);
    state.evidence.facts = [...rest, { ...marker, version: 2 }];
    expect(await call(resume)).toEqual(unavailable);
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
      // Late revocation suppresses the receipt. It cannot recall an earlier protected handoff.
      expect(state.received).toHaveLength(stage === "afterRead" ? 0 : 1);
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
    expect(await call(resume)).toEqual({ state: "resumed", revision: 1 });
    const initial = state.received[0];
    expect(initial?.state).toBe("resumed");
    const room = TEXT_LIMIT - Buffer.byteLength(JSON.stringify(initial), "utf8");
    const extra = "界".repeat(Math.floor(room / 3)) + "x".repeat(room % 3);
    const expanded = (suffix: string) =>
      facts.map((fact) =>
        fact.kind === "constraint" ? { ...fact, text: fact.text + suffix } : fact
      );
    state.evidence.facts = expanded(extra);
    expect(await call({ action: "save", expectedRevision: 1 })).toMatchObject({ state: "saved" });
    expect(await call(resume)).toEqual({ state: "resumed", revision: 2 });
    const full = state.received.at(-1);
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
