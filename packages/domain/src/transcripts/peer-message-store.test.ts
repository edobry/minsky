import { describe, expect, test } from "bun:test";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { projectsTable } from "../storage/schemas/projects-schema";
import {
  peerMessagesTable,
  peerMessageDeliveryAttemptsTable,
} from "../storage/schemas/peer-messages-schema";
import type { PeerMessageBatch } from "./peer-message-history";
import { importPeerHistory } from "./peer-message-store";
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

const file = JSON.stringify(manifest);
const target = { database: "localhost:5432/example", slug: "example/project" };

// Model an atomic transaction and a short INSERT ... RETURNING response.
// The disposable Postgres smoke covers SQL constraints and concurrent writers.
function store() {
  const state = {
    stored: { messages: [], attempts: [] } as PeerMessageBatch,
    reads: 0,
    writes: 0,
    short: false,
    known: true,
    incarnation: "db-1",
    modes: [] as string[],
  };
  const db = {
    async transaction<T>(
      operation: (tx: unknown) => Promise<T>,
      config: { accessMode: string; isolationLevel: string }
    ) {
      state.modes.push(config.accessMode);
      const next = structuredClone(state.stored);
      const tx = {
        select: () => ({
          from: (t: unknown) => ({
            where: () => {
              state.reads++;
              if (t === projectsTable)
                return state.known ? [{ projectId: PROJECT, incarnation: state.incarnation }] : [];
              if (t === peerMessagesTable) return state.stored.messages;
              if (t === peerMessageDeliveryAttemptsTable) return state.stored.attempts;
              throw new Error("Unexpected table");
            },
          }),
        }),
        insert: (t: unknown) => ({
          values: (rows: unknown[]) => ({
            onConflictDoNothing: () => ({
              returning: () => {
                if (config.accessMode !== "read write") throw new Error("Write in preview");
                state.writes++;
                if (t === peerMessagesTable)
                  next.messages.push(...(rows as PeerMessageBatch["messages"]));
                else if (t === peerMessageDeliveryAttemptsTable)
                  next.attempts.push(...(rows as PeerMessageBatch["attempts"]));
                else throw new Error("Unexpected insert");
                return state.short && t === peerMessageDeliveryAttemptsTable ? rows.slice(1) : rows;
              },
            }),
          }),
        }),
      };
      const result = await operation(tx);
      state.stored = next;
      return result;
    },
  } as unknown as Pick<PostgresJsDatabase, "transaction">;
  return { state, db };
}

describe("importing a fixed set of peer records", () => {
  test("returns aggregate evidence only and adds nothing on replay", async () => {
    const { state, db } = store();
    const preview = await importPeerHistory(db, target, file);
    expect(preview).toMatchObject({
      executed: false,
      codex: 1,
      antigravity: 1,
      links: 2,
      newMessages: 2,
      newAttempts: 2,
      withoutDispatch: 2,
      withoutAcceptance: 1,
      existingMessages: 0,
      existingAttempts: 0,
    });
    expect(state.modes).toEqual(["read only"]);
    expect(state.reads).toBe(3);
    expect(state.writes).toBe(0);
    for (const address of [A, B, ITEM, mailbox.requestId])
      expect(JSON.stringify(preview)).not.toContain(address);
    const intent = { execute: true, fingerprint: preview.fingerprint } as const;
    const result = await importPeerHistory(db, target, file, intent);
    expect(result.executed).toBe(true);
    expect(state.stored.messages).toHaveLength(2);
    expect(state.stored.attempts).toHaveLength(2);
    expect(state.writes).toBe(2);
    await expect(importPeerHistory(db, target, file, intent)).rejects.toThrow("stale");
    const replay = await importPeerHistory(db, target, file);
    expect(replay).toMatchObject({
      newMessages: 0,
      newAttempts: 0,
      existingMessages: 2,
      existingAttempts: 2,
    });
    await importPeerHistory(db, target, file, { execute: true, fingerprint: replay.fingerprint });
    expect(state.writes).toBe(2);
  });

  test("keeps two receiver steps under one Antigravity request and rejects a new recipient", async () => {
    const { state, db } = store();
    const second = { ...mailbox, step: 32, receivedAt: "2026-12-26T19:43:01.000Z" };
    const input = JSON.stringify({ ...manifest, receipts: [mailbox, second] });
    const preview = await importPeerHistory(db, target, input);
    expect(preview).toMatchObject({ newMessages: 1, newAttempts: 2, duplicateMessages: 1 });
    await importPeerHistory(db, target, input, { execute: true, fingerprint: preview.fingerprint });
    expect(state.stored.messages).toHaveLength(1);
    expect(state.stored.attempts.map((row) => row.receiptId)).toEqual(["step:31", "step:32"]);
    const replay = await importPeerHistory(db, target, input);
    expect(replay).toMatchObject({ newMessages: 0, newAttempts: 0, existingAttempts: 2 });

    // A historical mailbox receipt cannot establish a handover to another destination.
    const changed = { ...second, step: 33, recipientId: "44444444-4444-4444-8444-444444444444" };
    const retargeted = JSON.stringify({ ...manifest, receipts: [changed] });
    await expect(importPeerHistory(db, target, retargeted)).rejects.toThrow("Conflicting");
    expect(state.writes).toBe(2);
    expect(state.stored.messages[0]?.recipientId).toBe(mailbox.recipientId);
  });

  test("counts distinct endpoints by app and receipts by UTC day before writing", async () => {
    const { state, db } = store();
    const earlier = { ...native, receivedAt: "2026-12-25T23:59:59.999Z" };
    const rows = [mailbox, earlier, earlier];
    const input = JSON.stringify({ ...manifest, receipts: rows });
    const preview = await importPeerHistory(db, target, input);
    expect(preview).toMatchObject({
      endpoints: 4,
      links: 2,
      receiptsByUtcDay: { "2026-12-25": 1, "2026-12-26": 1 },
      duplicateMessages: 1,
      duplicateAttempts: 1,
      newMessages: 2,
      newAttempts: 2,
    });
    const changed = { ...earlier, recipientId: PROJECT };
    const conflicting = JSON.stringify({ ...manifest, receipts: [...rows, changed] });
    await expect(importPeerHistory(db, target, conflicting)).rejects.toThrow("Conflicting");
    expect(state.writes).toBe(0);
  });

  test("rejects a changed file, target, database incarnation or missing project before writing", async () => {
    const { state, db } = store();
    const { fingerprint } = await importPeerHistory(db, target, file);
    const intent = { execute: true, fingerprint } as const;
    await expect(importPeerHistory(db, target, `${file} `, intent)).rejects.toThrow("stale");
    await expect(
      importPeerHistory(db, { ...target, database: "other" }, file, intent)
    ).rejects.toThrow("stale");
    await expect(
      importPeerHistory(db, { ...target, slug: "other/project" }, file, intent)
    ).rejects.toThrow("stale");
    state.incarnation = "db-2";
    await expect(importPeerHistory(db, target, file, intent)).rejects.toThrow("stale");
    state.known = false;
    await expect(importPeerHistory(db, target, file, intent)).rejects.toThrow("project not found");
    expect(state.writes).toBe(0);
  });

  test("rolls back even successfully inserted messages when a concurrent attempt blocks part of a batch", async () => {
    const { state, db } = store();
    const { fingerprint } = await importPeerHistory(db, target, file);
    state.short = true;
    await expect(
      importPeerHistory(db, target, file, { execute: true, fingerprint })
    ).rejects.toThrow("changed during import");
    expect(state.writes).toBe(2);
    expect(state.stored).toEqual({ messages: [], attempts: [] });
  });

  test("rejects inputs beyond one bulk statement before querying private ids", async () => {
    const { state, db } = store();
    const big = JSON.stringify({ ...manifest, receipts: Array(7000).fill(native) });
    await expect(importPeerHistory(db, target, big)).rejects.toThrow("batch size");
    expect(state.reads).toBe(1);
    expect(state.writes).toBe(0);
  });
});
