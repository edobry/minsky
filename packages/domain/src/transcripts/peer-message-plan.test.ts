import { describe, expect, test } from "bun:test";
import { planPeerMessages } from "./peer-message-plan";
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

const empty = { messages: [], attempts: [] };

describe("writing message requests and delivery attempts", () => {
  test("stores the intention before dispatch and permits later attempts without changing its addresses", () => {
    const initial = planPeerMessages(PROJECT, { messages: [message()], attempts: [] }, empty);
    const retry = planPeerMessages(
      PROJECT,
      { messages: [], attempts: [timeout(), delivery()] },
      initial.additions
    );
    expect(initial.additions.messages).toEqual([message()]);
    expect(retry.additions).toEqual({ messages: [], attempts: [timeout(), delivery()] });
  });

  test("treats exact replays as no-ops, even with duplicates in this input", () => {
    const stored = { messages: [message()], attempts: [timeout(), delivery()] };
    const replay = planPeerMessages(
      PROJECT,
      { messages: [message(), message()], attempts: [delivery(), timeout(), delivery()] },
      stored
    );
    expect(replay).toEqual({
      additions: empty,
      duplicateMessages: 1,
      duplicateAttempts: 1,
      existingMessages: 1,
      existingAttempts: 2,
    });
    expect(
      planPeerMessages(
        PROJECT,
        { messages: [message(), message()], attempts: [timeout(), delivery(), delivery()] },
        empty
      ).additions
    ).toEqual(stored);
  });

  test("rejects missing parents, mixed projects, edited addresses or a changed attempt", () => {
    const stored = { messages: [message()], attempts: [timeout(), delivery()] };
    expect(() =>
      planPeerMessages(PROJECT, { messages: [], attempts: [delivery()] }, empty)
    ).toThrow("missing a message");
    expect(() =>
      planPeerMessages(
        PROJECT,
        { messages: [{ ...message(), projectId: OTHER }], attempts: [] },
        empty
      )
    ).toThrow("outside project");
    expect(() => planPeerMessages(OTHER, empty, stored)).toThrow("outside project");
    expect(() =>
      planPeerMessages(
        PROJECT,
        { messages: [], attempts: [{ ...delivery(), projectId: OTHER }] },
        stored
      )
    ).toThrow("in this project");
    for (const row of [
      { ...message(), senderId: "other" },
      { ...message(), recipientId: "other" },
    ]) {
      expect(() => planPeerMessages(PROJECT, { messages: [row], attempts: [] }, stored)).toThrow(
        "Conflicting"
      );
    }
    expect(() =>
      planPeerMessages(
        PROJECT,
        { messages: [], attempts: [{ ...delivery(), receivedAt: null }] },
        stored
      )
    ).toThrow("Conflicting");
  });

  test("cannot credit one native receipt to another request or retry in the same destination", () => {
    const stored = { messages: [message()], attempts: [delivery()] };
    const another = { ...delivery(), messageId: "other" };
    expect(() =>
      planPeerMessages(PROJECT, { messages: [message("other")], attempts: [another] }, stored)
    ).toThrow("Conflicting");
    expect(() =>
      planPeerMessages(PROJECT, { messages: [], attempts: [delivery("extra")] }, stored)
    ).toThrow("Conflicting");
    const allowed = { ...another, targetId: "another-holder" };
    expect(
      planPeerMessages(PROJECT, { messages: [message("other")], attempts: [allowed] }, stored)
        .additions.attempts
    ).toEqual([allowed]);
  });
});
