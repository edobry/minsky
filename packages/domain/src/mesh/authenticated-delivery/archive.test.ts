import { describe, expect, test } from "bun:test";
import { createArchive, type Rows, type SealedRow } from "./archive";
import { example, ATTEMPT, PROJECT, REQUEST, ITEM, TURN, TEXT } from "./test-fixtures";
import type { RecordState } from "./types";

const UNREADABLE = "Unreadable delivery record";
const accepted = { state: "accepted", turnId: TURN } as const;
const inserted = { state: "inserted", receipt: { turnId: TURN, itemId: ITEM } } as const;
const original = example();
const { binding } = original;
const reserved: RecordState = { original, evidence: { state: "reserved" } };

function fixture() {
  let stored: SealedRow | undefined;
  let changes = 0;
  const rows: Rows = {
    async insert(input) {
      if (stored) return false;
      stored = { ...input };
      changes++;
      return true;
    },
    async find() {
      return stored && { ...stored };
    },
    async replaceEvidence(before, value) {
      if (!stored || stored.original !== before.original || stored.evidence !== before.evidence) {
        return false;
      }
      changes++;
      stored = { ...stored, evidence: value };
      return true;
    },
  };
  return {
    rows,
    inspect() {
      if (!stored) throw new Error("No reservation");
      return { ...stored };
    },
    tamper(patch: Partial<SealedRow>) {
      if (!stored) throw new Error("No reservation");
      stored = { ...stored, ...patch };
    },
    changes: () => changes,
  };
}

async function open(rows: Rows, byte = 1) {
  const key = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(32).fill(byte),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"]
  );
  return createArchive(rows, crypto, key);
}

describe("protected originals", () => {
  test("survives cold starts and keeps the original sealed and unchanged through receipt", async () => {
    const db = fixture();
    const archive = await open(db.rows);
    expect(await archive.read(binding)).toBeUndefined();
    expect(await archive.reserve(original)).toBe(true);
    const first = db.inspect();
    const [firstLine] = TEXT.split("\n");
    if (!firstLine) throw new Error("Missing fixture text");
    expect(JSON.stringify(first)).not.toContain(firstLine);
    expect(await archive.read(binding)).toEqual(reserved);
    expect(await archive.advance(reserved, accepted)).toBe(true);
    const reopened = await open(db.rows);
    const ack = { original, evidence: accepted };
    expect(await reopened.read(binding)).toEqual(ack);
    expect(await reopened.advance(ack, inserted)).toBe(true);
    expect(db.inspect().original).toBe(first.original);
    expect(db.inspect().evidence).not.toContain(ITEM);
    const restarted = await open(db.rows);
    expect(await restarted.read(binding)).toEqual({ original, evidence: inserted });
    expect(db.changes()).toBe(3);
  });

  test("reserves one immutable attempt under contention and refuses a changed read scope", async () => {
    const db = fixture();
    const archive = await open(db.rows);
    const winners = await Promise.all([archive.reserve(original), archive.reserve(original)]);
    expect(winners.sort()).toEqual([false, true]);
    expect(await archive.reserve({ ...original, body: "replacement" })).toBe(false);
    for (const change of [
      { projectId: ATTEMPT },
      { requestId: PROJECT },
      { attemptId: REQUEST },
      { revision: "revoked" },
      { scope: "foreign" },
      { recipient: binding.sender },
      { recipient: { ...binding.recipient, tenure: binding.recipient.tenure + 1 } },
      { sender: { ...binding.sender, tenure: binding.sender.tenure + 1 } },
      { expiresAtMs: binding.expiresAtMs + 1 },
    ])
      expect(await archive.read({ ...binding, ...change })).toBeUndefined();
    expect(await archive.read(binding)).toEqual(reserved);
    expect(db.changes()).toBe(1);
  });

  test("protects the evidence transition against conflicting or repeated approvals", async () => {
    const db = fixture();
    const archive = await open(db.rows);
    await archive.reserve(original);
    expect(
      await archive.advance({ ...reserved, original: { ...original, body: "edited" } }, accepted)
    ).toBe(false);
    expect(await archive.advance(reserved, accepted)).toBe(true);
    expect(await archive.advance(reserved, inserted)).toBe(false);
    const previous = { original, evidence: accepted };
    expect(
      await archive.advance(previous, { ...inserted, receipt: { turnId: "foreign", itemId: ITEM } })
    ).toBe(false);
    const updated = await Promise.all([
      archive.advance(previous, inserted),
      archive.advance(previous, inserted),
    ]);
    expect(updated.sort()).toEqual([false, true]);
    expect(await archive.advance({ original, evidence: inserted }, accepted)).toBe(false);
    expect(db.changes()).toBe(3);
  });

  test("resolves a lost acceptance from a verified insertion without issuing another attempt", async () => {
    const db = fixture();
    const archive = await open(db.rows);
    await archive.reserve(original);
    expect(await archive.advance(reserved, inserted)).toBe(true);
    expect(await archive.read(binding)).toEqual({ original, evidence: inserted });
    expect(await archive.reserve(original)).toBe(false);
    expect(db.changes()).toBe(2);
  });

  test("refuses the wrong key, corrupted storage and transplanted receipt ciphertext", async () => {
    const db = fixture();
    const archive = await open(db.rows);
    await archive.reserve(original);
    await archive.advance(reserved, inserted);
    const wrongKey = await open(db.rows, 2);
    await expect(wrongKey.read(binding)).rejects.toThrow(UNREADABLE);
    const prior = db.inspect();
    db.tamper({ original: "broken" });
    await expect(archive.read(binding)).rejects.toThrow(UNREADABLE);
    const other = fixture();
    const second = await open(other.rows);
    await second.reserve({ ...original, body: "other" });
    other.tamper({ evidence: prior.evidence });
    await expect(second.read(binding)).rejects.toThrow(UNREADABLE);
    db.tamper({ ...prior, requestId: PROJECT });
    await expect(archive.read({ ...binding, requestId: PROJECT })).rejects.toThrow(UNREADABLE);
  });
});
