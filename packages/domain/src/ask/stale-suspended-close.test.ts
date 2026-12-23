/**
 * Tests for runStaleSuspendedAskCloseSweep (mt#3001) — the recurring
 * reconciliation layer that retires review asks whose parent task is over,
 * plus the classes the sweep must NEVER touch (authorization asks,
 * direction.decide, active-parent review asks).
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { FakeAskRepository } from "./repository";
import type { Ask, AskState } from "./types";
import type { AskRepository } from "./repository";
import { runStaleSuspendedAskCloseSweep, RESPONDER_PARENT_TERMINAL } from "./stale-suspended-close";

const KIND_AUTH_APPROVE = "authorization.approve";
const KIND_QUALITY_REVIEW = "quality.review";
const KIND_DIRECTION_DECIDE = "direction.decide";

interface SeedInput {
  kind: Ask["kind"];
  parentTaskId?: string;
  commitMessage?: string;
  routingTarget?: Ask["routingTarget"];
}

/** Seed an Ask and walk it to `suspended`. */
async function seed(repo: FakeAskRepository, input: SeedInput): Promise<string> {
  const ask = await repo.create({
    kind: input.kind,
    classifierVersion: "v1",
    requestor: "test",
    title: `${input.kind}: test`,
    question: "test?",
    parentTaskId: input.parentTaskId,
    routingTarget: input.routingTarget,
    metadata: input.commitMessage !== undefined ? { commitMessage: input.commitMessage } : {},
  });
  for (const next of ["classified", "routed", "suspended"] as const) {
    await repo.transition(ask.id, next);
  }
  return ask.id;
}

async function stateOf(repo: AskRepository, id: string): Promise<AskState | undefined> {
  return (await repo.getById(id))?.state;
}

const EMPTY_STATUS_MAP: ReadonlyMap<string, string> = new Map();

describe("runStaleSuspendedAskCloseSweep", () => {
  let repo: FakeAskRepository;
  beforeEach(() => {
    repo = new FakeAskRepository();
  });

  it("closes a quality.review ask on parent-terminal; leaves parent-active review asks open", async () => {
    const doneId = await seed(repo, { kind: KIND_QUALITY_REVIEW, parentTaskId: "mt#200" });
    const activeId = await seed(repo, { kind: KIND_QUALITY_REVIEW, parentTaskId: "mt#201" });
    const outcome = await runStaleSuspendedAskCloseSweep(repo, {
      taskStatusById: new Map([
        ["mt#200", "CLOSED"],
        ["mt#201", "IN-PROGRESS"],
      ]),
    });
    expect(outcome.closedParentTerminal).toBe(1);
    expect(await stateOf(repo, doneId)).toBe("closed");
    expect((await repo.getById(doneId))?.response?.responder).toBe(RESPONDER_PARENT_TERMINAL);
    expect(await stateOf(repo, activeId)).toBe("suspended");
  });

  it("treats a lowercase backend status (gh#-style 'closed') as terminal", async () => {
    const id = await seed(repo, { kind: KIND_QUALITY_REVIEW, parentTaskId: "gh#1761" });
    const outcome = await runStaleSuspendedAskCloseSweep(repo, {
      taskStatusById: new Map([["gh#1761", "closed"]]),
    });
    expect(outcome.closedParentTerminal).toBe(1);
    expect(await stateOf(repo, id)).toBe("closed");
  });

  it("leaves a commit-shaped authorization.approve ask from the store's history alone (mt#4926)", async () => {
    // `sessionCommit` files none of these now, so the sweep has no rule for them.
    const id = await seed(repo, {
      kind: KIND_AUTH_APPROVE,
      parentTaskId: "mt#100",
      commitMessage: "fix: x",
    });
    const outcome = await runStaleSuspendedAskCloseSweep(repo, {
      taskStatusById: new Map([["mt#100", "DONE"]]),
    });
    expect(outcome.untouched).toBe(1);
    expect(await stateOf(repo, id)).toBe("suspended");
  });

  it("does not close an unanswered, operator-routed authorization.approve ask on parent-terminal (mt#3215 AT1 — the ask#6024 shape)", async () => {
    const id = await seed(repo, {
      kind: KIND_AUTH_APPROVE,
      parentTaskId: "mt#3210",
      routingTarget: "operator",
    });
    const outcome = await runStaleSuspendedAskCloseSweep(repo, {
      taskStatusById: new Map([["mt#3210", "DONE"]]),
    });
    expect(outcome.closedParentTerminal).toBe(0);
    expect(outcome.untouched).toBe(1);
    const ask = await repo.getById(id);
    expect(ask?.state).toBe("suspended");
    expect(ask?.response).toBeUndefined();
  });

  it("never touches direction.decide, even with a terminal parent", async () => {
    const id = await seed(repo, { kind: KIND_DIRECTION_DECIDE, parentTaskId: "mt#500" });
    const outcome = await runStaleSuspendedAskCloseSweep(repo, {
      taskStatusById: new Map([["mt#500", "DONE"]]),
    });
    expect(outcome.untouched).toBe(1);
    expect(outcome.closedParentTerminal).toBe(0);
    expect(await stateOf(repo, id)).toBe("suspended");
  });

  it("respects the batch cap and reports the deferred remainder", async () => {
    for (let i = 0; i < 5; i += 1) {
      await seed(repo, { kind: KIND_DIRECTION_DECIDE, parentTaskId: `mt#60${i}` });
    }
    const outcome = await runStaleSuspendedAskCloseSweep(repo, {
      taskStatusById: EMPTY_STATUS_MAP,
      batchLimit: 3,
    });
    expect(outcome.scanned).toBe(3);
    expect(outcome.deferred).toBe(2);
  });

  it("fails open when the suspended listing throws (zero outcome, no throw)", async () => {
    const broken = {
      ...repo,
      listByState: async () => {
        throw new Error("db down");
      },
    } as unknown as AskRepository;
    const outcome = await runStaleSuspendedAskCloseSweep(broken, {
      taskStatusById: EMPTY_STATUS_MAP,
    });
    expect(outcome.scanned).toBe(0);
    expect(outcome.errors).toBe(0);
  });

  it("is idempotent: a second pass over already-retired asks changes nothing", async () => {
    await seed(repo, { kind: KIND_QUALITY_REVIEW, parentTaskId: "mt#700" });
    const statusMap = new Map([["mt#700", "DONE"]]);
    const first = await runStaleSuspendedAskCloseSweep(repo, { taskStatusById: statusMap });
    expect(first.closedParentTerminal).toBe(1);
    const second = await runStaleSuspendedAskCloseSweep(repo, { taskStatusById: statusMap });
    expect(second.scanned).toBe(0);
    expect(second.closedParentTerminal).toBe(0);
  });
});
