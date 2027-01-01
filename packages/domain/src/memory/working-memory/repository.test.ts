import { expect, test } from "bun:test";
import type { Permission } from "./contract";
import { guardedRepository, type Transaction } from "./repository";

const UNAVAILABLE = "Working memory unavailable";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const scope = {
  principalId: id(1),
  projectId: id(2),
  assignmentId: id(3),
  registerId: id(4),
  area: "memory",
};
const owner = { holderId: id(5), holderApp: "codex", tenure: 2, appointmentRevision: 3 } as const;
const permit: Permission = {
  actor: "parent",
  generation: id(6),
  scope,
  owner,
  expiresAtMs: 1000,
  operation: { action: "retire", expectedRevision: 10 },
};
const decision = {
  append: { scope, owner, writtenAtMs: 100, revision: 11, state: "retired" },
  result: { state: "retired", revision: 11 },
} as const;

function store(grant: Permission = permit) {
  const events: string[] = [];
  const control = {
    current: true,
    matches: true,
    afterAppend: () => {},
    lock: { scope, owner, phase: "active" } as unknown,
  };
  const tx: Transaction = {
    async lockCurrentAppointment() {
      events.push("lock");
      return control.lock;
    },
    async head() {
      events.push("read");
      return null;
    },
    async resolve() {
      events.push("resolve");
      return null;
    },
    async append() {
      events.push("append");
      control.afterAppend();
      return control.matches;
    },
  };
  const repository = guardedRepository(async (work) => {
    try {
      const result = await work(tx);
      events.push("commit");
      return result;
    } catch (error) {
      events.push("rollback");
      throw error;
    }
  });
  const run = () =>
    repository.run(
      grant,
      () => control.current,
      async () =>
        grant.operation.action === "transfer" ? { result: { state: "verify" } as const } : decision
    );
  return { control, events, run };
}

test("a transfer needs independent locked proof of the exact prior holder and revision", async () => {
  const from = { ...owner, tenure: 1, appointmentRevision: 2, holderId: id(50) };
  const grant: Permission = {
    ...permit,
    operation: { action: "transfer", expectedRevision: 10, from },
  };
  const active = { scope, owner, phase: "active" };
  const proof = { from, expectedRevision: 10 };
  for (const lock of [
    active,
    { ...active, transfer: { ...proof, expectedRevision: 9 } },
    { ...active, transfer: { ...proof, from: { ...from, appointmentRevision: 1 } } },
    { ...active, transfer: { ...proof, from: { ...from, holderId: id(51) } } },
  ]) {
    const { control, events, run } = store(grant);
    control.lock = lock;
    await expect(run()).rejects.toThrow(UNAVAILABLE);
    expect(events).toEqual(["lock", "rollback"]);
  }
  const { control, events, run } = store(grant);
  control.lock = { ...active, transfer: proof };
  await run();
  expect(events).toEqual(["lock", "read", "commit"]);
});

test("no private read before an exact active appointment lock", async () => {
  for (const lock of [
    undefined,
    { scope, owner, phase: "preparing" },
    { scope, owner: { ...owner, tenure: 1 }, phase: "active" },
    { scope: { ...scope, area: "other" }, owner, phase: "active" },
  ]) {
    const { control, events, run } = store();
    control.lock = lock;
    await expect(run()).rejects.toThrow(UNAVAILABLE);
    expect(events).toEqual(["lock", "rollback"]);
  }
});

test("commit is required and a failed append is not a success", async () => {
  const { events, run } = store();
  expect(await run()).toEqual(decision.result);
  expect(events).toEqual(["lock", "read", "append", "commit"]);
  const conflict = store();
  conflict.control.matches = false;
  await expect(conflict.run()).rejects.toThrow(UNAVAILABLE);
  expect(conflict.events).toEqual(["lock", "read", "append", "rollback"]);
});

test("revoking during the write rolls back before the transaction can complete", async () => {
  const { control, events, run } = store();
  control.afterAppend = () => {
    control.current = false;
  };
  await expect(run()).rejects.toThrow(UNAVAILABLE);
  expect(events).toEqual(["lock", "read", "append", "rollback"]);
});
