import { createWorkingMemory } from "./service";
import type { Brief, Checkpoint, Evidence, Repository } from "./contract";

export const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const scope = {
  principalId: id(1),
  projectId: id(2),
  assignmentId: id(3),
  registerId: id(4),
  area: "memory",
};
export const owner = { holderId: id(5), holderApp: "codex", tenure: 1, appointmentRevision: 4 };
export const position = {
  workspaceId: id(6),
  workspaceRevision: 1,
  taskId: "mt#12",
  taskRevision: 3,
  instructionRevision: 2,
  verifiedThrough: id(7),
};
export const facts: Evidence["facts"] = [
  { kind: "goal", id: id(11), version: 1, text: "Finish the lighthouse repair." },
  { kind: "constraint", id: id(12), version: 3, text: "Keep the lamp lit." },
  { kind: "decision", id: id(13), version: 1, text: "Use brass.", reason: "It resists salt." },
  { kind: "open", id: id(14), version: 1, text: "Check the hinge." },
  { kind: "observed", id: id(15), version: 1, text: "The paint was drying." },
  { kind: "authority", id: id(16), version: 1 },
  { kind: "next", id: id(17), version: 2, text: "Verify the hinge moves." },
];

export const save = { action: "save", expectedRevision: 0 };
export const resume = { action: "resume" };
export const transfer = { action: "transfer", expectedRevision: 1 };
export const unavailable = { state: "verify" } as const;

export function fixture() {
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
    received: [] as Brief[],
    accept: () => true,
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
      deliver(brief) {
        if (!state.accept()) return false;
        state.received.push(brief);
        return true;
      },
      repository,
    });
    return run(input);
  }
  return { rows, state, call };
}
