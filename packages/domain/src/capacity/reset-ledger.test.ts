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

const BINDING = "0123456789abcdef";
const OTHER = "fedcba9876543210";
const dirs: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "reset-ledger-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const offer = (id: string, confirmedAt = 1_800_000_000_000) => ({
  id,
  expiresAt: confirmedAt + 3_600_000,
  confirmedAt,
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
    await ledger.record(BINDING, [offer("a")]);
    await ledger.record(BINDING, [offer("a"), offer("b")]);
    await ledger.record(OTHER, [offer("c")]);
    expect((await ledger.read(BINDING)).map((s) => s.id).sort()).toEqual(["a", "b"]);
    expect((await ledger.read(OTHER)).map((s) => s.id)).toEqual(["c"]);
    expect(statSync(join(dir, RESET_LEDGER_FILE_NAME)).mode & 0o077).toBe(0);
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
             [{ id: "o${i}", expiresAt: 1800003600000, confirmedAt: 1800000000000 + ${i} }]);`,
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
      Array.from({ length: 12 }, (_, i) =>
        ledger.record(BINDING, [offer(`p${i}`, 1_800_000_000_000 + i)])
      )
    );
    expect(await ledger.read(BINDING)).toHaveLength(12);
  });

  test("a write that cannot be made rejects instead of resolving", async () => {
    const dir = tempDir();
    const blocker = join(dir, "not-a-dir");
    writeFileSync(blocker, "x");
    await expect(createFileResetLedger(blocker).record(BINDING, [offer("a")])).rejects.toThrow();
  });

  test("refuses a symlinked ledger and an invalid binding", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "target"), "");
    symlinkSync(join(dir, "target"), join(dir, RESET_LEDGER_FILE_NAME));
    const ledger = createFileResetLedger(dir);
    await expect(ledger.read(BINDING)).rejects.toThrow();
    await expect(ledger.record(BINDING, [offer("a")])).rejects.toThrow();
    await expect(createFileResetLedger(tempDir()).read("nope")).rejects.toThrow();
  });
});
