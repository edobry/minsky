/* eslint-disable custom/no-real-fs-in-tests -- the subject is the real private SQLite file, its
   owner-only permissions and its per-account isolation; an in-memory mock could show none. */
/**
 * Tests for the stored readings of unused limit resets. Made-up readings only; each test uses
 * its own temporary private directory.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  USAGE_PAGE_SOURCE,
  reportResetOffers,
  type KnownResetOffers,
  type ResetOfferReading,
  type ResetUse,
} from "./reset-offer-reading";
import {
  RESET_OFFER_STORE_FILE_NAME,
  createFileResetOfferStore,
} from "./reset-offer-reading-store";

const A = "0123456789abcdef";
const B = "fedcba9876543210";
const NOW = Date.parse("2026-12-24T05:00:00Z");
const HOUR = 3_600_000;
const FABLE = { kind: "model", model: "fable" } as const;
const dirs: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "reset-offer-store-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const known = (readAt: number, count: number): KnownResetOffers => ({
  kind: "known",
  readAt,
  source: USAGE_PAGE_SOURCE,
  offers: Array.from({ length: count }, () => ({ scope: FABLE, expiresOn: "2027-03-08" })),
});
const failed = (readAt: number): ResetOfferReading => ({
  kind: "unknown",
  readAt,
  source: USAGE_PAGE_SOURCE,
  reason: "signed-out",
});
const rowCount = (dir: string, table: string): number => {
  const db = new Database(join(dir, RESET_OFFER_STORE_FILE_NAME), { readonly: true });
  try {
    return db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n ?? -1;
  } finally {
    db.close(false);
  }
};
const READINGS = "reset_offer_readings_v1";

describe("createFileResetOfferStore", () => {
  test("no store yet: nothing is known and no file is made by reading", async () => {
    const dir = tempDir();
    expect(await createFileResetOfferStore(dir).view(A)).toEqual({
      latest: null,
      lastKnown: null,
      uses: [],
    });
    expect(existsSync(join(dir, RESET_OFFER_STORE_FILE_NAME))).toBe(false);
  });

  test("a count of 1 and then 0 stores one use with the window between the readings", async () => {
    const store = createFileResetOfferStore(tempDir());
    expect(await store.record(A, known(NOW - 2 * HOUR, 1))).toEqual({ outcome: "added", uses: [] });

    const second = await store.record(A, known(NOW, 0));

    const use: ResetUse = {
      scope: FABLE,
      count: 1,
      cause: "used",
      after: NOW - 2 * HOUR,
      before: NOW,
    };
    expect(second).toEqual({ outcome: "added", uses: [use] });
    expect(await store.view(A)).toEqual({
      latest: known(NOW, 0),
      lastKnown: known(NOW, 0),
      uses: [use],
    });
  });

  test("a known zero is stored as a reading with no offers", async () => {
    const store = createFileResetOfferStore(tempDir());
    await store.record(A, known(NOW, 0));
    expect((await store.view(A)).latest).toEqual({
      kind: "known",
      readAt: NOW,
      source: USAGE_PAGE_SOURCE,
      offers: [],
    });
  });

  test("the same reading again moves the time and adds no row", async () => {
    const dir = tempDir();
    const store = createFileResetOfferStore(dir);
    await store.record(A, known(NOW - HOUR, 1));

    expect(await store.record(A, known(NOW, 1))).toEqual({ outcome: "confirmed", uses: [] });

    expect(rowCount(dir, READINGS)).toBe(1);
    expect((await store.view(A)).latest).toEqual(known(NOW, 1));
  });

  test("a failed read keeps the earlier reading, and is reported with that reading's age", async () => {
    const store = createFileResetOfferStore(tempDir());
    await store.record(A, known(NOW - 3 * HOUR, 1));
    await store.record(A, failed(NOW - HOUR));

    const view = await store.view(A);

    expect(view.latest).toEqual(failed(NOW - HOUR));
    expect(view.lastKnown).toEqual(known(NOW - 3 * HOUR, 1));
    expect(reportResetOffers(view, NOW)).toMatchObject({
      status: "unknown",
      lastAttempt: { reason: "signed-out", ageMs: HOUR },
      reading: { ageMs: 3 * HOUR, count: 1, stale: false },
    });
  });

  test("a use is found across a failed read, from the last known reading", async () => {
    const store = createFileResetOfferStore(tempDir());
    await store.record(A, known(NOW - 3 * HOUR, 2));
    await store.record(A, failed(NOW - HOUR));

    const { uses } = await store.record(A, known(NOW, 1));

    expect(uses).toEqual([
      { scope: FABLE, count: 1, cause: "used", after: NOW - 3 * HOUR, before: NOW },
    ]);
  });

  test("a reading older than the latest is not written", async () => {
    const dir = tempDir();
    const store = createFileResetOfferStore(dir);
    await store.record(A, known(NOW, 0));

    expect(await store.record(A, known(NOW - HOUR, 1))).toEqual({
      outcome: "ignored-older",
      uses: [],
    });

    expect(rowCount(dir, READINGS)).toBe(1);
    expect((await store.view(A)).uses).toEqual([]);
  });

  test("one account never sees another's readings or uses", async () => {
    const store = createFileResetOfferStore(tempDir());
    await store.record(A, known(NOW - HOUR, 1));
    await store.record(A, known(NOW, 0));
    await store.record(B, known(NOW, 2));

    expect((await store.view(B)).uses).toEqual([]);
    expect((await store.view(B)).latest).toEqual(known(NOW, 2));
    expect((await store.view(A)).uses).toHaveLength(1);
  });

  test("the file is private, and a binding that is no token is refused", async () => {
    const dir = tempDir();
    const store = createFileResetOfferStore(dir);
    await store.record(A, known(NOW, 0));

    expect(statSync(join(dir, RESET_OFFER_STORE_FILE_NAME)).mode & 0o777).toBe(0o600);
    await expect(store.view("not-a-binding")).rejects.toThrow("invalid binding");
    await expect(store.record("../x", known(NOW, 0))).rejects.toThrow("invalid binding");
  });

  test("a reading with a field the schema does not know is refused, and a changed row fails the read", async () => {
    const dir = tempDir();
    const store = createFileResetOfferStore(dir);
    const typed: ResetOfferReading = Object.assign(known(NOW, 0), { note: "typed by hand" });
    await expect(store.record(A, typed)).rejects.toThrow();

    await store.record(A, known(NOW, 0));
    const db = new Database(join(dir, RESET_OFFER_STORE_FILE_NAME));
    db.query(`UPDATE ${READINGS} SET reading = ?`).run(JSON.stringify({ kind: "known" }));
    db.close(false);

    await expect(store.view(A)).rejects.toThrow();
  });
});
