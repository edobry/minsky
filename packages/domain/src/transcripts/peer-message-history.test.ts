import { describe, expect, test } from "bun:test";
import { decodePeerHistory } from "./peer-message-history";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const A = "22222222-2222-4222-8222-222222222222";
const B = "33333333-3333-4333-8333-333333333333";
const CUTOFF = "2026-12-26T19:52:03.000Z";
const RECEIVED = "2026-12-26T19:42:56.000Z";
const ITEM = `fco_${"z".repeat(36)}`;
const native = { kind: "codex", senderId: A, recipientId: B, itemId: ITEM, receivedAt: RECEIVED };
const mailbox = {
  kind: "antigravity",
  requestId: `${Date.parse(RECEIVED) + 465}-abcd1234`,
  senderId: A,
  senderApp: "claude",
  recipientId: B,
  step: 31,
  receivedAt: RECEIVED,
  acceptedAt: "2026-12-26T19:42:56.919Z",
};
const manifest = { version: 1, projectId: PROJECT, cutoff: CUTOFF, receipts: [native, mailbox] };

describe("audited peer message input", () => {
  test("keeps the two endpoints on each message and the observed clocks only on the corresponding attempt", () => {
    const batch = decodePeerHistory(manifest, PROJECT);
    expect(batch.messages).toEqual([
      {
        projectId: PROJECT,
        id: `codex:${ITEM}`,
        source: "codex-receipt",
        senderApp: "codex",
        senderId: A,
        senderEvidence: "native-envelope",
        recipientApp: "codex",
        recipientId: B,
        observedAt: new Date(RECEIVED),
      },
      {
        projectId: PROJECT,
        id: `antigravity:${mailbox.requestId}`,
        source: "antigravity-mailbox",
        senderApp: "claude",
        senderId: A,
        senderEvidence: "sender-call",
        recipientApp: "antigravity",
        recipientId: B,
        observedAt: new Date(Date.parse(RECEIVED) + 465),
      },
    ]);
    expect(batch.attempts).toEqual([
      {
        projectId: PROJECT,
        messageId: `codex:${ITEM}`,
        id: ITEM,
        targetApp: "codex",
        targetId: B,
        outcome: "received",
        attemptedAt: null,
        acceptedAt: null,
        receivedAt: new Date(RECEIVED),
        receiptId: ITEM,
      },
      {
        projectId: PROJECT,
        messageId: `antigravity:${mailbox.requestId}`,
        id: "step:31",
        targetApp: "antigravity",
        targetId: B,
        outcome: "received",
        attemptedAt: null,
        acceptedAt: new Date(mailbox.acceptedAt),
        receivedAt: new Date(RECEIVED),
        receiptId: "step:31",
      },
    ]);
  });

  test("accepts a Codex caller and a zero-based Antigravity step at the cutoff", () => {
    const row = { ...mailbox, senderApp: "codex", step: 0, acceptedAt: CUTOFF };
    const batch = decodePeerHistory({ ...manifest, receipts: [row] }, PROJECT);
    expect(batch.messages[0]?.senderApp).toBe("codex");
    expect(batch.attempts[0]?.receiptId).toBe("step:0");
  });

  test("rejects another project, additional keys, invalid native ids and unbound observations without echoing input", () => {
    const error = "Invalid peer history or incorrect project";
    expect(() => decodePeerHistory(manifest, A)).toThrow(error);
    for (const invalid of [
      null,
      { ...manifest, extra: "private" },
      { ...manifest, version: 2 },
      { ...manifest, receipts: [] },
      ...[
        { ...native, body: "private" },
        { ...native, senderId: null },
        { ...native, recipientId: "Rules" },
        { ...native, receivedAt: "2026-02-30T14:00:00.000Z" },
        { ...native, itemId: "none" },
        { ...mailbox, requestId: "123" },
        { ...mailbox, senderApp: "worker" },
        { ...mailbox, step: -1 },
      ].map((row) => ({ ...manifest, receipts: [row] })),
    ]) {
      expect(() => decodePeerHistory(invalid, PROJECT)).toThrow(error);
    }
  });

  test("rejects a file that moves the audit boundary to admit a later receipt", () => {
    // mt#6729: changing both the cutoff and the evidence used to extend the audit.
    const later = "2026-12-26T19:52:03.001Z";
    const receipts = [{ ...native, receivedAt: later }];
    expect(() => decodePeerHistory({ ...manifest, cutoff: later, receipts }, PROJECT)).toThrow(
      "Invalid peer history"
    );
  });

  test("applies the cutoff to each clock independently", () => {
    const later = "2026-12-26T20:00:00.000Z";
    for (const row of [
      { ...native, receivedAt: later },
      { ...mailbox, acceptedAt: later },
      { ...mailbox, requestId: `${Date.parse(later)}-abcd1234` },
    ]) {
      expect(() => decodePeerHistory({ ...manifest, receipts: [row] }, PROJECT)).toThrow(
        "exceeds the peer history cutoff"
      );
    }
  });
});
