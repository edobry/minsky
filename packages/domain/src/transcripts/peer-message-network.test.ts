import { describe, expect, test } from "bun:test";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { ALL_PROJECTS } from "../project/scope";
import { agentTranscriptsTable } from "../storage/schemas/agent-transcripts-schema";
import { peerMessagesTable } from "../storage/schemas/peer-messages-schema";
import { readPeerMessageNetwork } from "./peer-message-network";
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

function observations() {
  const batch = decodePeerHistory(manifest, PROJECT);
  return batch.messages.map((message, i) => ({ message, attempt: batch.attempts[i] ?? null }));
}

function firstObservation() {
  const [row] = observations();
  if (!row) throw new Error("Expected a native receipt in the fixture");
  return row;
}

// Check the number and shape of reads. The disposable Postgres smoke
// checks the actual SQL joins, order and project boundary.
function connection(items: unknown[]) {
  const tables: unknown[] = [];
  const db = {
    select: () => ({
      from: (table: unknown) => {
        tables.push(table);
        if (table === agentTranscriptsTable)
          return {
            where: () => [{ id: A, harness: "claude_code", projectId: PROJECT, title: "Alpha" }],
          };
        if (table !== peerMessagesTable) throw new Error("Unexpected network query");
        return {
          leftJoin: () => ({
            where: () => ({ orderBy: () => ({ limit: (count: number) => items.slice(0, count) }) }),
          }),
        };
      },
    }),
  } as unknown as Pick<PostgresJsDatabase, "select">;
  return { db, tables };
}

describe("reading the peer message graph", () => {
  test("resolves conversation links in one bulk lookup and skips it for an empty result", async () => {
    const populated = connection(observations());
    const network = await readPeerMessageNetwork(populated.db, ALL_PROJECTS);
    expect(populated.tables).toEqual([peerMessagesTable, agentTranscriptsTable]);
    expect(network.receipts).toHaveLength(2);
    expect(network.endpoints.filter((e) => e.available).map((e) => e.title)).toEqual(["Alpha"]);
    const empty = connection([]);
    expect((await readPeerMessageNetwork(empty.db, ALL_PROJECTS)).receipts).toEqual([]);
    expect(empty.tables).toEqual([peerMessagesTable]);
  });

  test("counts a request without an attempt without opening any transcript", async () => {
    const row = firstObservation();
    const pending = connection([{ message: row.message, attempt: null }]);
    const network = await readPeerMessageNetwork(pending.db, ALL_PROJECTS);
    expect(network.coverage["codex-receipt"].withoutAttempt).toBe(1);
    expect(network.receipts).toEqual([]);
    expect(pending.tables).toEqual([peerMessagesTable]);
  });

  test("reports only the retained records and uses the extra row solely to detect truncation", async () => {
    const template = firstObservation().message;
    const items = Array.from({ length: 10_000 }, (_, i) => ({
      message: { ...template, id: `message-${i}` },
      attempt: null,
    }));
    const full = await readPeerMessageNetwork(connection(items.slice(1)).db, ALL_PROJECTS);
    const limited = await readPeerMessageNetwork(connection(items).db, ALL_PROJECTS);
    expect(full.truncated).toBe(false);
    expect(limited.truncated).toBe(true);
    expect(limited.coverage["codex-receipt"].messages).toBe(9_999);
    expect(limited.coverage).toEqual(full.coverage);
  });
});
