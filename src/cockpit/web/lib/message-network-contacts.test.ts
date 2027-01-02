import { describe, expect, test } from "bun:test";
import {
  projectPeerNetwork,
  type PeerNetworkReceipt,
  type PeerNetworkSnapshot,
} from "@minsky/domain/transcripts/peer-network-projection";
import { buildMessageNetwork, contactsFor } from "./message-network";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const shared = "33333333-3333-4333-8333-333333333333";
// A native Codex receipt has a Codex origin. Only a linked Claude transcript uses a bare ID.
const selected = { app: "codex", id: "22222222-2222-4222-8222-222222222222" };
const codex = { app: "codex", id: shared };
const mailbox = { app: "antigravity", id: shared };
const SELECTED_ID = JSON.stringify([PROJECT_ID, selected.app, selected.id]);
const CODEX_CONTACT_ID = JSON.stringify([PROJECT_ID, codex.app, shared]);
const ANTIGRAVITY_CONTACT_ID = JSON.stringify([PROJECT_ID, mailbox.app, shared]);
const CODEX_CONTACT_NAME = "Codex · 333333";
const ANTIGRAVITY_CONTACT_NAME = "Antigravity · 333333";

const DAY_ONE = "2026-12-25";
const DAY_TWO = "2026-12-26";
const EVIDENCE_NATIVE = "native-envelope";
const EVIDENCE_SENDER_CALL = "sender-call";
const EVIDENCE_RECORDED = "recorded";

function observation(
  id: string,
  from: typeof selected,
  to: typeof selected,
  day: string,
  source: PeerNetworkReceipt["source"],
  senderEvidence: PeerNetworkReceipt["evidence"],
  receiptId = id
) {
  const at = new Date(`${day}T10:00:00.000Z`);
  return {
    message: {
      projectId: PROJECT_ID,
      id,
      source,
      senderEvidence,
      senderApp: from.app,
      senderId: from.id,
      recipientApp: to.app,
      recipientId: to.id,
      observedAt: at,
    },
    attempt: {
      projectId: PROJECT_ID,
      messageId: id,
      id,
      targetApp: to.app,
      targetId: to.id,
      outcome: "received" as const,
      attemptedAt: null,
      acceptedAt: null,
      receivedAt: at,
      receiptId,
    },
  };
}

function buildSnapshot(): PeerNetworkSnapshot {
  // Mirror one receipt in the display input to check the graph's own duplicate guard.
  const native = (id: string) =>
    observation(id, selected, codex, DAY_ONE, "codex-receipt", EVIDENCE_NATIVE, "same");
  return projectPeerNetwork(
    [
      native("original"),
      native("mirror"),
      observation("back", codex, selected, DAY_ONE, "minsky", EVIDENCE_RECORDED),
      observation("again", selected, codex, DAY_TWO, "minsky", EVIDENCE_RECORDED),
      observation("mail", selected, mailbox, DAY_ONE, "antigravity-mailbox", EVIDENCE_SENDER_CALL),
      observation("reply", mailbox, selected, DAY_TWO, "minsky", EVIDENCE_RECORDED),
    ],
    []
  );
}

describe("contactsFor message-network regression", () => {
  test("separates coinciding native ids across apps, deduplicates stably, and splits bidirectional traffic by evidence kind", () => {
    const snapshot = buildSnapshot();
    expect(snapshot.receipts).toHaveLength(6);

    const network = buildMessageNetwork([], "", snapshot);
    const contacts = contactsFor(network, SELECTED_ID);

    expect(network.receipts).toHaveLength(5);
    expect(contacts).toEqual([
      {
        id: CODEX_CONTACT_ID,
        name: CODEX_CONTACT_NAME,
        out: 2,
        incoming: 1,
        byKind: [
          { kind: EVIDENCE_NATIVE, sent: 1, received: 0 },
          { kind: EVIDENCE_RECORDED, sent: 1, received: 1 },
        ],
      },
      {
        id: ANTIGRAVITY_CONTACT_ID,
        name: ANTIGRAVITY_CONTACT_NAME,
        out: 1,
        incoming: 1,
        byKind: [
          { kind: EVIDENCE_SENDER_CALL, sent: 1, received: 0 },
          { kind: EVIDENCE_RECORDED, sent: 0, received: 1 },
        ],
      },
    ]);

    const reversedSnapshot: PeerNetworkSnapshot = {
      ...snapshot,
      receipts: [...snapshot.receipts].reverse(),
    };
    const reversedNetwork = buildMessageNetwork([], "", reversedSnapshot);

    expect(reversedNetwork.receipts).toHaveLength(5);
    expect(contactsFor(reversedNetwork, SELECTED_ID)).toEqual(contacts);
  });

  test("updates visible contacts, directions, and evidence kinds under UTC date and source filters", () => {
    const snapshot = buildSnapshot();

    const dayOneNetwork = buildMessageNetwork([], DAY_ONE, snapshot);
    expect(dayOneNetwork.receipts).toHaveLength(3);
    expect(contactsFor(dayOneNetwork, SELECTED_ID)).toEqual([
      {
        id: CODEX_CONTACT_ID,
        name: CODEX_CONTACT_NAME,
        out: 1,
        incoming: 1,
        byKind: [
          { kind: EVIDENCE_NATIVE, sent: 1, received: 0 },
          { kind: EVIDENCE_RECORDED, sent: 0, received: 1 },
        ],
      },
      {
        id: ANTIGRAVITY_CONTACT_ID,
        name: ANTIGRAVITY_CONTACT_NAME,
        out: 1,
        incoming: 0,
        byKind: [{ kind: EVIDENCE_SENDER_CALL, sent: 1, received: 0 }],
      },
    ]);

    const codexOnlyNetwork = buildMessageNetwork([], "", snapshot, "codex-receipt");
    expect(codexOnlyNetwork.receipts).toHaveLength(1);
    expect(contactsFor(codexOnlyNetwork, SELECTED_ID)).toEqual([
      {
        id: CODEX_CONTACT_ID,
        name: CODEX_CONTACT_NAME,
        out: 1,
        incoming: 0,
        byKind: [{ kind: EVIDENCE_NATIVE, sent: 1, received: 0 }],
      },
    ]);

    const dayOneMinskyNetwork = buildMessageNetwork([], DAY_ONE, snapshot, "minsky");
    expect(dayOneMinskyNetwork.receipts).toHaveLength(1);
    expect(contactsFor(dayOneMinskyNetwork, SELECTED_ID)).toEqual([
      {
        id: CODEX_CONTACT_ID,
        name: CODEX_CONTACT_NAME,
        out: 0,
        incoming: 1,
        byKind: [{ kind: EVIDENCE_RECORDED, sent: 0, received: 1 }],
      },
    ]);
  });
});
