import { describe, expect, test } from "bun:test";
import { createArchive, type Rows, type SealedRow } from "./archive";
import { createDispatchArchive } from "./dispatch-archive";
import { attemptFor, DELIVERY } from "./dispatch-fixtures";
import { example, ITEM, TEXT, TURN } from "./test-fixtures";
import type { StoredAttempt } from "./dispatch-model";

const ALGORITHM = "AES-GCM";
const failure = "Unreadable delivery record";
const accepted = { state: "accepted", turnId: TURN } as const;
const inserted = { state: "inserted", receipt: { turnId: TURN, itemId: ITEM } } as const;

function newKey() {
  return crypto.subtle.generateKey({ name: ALGORITHM, length: 256 }, false, ["encrypt", "decrypt"]);
}

function storage() {
  const tx = Symbol("writer-owned transaction");
  let saved: SealedRow | undefined;
  const rows: Rows = {
    async insert(row) {
      if (saved) return false;
      saved = structuredClone(row);
      return true;
    },
    async find() {
      return structuredClone(saved);
    },
    async replaceEvidence(before, next, fresh) {
      if (!saved || !fresh() || saved.evidence !== before.evidence) return false;
      saved.evidence = next;
      return true;
    },
  };
  return {
    rows,
    tx,
    get sealed() {
      if (!saved) throw new Error("No saved original");
      return saved;
    },
    open(key: CryptoKey) {
      return createDispatchArchive(
        {
          async insert(received: symbol, row) {
            if (received !== tx) throw new Error("Wrong transaction");
            return rows.insert(row);
          },
          find: rows.find,
          replaceEvidence: rows.replaceEvidence,
        },
        crypto,
        key
      );
    },
  };
}

describe("sealed Interchat delivery", () => {
  for (const kind of ["service", "chat"] as const) {
    test(`reopens the exact ${kind} original and can attach evidence only once`, async () => {
      const s = storage();
      const key = await newKey();
      const attempt = attemptFor(kind);
      const pending: StoredAttempt = { attempt, evidence: { state: "reserved" } };
      const first = s.open(key);
      expect(await first.insert(s.tx, attempt)).toBe(true);
      expect(await first.insert(s.tx, attempt)).toBe(false);
      expect(s.sealed.requestId).toBe(DELIVERY);
      expect(s.sealed.original).not.toContain(TEXT);
      expect(s.sealed.original).not.toContain(attempt.submission.requestId);
      expect(s.sealed.evidence).toBeNull();
      const saved = s.sealed.original;
      const next = s.open(key);
      expect(await next.read(attempt)).toEqual(pending);
      expect(await next.advance(pending, accepted, () => false)).toBe(false);
      expect(await next.advance(pending, accepted, () => true)).toBe(true);
      expect(await next.advance(pending, inserted, () => true)).toBe(false);
      const prior = { attempt, evidence: accepted };
      expect(
        await next.advance(
          prior,
          { state: "inserted", receipt: { turnId: ITEM, itemId: ITEM } },
          () => true
        )
      ).toBe(false);
      expect(await next.advance(prior, inserted, () => true)).toBe(true);
      expect(await next.advance(prior, inserted, () => true)).toBe(false);
      expect(s.sealed.original).toBe(saved);
      expect(s.sealed.evidence).not.toContain(ITEM);
      expect(await s.open(key).read(attempt)).toEqual({ attempt, evidence: inserted });
    });
  }

  test("reads a prior callback row created independently of the extracted codec", async () => {
    const s = storage();
    const key = await newKey();
    const original = example();
    const { projectId, requestId, attemptId } = original.binding;
    const encoder = new TextEncoder();
    // Reproduce the persisted v1 writer, including its exact header and nonce placement.
    async function previous(value: unknown, sealed: string | null) {
      const bytes = encoder.encode(JSON.stringify(value));
      const metadata = ["minsky.delivery.v1", projectId, requestId, attemptId, sealed];
      const additionalData = encoder.encode(JSON.stringify(metadata));
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const cipher = await crypto.subtle.encrypt(
        { name: ALGORITHM, iv, additionalData },
        key,
        bytes
      );
      return Buffer.concat([iv, new Uint8Array(cipher)]).toString("base64url");
    }
    const message = await previous(original, null);
    const evidence = await previous(inserted, message);
    await s.rows.insert({ projectId, requestId, attemptId, original: message, evidence });
    const reopened = createArchive(s.rows, crypto, key);
    expect(await reopened.read(original.binding)).toEqual({ original, evidence: inserted });
    expect(s.sealed.original).toBe(message);
    expect(s.sealed.evidence).toBe(evidence);
  });

  test("requires the full immutable attempt on a read, including its principal", async () => {
    const s = storage();
    const attempt = attemptFor("service");
    const a = s.open(await newKey());
    expect(await a.insert(s.tx, attempt)).toBe(true);
    for (const changed of [
      attemptFor("chat"),
      { ...attempt, submission: { ...attempt.submission, body: TEXT.normalize() } },
      { ...attempt, grant: { ...attempt.grant, revision: "other" } },
      { ...attempt, transportRevision: "other" },
    ]) {
      expect(await a.read(changed)).toBeUndefined();
    }
    await expect(s.open(await newKey()).read(attempt)).rejects.toThrow(failure);
  });

  test("keeps private v1 callbacks separate even for identical storage keys", async () => {
    const s = storage();
    const key = await newKey();
    const legacy = createArchive(s.rows, crypto, key);
    const original = example();
    original.binding.requestId = DELIVERY;
    expect(await legacy.reserve(original)).toBe(true);
    const attempt = attemptFor("chat");
    await expect(s.open(key).read(attempt)).rejects.toThrow(failure);
    expect((await legacy.read(original.binding))?.original).toEqual(original);
    const other = storage();
    expect(await other.open(key).insert(other.tx, attempt)).toBe(true);
    await expect(createArchive(other.rows, crypto, key).read(original.binding)).rejects.toThrow(
      failure
    );
  });

  test("denies an evidence transplant even for the same exact message and keys", async () => {
    const left = storage();
    const right = storage();
    const key = await newKey();
    const attempt = attemptFor("service");
    const a = left.open(key);
    const b = right.open(key);
    expect(await a.insert(left.tx, attempt)).toBe(true);
    expect(await b.insert(right.tx, attempt)).toBe(true);
    expect(
      await a.advance({ attempt, evidence: { state: "reserved" } }, inserted, () => true)
    ).toBe(true);
    right.sealed.evidence = left.sealed.evidence;
    await expect(b.read(attempt)).rejects.toThrow(failure);
  });
});
