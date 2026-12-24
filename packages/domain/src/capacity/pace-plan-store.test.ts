/* eslint-disable custom/no-real-fs-in-tests -- the subject is the real private SQLite file, the
   table it shares with the promotion history and its per-account isolation; an in-memory mock
   could show none. */
/**
 * Tests for the pace plan store (mt#6285). Made-up plans only; each test uses its own temporary
 * private directory.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pacePlanSchema } from "./pace-plan";
import { createFilePacePlanStore } from "./pace-plan-store";
import { createFilePromotionStore, PROMOTION_STORE_FILE_NAME } from "./promotion-store";

const A = "0123456789abcdef";
const B = "fedcba9876543210";
const NOW = Date.parse("2026-03-10T12:00:00Z");
const FAST = "Fast, with savings";
const dirs: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "pace-plan-store-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const plan = (name: string) =>
  pacePlanSchema.parse({
    name,
    why: "Keep work going every day until the week renews.",
    strategy: "spread-evenly",
    setBy: "the principal",
    chosenAt: NOW - 60_000,
    dailySharePoints: 12,
  });

describe("file pace plan store", () => {
  test("reads empty without creating anything", async () => {
    const dir = tempDir();
    expect(await createFilePacePlanStore(dir).history(A)).toEqual([]);
    expect(existsSync(join(dir, PROMOTION_STORE_FILE_NAME))).toBe(false);
  });

  test("a recorded plan is read back, and a second one is added after it", async () => {
    const store = createFilePacePlanStore(tempDir());
    const first = await store.record(A, NOW, plan(FAST));
    expect(first).toEqual({ seq: 1, recordedAt: NOW, plan: plan(FAST) });
    await store.record(A, NOW + 1_000, plan("Spread to the renewal"));
    const history = await store.history(A);
    expect(history.map((p) => [p.seq, p.recordedAt, p.plan.name])).toEqual([
      [1, NOW, FAST],
      [2, NOW + 1_000, "Spread to the renewal"],
    ]);
  });

  test("reading a file the promotion history made changes nothing in it", async () => {
    const dir = tempDir();
    // The promotion store creates the file with its own tables and no plan table.
    await createFilePromotionStore(dir).apply(A, NOW, () => ({ value: null, change: null }));
    const path = join(dir, PROMOTION_STORE_FILE_NAME);
    const tables = () => {
      const db = new Database(path, { readonly: true });
      const names = db
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => row.name);
      db.close(false);
      return names.sort();
    };
    const before = { tables: tables(), size: statSync(path).size };
    expect(before.tables).not.toContain("pace_plans_v1");
    expect(await createFilePacePlanStore(dir).history(A)).toEqual([]);
    expect({ tables: tables(), size: statSync(path).size }).toEqual(before);
  });

  test("one account never reads another's plans", async () => {
    const store = createFilePacePlanStore(tempDir());
    await store.record(A, NOW, plan(FAST));
    expect(await store.history(B)).toEqual([]);
    await expect(store.history("not-a-binding")).rejects.toThrow("invalid binding");
  });

  test("lives in the promotion history's private file and leaves that history readable", async () => {
    const dir = tempDir();
    await createFilePacePlanStore(dir).record(A, NOW, plan(FAST));
    const file = statSync(join(dir, PROMOTION_STORE_FILE_NAME));
    expect(file.mode & 0o077).toBe(0);
    expect(await createFilePromotionStore(dir).events(A)).toEqual([]);
    expect(await createFilePacePlanStore(dir).history(A)).toHaveLength(1);
  });

  test("a row that no longer holds a valid plan fails the read instead of being trusted", async () => {
    const dir = tempDir();
    const store = createFilePacePlanStore(dir);
    await store.record(A, NOW, plan(FAST));
    const db = new Database(join(dir, PROMOTION_STORE_FILE_NAME));
    db.query("UPDATE pace_plans_v1 SET plan = ? WHERE binding = ?").run('{"name":""}', A);
    db.close(false);
    await expect(store.history(A)).rejects.toThrow();
  });

  test("refuses to record what is not a valid plan", async () => {
    const store = createFilePacePlanStore(tempDir());
    const invalid = { ...plan(FAST), dailySharePoints: 400 };
    await expect(store.record(A, NOW, invalid)).rejects.toThrow();
    expect(await store.history(A)).toEqual([]);
  });
});
