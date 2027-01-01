import { describe, expect, test } from "bun:test";
import { projectPeerNetwork } from "./peer-network-projection";
import type {
  PeerDeliveryAttempt,
  PeerMessageRecord,
} from "../storage/schemas/peer-messages-schema";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const received = new Date("2026-12-25T23:00:00.000Z");

function message(id = "request"): PeerMessageRecord {
  return {
    projectId: PROJECT,
    id,
    source: "minsky",
    senderEvidence: "recorded",
    senderApp: "codex",
    senderId: "conductor",
    recipientApp: "codex",
    recipientId: "rules",
    observedAt: received,
  };
}
function delivery(id = "second"): PeerDeliveryAttempt {
  return {
    projectId: PROJECT,
    messageId: "request",
    id,
    targetApp: "codex",
    targetId: "new-holder",
    outcome: "received",
    receiptId: "arrival",
    attemptedAt: null,
    acceptedAt: null,
    receivedAt: received,
  };
}
function timeout(): PeerDeliveryAttempt {
  return {
    ...delivery("first"),
    targetId: "old-holder",
    outcome: "timed-out",
    receiptId: null,
    receivedAt: null,
  };
}

describe("peer message network evidence", () => {
  test("counts every attempt but draws only the actual receipt, retaining the intended recipient", () => {
    const m = message();
    const complete = { message: m, attempt: delivery() };
    const result = projectPeerNetwork([{ message: m, attempt: timeout() }, complete, complete], []);
    expect(result.endpoints.map((row) => row.id)).toEqual(["conductor", "new-holder"]);
    expect(result.receipts).toEqual([
      {
        source: "minsky",
        evidence: "recorded",
        from: 0,
        to: 1,
        at: received.toISOString(),
        requestId: "request",
        attemptId: "second",
        receiptId: "arrival",
        intended: { app: "codex", id: "rules" },
      },
    ]);
    expect(result.coverage.minsky).toMatchObject({
      messages: 1,
      attempts: 2,
      withoutAttempt: 0,
      outcomes: { "timed-out": 1, received: 1 },
    });
  });

  test("separates pending, accepted and failed work, unknown senders, self traffic and unknown apps", () => {
    const m = message();
    const attempts = (["accepted", "started", "failed", "unknown"] as const).map((outcome) => ({
      message: m,
      attempt: { ...timeout(), id: outcome, outcome },
    }));
    const unbound: PeerMessageRecord = {
      ...message("missing"),
      senderApp: null,
      senderId: null,
      senderEvidence: "unknown",
    };
    const result = projectPeerNetwork(
      [
        ...attempts,
        { message: message("queued"), attempt: null },
        { message: unbound, attempt: { ...delivery(), messageId: unbound.id } },
        { message: m, attempt: { ...delivery("self"), targetId: "conductor" } },
        { message: m, attempt: { ...delivery("unknown-target"), targetApp: "other" } },
      ],
      [],
      true
    );
    expect(result.truncated).toBe(true);
    expect(result.receipts).toEqual([]);
    expect(result.endpoints).toEqual([]);
    expect(result.coverage.minsky).toEqual({
      messages: 3,
      attempts: 7,
      withoutAttempt: 1,
      missingEndpoint: 2,
      self: 1,
      undated: 0,
      outcomes: { started: 1, accepted: 1, failed: 1, unknown: 1, "timed-out": 0, received: 3 },
    });
  });

  test("a native receipt supplies neither a logical request id nor a missing time", () => {
    const m: PeerMessageRecord = {
      ...message(),
      source: "codex-receipt",
      senderEvidence: "native-envelope",
    };
    const result = projectPeerNetwork(
      [{ message: m, attempt: { ...delivery(), receivedAt: null } }],
      []
    );
    expect(result.receipts[0]).toMatchObject({
      requestId: null,
      attemptId: "second",
      at: null,
      evidence: "native-envelope",
    });
    expect(result.coverage["codex-receipt"].undated).toBe(1);
  });

  test("only links a conversation with the same project, app and native address", () => {
    const one = { message: message(), attempt: delivery() };
    const two = {
      message: { ...message(), projectId: OTHER },
      attempt: { ...delivery(), projectId: OTHER },
    };
    const three = {
      message: { ...message("third"), senderApp: "claude" },
      attempt: { ...delivery(), messageId: "third", receiptId: "third" },
    };
    const c = { id: "conductor", projectId: PROJECT, harness: "claude_code", title: "Available" };
    const result = projectPeerNetwork([one, two, three], [c]);
    expect(result.endpoints).toHaveLength(5);
    expect(result.endpoints.filter((row) => row.available)).toEqual([
      { projectId: PROJECT, app: "claude", id: "conductor", available: true, title: "Available" },
    ]);
    expect(
      result.endpoints.filter((row) => !row.available).every((row) => row.title === null)
    ).toBe(true);
    expect(result.receipts.map((row) => [row.from, row.to])).toEqual([
      [0, 1],
      [2, 3],
      [4, 1],
    ]);
  });

  test("rejects a wrong parent or project before displaying data", () => {
    for (const attempt of [
      { ...delivery(), messageId: "other" },
      { ...delivery(), projectId: OTHER },
    ]) {
      expect(() => projectPeerNetwork([{ message: message(), attempt }], [])).toThrow(
        "Unbound delivery attempt"
      );
    }
  });
});
