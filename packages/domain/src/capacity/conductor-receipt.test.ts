import { describe, expect, test } from "bun:test";
import { createInterchatPort } from "../mesh/interchat/service";
import type { InterchatGrant, StoredMessage } from "../mesh/interchat/contract";
import { coordinatorProgress, type CoordinatorEvidence } from "./conductor-receipt";

const uuid = (n: number) => `71ab4cc0-052c-41d8-b687-${String(n).padStart(12, "0")}`;
const now = Date.UTC(2026, 11, 29, 1, 3);
const event = { eventId: "reset-day:17:1798506146223", changedAt: now - 1_000 };
const requestId = uuid(1);
const principal = { kind: "service", serviceId: "conductor" } as const;
const original = {
  requestId,
  projectId: uuid(2),
  principal,
  area: "conductor",
  scope: "reset-notice",
  expiresAtMs: now + 100,
};
const grant: InterchatGrant = {
  projectId: original.projectId,
  principal,
  scope: original.scope,
  area: original.area,
  expiresAtMs: original.expiresAtMs,
  actions: ["submit", "status"],
  generation: "generation",
  revision: "grant",
  maxBodyBytes: 2048,
};
const recipient = {
  area: original.area,
  app: "codex",
  chat: "coordinator",
  holder: uuid(3),
  since: new Date(now - 10_000).toISOString(),
  tenure: 1,
};
const attempt = { attemptId: uuid(4), revision: "appointment", recipient };
const receipt = { turnId: "turn", itemId: "item" };
const addressed = { ...attempt, requestId, inReplyTo: receipt };
const acknowledgment = { ...addressed, receipt: { turnId: "response", itemId: "answer" } };
const reply = { ...addressed, replyRef: uuid(5) };
const inserted = { ...original, delivery: "inserted", attempt: { ...attempt, receipt } } as const;
const hold = {
  ...reply,
  eventId: event.eventId,
  decidedAt: now,
  outcome: "hold" as const,
};
const reference = {
  eventId: event.eventId,
  requestId,
  submittedAt: now - 500,
  expiresAtMs: now + 100,
};

function sample() {
  let clock = now;
  let owner = recipient;
  let writes = 0;
  let stored: StoredMessage | undefined;
  const port = createInterchatPort({
    nowMs: () => clock,
    currentOwner: () => ({ recipient: owner, revision: attempt.revision }),
    currentGrant: () => grant,
    repository: {
      async insertOrRead() {
        writes++;
        return stored;
      },
      async read() {
        return stored;
      },
    },
  });
  const deps: CoordinatorEvidence = {
    port,
    reference: async () => reference,
    decision: async () => hold,
  };
  return {
    deps,
    writes: () => writes,
    replace: () => {
      owner = { ...owner, tenure: owner.tenure + 1 };
    },
    expire: () => {
      clock = original.expiresAtMs;
    },
    save: (value: StoredMessage) => {
      stored = value;
    },
    read: (source = deps) => coordinatorProgress(event, source, () => clock),
  };
}

describe("coordinator delivery through shared Interchat", () => {
  test("a missing sender, uncertain admission and accepted turn are not a receipt", async () => {
    const s = sample();
    expect(await coordinatorProgress(event, undefined, () => now)).toEqual({
      delivery: "pending",
      acknowledged: false,
      decision: null,
    });
    expect((await s.read()).delivery).toBe("unconfirmed");
    s.save({ ...original, delivery: "waiting" });
    expect((await s.read()).delivery).toBe("pending");
    s.save({ ...original, delivery: "accepted", attempt: { ...attempt, turnId: "queued" } });
    expect(await s.read()).toEqual({
      delivery: "unconfirmed",
      acknowledged: false,
      decision: null,
    });
    expect(s.writes()).toBe(0);
  });

  test("match an independent hold to the exact insertion, recipient and revision", async () => {
    const s = sample();
    s.save(inserted);
    expect(await s.read()).toEqual({ delivery: "inserted", acknowledged: false, decision: null });
    s.save({ ...inserted, acknowledgment });
    expect(await s.read()).toEqual({ delivery: "inserted", acknowledged: true, decision: null });
    s.save({ ...inserted, acknowledgment, reply });
    expect(await s.read()).toEqual({ delivery: "inserted", acknowledged: true, decision: "hold" });
    for (const change of [
      { requestId: uuid(6) },
      { revision: "older" },
      { attemptId: uuid(7) },
      { replyRef: uuid(8) },
      { eventId: "another" },
      { decidedAt: now + 1 },
      { decidedAt: now - 600 },
      { recipient: { ...recipient, tenure: 2 } },
      { inReplyTo: { ...receipt, itemId: "elsewhere" } },
    ]) {
      const view = await s.read({ ...s.deps, decision: async () => ({ ...hold, ...change }) });
      expect(view).toEqual({ delivery: "inserted", acknowledged: true, decision: null });
    }
    s.replace();
    expect(await s.read()).toEqual({
      delivery: "unconfirmed",
      acknowledged: false,
      decision: null,
    });
    expect(s.writes()).toBe(0);
  });

  test("recheck appointment and expiry after awaiting the independent decision", async () => {
    for (const transition of ["replace", "expire"] as const) {
      const s = sample();
      s.save({ ...inserted, acknowledgment, reply });
      const result = await s.read({
        ...s.deps,
        decision: async () => {
          s[transition]();
          return hold;
        },
      });
      expect(result).toEqual({ delivery: "unconfirmed", acknowledged: false, decision: null });
      expect(s.writes()).toBe(0);
    }
  });
});
