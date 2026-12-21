/* eslint-disable custom/no-real-fs-in-tests -- the subject is the real private SQLite file and
   its cross-process write locking; an in-memory mock could not show a lost confirmation. */
/**
 * Tests for the retained-redemption ledger (mt#5579) against the real SQLite file.
 * Synthetic offers only; each test uses its own temporary private directory.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileResetLedger, RESET_LEDGER_FILE_NAME } from "./reset-ledger";
import { RESET_EVIDENCE_MAX_AGE_CAP_MS } from "./reset-offers";

const BINDING = "0123456789abcdef";
const OTHER = "fedcba9876543210";
const NOW = 1_800_000_000_000;
const dirs: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "reset-ledger-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const offer = (id: string, confirmedAt = NOW) => ({
  id,
  expiresAt: confirmedAt + 3_600_000,
  confirmedAt,
});

describe("file reset ledger commit", () => {
  test("decides on state read under the write lock and returns what it retained", async () => {
    const dir = tempDir();
    const first = createFileResetLedger(dir);
    const second = createFileResetLedger(dir);
    await first.commit(BINDING, NOW, () => ({ value: null, spend: [offer("a")] }));
    const seen = await second.commit(BINDING, NOW, (retained) => ({
      value: retained.map((s) => s.id),
      spend: [offer("b")],
    }));
    expect(seen).toEqual(["a"]);
    await expect(
      second.commit(BINDING, NOW, () => ({
        value: 1,
        spend: [{ ...offer("a"), confirmedAt: NOW + 3 }],
      }))
    ).rejects.toThrow();
    expect((await first.read(BINDING)).map((s) => s.id).sort()).toEqual(["a", "b"]);
  });
});

describe("file reset ledger", () => {
  test("reads empty when no ledger exists and creates nothing", async () => {
    const dir = tempDir();
    expect(await createFileResetLedger(dir).read(BINDING)).toEqual([]);
    expect(() => statSync(join(dir, RESET_LEDGER_FILE_NAME))).toThrow();
  });

  test("retains per binding, idempotently, in an owner-only file", async () => {
    const dir = tempDir();
    const ledger = createFileResetLedger(dir);
    await ledger.record(BINDING, [offer("a")], NOW);
    await ledger.record(BINDING, [offer("a"), offer("b")], NOW);
    await ledger.record(OTHER, [offer("c")], NOW);
    expect((await ledger.read(BINDING)).map((s) => s.id).sort()).toEqual(["a", "b"]);
    expect((await ledger.read(OTHER)).map((s) => s.id)).toEqual(["c"]);
    expect(statSync(join(dir, RESET_LEDGER_FILE_NAME)).mode & 0o077).toBe(0);
  });

  test("a differing expiry or confirmation instant for a retained id is rejected; the first stands", async () => {
    const ledger = createFileResetLedger(tempDir());
    await ledger.record(BINDING, [offer("a")], NOW);
    await expect(
      ledger.record(BINDING, [{ ...offer("a"), expiresAt: NOW + 9_000_000 }], NOW)
    ).rejects.toThrow(/conflict/);
    await expect(
      ledger.record(BINDING, [{ ...offer("a"), confirmedAt: NOW + 5 }], NOW)
    ).rejects.toThrow(/conflict/);
    await ledger.record(BINDING, [offer("a")], NOW); // exact replay stays harmless
    expect(await ledger.read(BINDING)).toEqual([offer("a")]);
  });

  test("a stale replay on another handle after a conflicting write is rejected and rolls the batch back", async () => {
    const dir = tempDir();
    const first = createFileResetLedger(dir);
    const second = createFileResetLedger(dir);
    expect(await second.read(BINDING)).toEqual([]); // stale reader sees an empty ledger
    await first.record(BINDING, [offer("a")], NOW);
    await expect(
      second.record(BINDING, [offer("n"), { ...offer("a"), confirmedAt: NOW + 7 }], NOW)
    ).rejects.toThrow(/conflict/);
    expect(await first.read(BINDING)).toEqual([offer("a")]); // "n" rolled back
  });

  test("conflicting duplicates within one batch reject the whole batch; identical ones pass", async () => {
    const ledger = createFileResetLedger(tempDir());
    await expect(
      ledger.record(BINDING, [offer("x"), { ...offer("x"), expiresAt: NOW + 1 }], NOW)
    ).rejects.toThrow(/conflict/);
    expect(await ledger.read(BINDING)).toEqual([]);
    await ledger.record(BINDING, [offer("x"), offer("x")], NOW);
    expect(await ledger.read(BINDING)).toEqual([offer("x")]);
  });

  test("overlapping writers in separate processes never drop each other's confirmations", async () => {
    const dir = tempDir();
    const module = join(import.meta.dir, "reset-ledger.ts");
    const writers = Array.from({ length: 8 }, (_, i) =>
      Bun.spawn(
        [
          process.execPath,
          "-e",
          `import { createFileResetLedger } from ${JSON.stringify(module)};
           await createFileResetLedger(${JSON.stringify(dir)}).record(${JSON.stringify(BINDING)},
             [{ id: "o${i}", expiresAt: 1800003600000, confirmedAt: 1800000000000 + ${i} }], 1800000000000);`,
        ],
        { stdout: "pipe", stderr: "pipe" }
      )
    );
    const codes = await Promise.all(writers.map((w) => w.exited));
    expect(codes).toEqual(writers.map(() => 0));
    const ids = (await createFileResetLedger(dir).read(BINDING)).map((s) => s.id).sort();
    expect(ids).toEqual(Array.from({ length: 8 }, (_, i) => `o${i}`));
  });

  test("concurrent in-process writes are all retained", async () => {
    const dir = tempDir();
    const ledger = createFileResetLedger(dir);
    await Promise.all(
      Array.from({ length: 12 }, (_, i) => ledger.record(BINDING, [offer(`p${i}`, NOW + i)], NOW))
    );
    expect(await ledger.read(BINDING)).toHaveLength(12);
  });

  test("never evicts a still-relevant tombstone by count: overflow fails the write atomically", async () => {
    const ledger = createFileResetLedger(tempDir());
    const live = (i: number) => ({
      id: `l${i}`,
      expiresAt: NOW + 6 * 3_600_000,
      confirmedAt: NOW + i,
    });
    for (let i = 0; i < 20; i++) {
      await ledger.record(
        BINDING,
        Array.from({ length: 10 }, (_, j) => live(i * 10 + j)),
        NOW
      );
    }
    expect(await ledger.read(BINDING)).toHaveLength(200);
    await expect(ledger.record(BINDING, [live(999)], NOW)).rejects.toThrow();
    const after = await ledger.read(BINDING);
    expect(after).toHaveLength(200);
    expect(after.some((s) => s.id === "l0")).toBe(true);
    expect(after.some((s) => s.id === "l999")).toBe(false);
  });

  test("drops only tombstones no valid evidence can still list", async () => {
    const ledger = createFileResetLedger(tempDir());
    const old = { id: "old", expiresAt: NOW, confirmedAt: NOW - 1_000 };
    await ledger.record(BINDING, [old], NOW);
    // Within the longest evidence lifetime after expiry the tombstone is kept.
    await ledger.record(BINDING, [offer("b")], NOW + RESET_EVIDENCE_MAX_AGE_CAP_MS);
    expect((await ledger.read(BINDING)).map((s) => s.id).sort()).toEqual(["b", "old"]);
    await ledger.record(BINDING, [offer("c")], NOW + RESET_EVIDENCE_MAX_AGE_CAP_MS + 1);
    expect((await ledger.read(BINDING)).map((s) => s.id).sort()).toEqual(["b", "c"]);
  });

  test("a write that cannot be made rejects instead of resolving", async () => {
    const dir = tempDir();
    const blocker = join(dir, "not-a-dir");
    writeFileSync(blocker, "x");
    await expect(
      createFileResetLedger(blocker).record(BINDING, [offer("a")], NOW)
    ).rejects.toThrow();
  });

  test("refuses a symlinked ledger and an invalid binding", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "target"), "");
    symlinkSync(join(dir, "target"), join(dir, RESET_LEDGER_FILE_NAME));
    const ledger = createFileResetLedger(dir);
    await expect(ledger.read(BINDING)).rejects.toThrow();
    await expect(ledger.record(BINDING, [offer("a")], NOW)).rejects.toThrow();
    await expect(createFileResetLedger(tempDir()).read("nope")).rejects.toThrow();
  });
});
