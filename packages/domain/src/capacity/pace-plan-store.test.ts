/* eslint-disable custom/no-real-fs-in-tests -- the subject is the real private SQLite file, the
   table it shares with the promotion history and its per-account isolation; an in-memory mock
   could show none. */
/**
 * Tests for the pace plan store (mt#6285). Made-up plans only; each test uses its own temporary
 * private directory.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pacePlanSchema, type StoredPacePlan } from "./pace-plan";
import { createFilePacePlanStore } from "./pace-plan-store";
import {
  createFilePromotionStore,
  PROMOTION_STORE_FILE_NAME,
  readPromotionEvents,
} from "./promotion-store";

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

const PLANS_TABLE = "pace_plans_v1";

/** The tables a store file holds and its size: what a read must leave as it was. */
function stateOf(path: string): { tables: string[]; size: number } {
  const db = new Database(path, { readonly: true });
  const tables = db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((row) => row.name);
  db.close(false);
  return { tables: tables.sort(), size: statSync(path).size };
}

const plan = (name: string) =>
  pacePlanSchema.parse({
    name,
    why: "Keep work going every day until the week renews.",
    strategy: "spread-evenly",
    setBy: "the principal",
    chosenAt: NOW - 60_000,
    dailySharePoints: 12,
  });

const allowAppend = async (append: () => StoredPacePlan | null) => append();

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

  test("an answer replaced after revalidation cannot reach the insert", async () => {
    const store = createFilePacePlanStore(tempDir());
    const previous = await store.record(A, NOW, plan(FAST));
    let revision = 1;
    const written = await store.recordIfUnchanged(A, NOW + 1, plan("New week"), {
      previous,
      authorized: () => true,
      revalidate: async () => {
        const accepted = revision === 1;
        revision++;
        return accepted;
      },
      fence: async (append) => (revision === 1 ? append() : null),
    });
    expect(written).toBeNull();
    expect(await store.history(A)).toEqual([previous]);
  });

  test("the operation must still be valid after staging the new row", async () => {
    const store = createFilePacePlanStore(tempDir());
    const previous = await store.record(A, NOW, plan(FAST));
    let inside = false;
    let checks = 0;
    const written = await store.recordIfUnchanged(A, NOW + 1, plan("Account switched"), {
      previous,
      revalidate: async () => true,
      fence: async (append) => {
        inside = true;
        try {
          return append();
        } finally {
          inside = false;
        }
      },
      authorized: () => !inside || ++checks === 1,
    });
    expect(written).toBeNull();
    expect(checks).toBeGreaterThan(1);
    expect(await store.history(A)).toEqual([previous]);
  });

  test("two previews of the same prior plan allow just one replacement", async () => {
    const dir = tempDir();
    const store = createFilePacePlanStore(dir);
    const other = createFilePacePlanStore(dir);
    const previous = await store.record(A, NOW, plan(FAST));
    const check = {
      previous,
      authorized: () => true,
      revalidate: async () => true,
      fence: allowAppend,
    };
    const next = plan("Worker share");
    const [one, two] = await Promise.all([
      store.recordIfUnchanged(A, NOW + 1, next, check),
      other.recordIfUnchanged(A, NOW + 1, next, check),
    ]);
    const expected = { seq: 2, plan: next, recordedAt: NOW + 1 };
    expect([one, two].filter((item) => item !== null)).toEqual([expected]);
    expect(await other.recordIfUnchanged(A, NOW + 2, next, check)).toBeNull();
    expect(await store.history(A)).toEqual([previous, expected]);
    expect(await store.history(B)).toEqual([]);
  });

  test("revalidates the decision before append and keeps the previous plan on refusal", async () => {
    const store = createFilePacePlanStore(tempDir());
    const previous = await store.record(A, NOW, plan(FAST));
    const refused = await store.recordIfUnchanged(A, NOW + 1, plan("Unconfirmed"), {
      previous,
      authorized: () => true,
      revalidate: async () => false,
      fence: allowAppend,
    });
    expect(refused).toBeNull();
    expect(await store.history(A)).toEqual([previous]);
  });

  test("a revoked operation or a different prior plan leaves the entire history intact", async () => {
    const store = createFilePacePlanStore(tempDir());
    const previous = await store.record(A, NOW, plan(FAST));
    const next = plan("Revised share");
    const attempt = (prior: typeof previous | null, authorized = true) =>
      store.recordIfUnchanged(A, NOW + 1, next, {
        previous: prior,
        authorized: () => authorized,
        revalidate: async () => true,
        fence: allowAppend,
      });
    expect(await attempt(previous, false)).toBeNull();
    expect(await attempt(null)).toBeNull();
    expect(await attempt({ ...previous, plan: next })).toBeNull();
    expect(await attempt({ ...previous, recordedAt: NOW - 1 })).toBeNull();
    expect(await store.history(A)).toEqual([previous]);
  });

  test("reading a file the promotion history made changes nothing in it", async () => {
    const dir = tempDir();
    // The promotion store creates the file with its own tables and no plan table.
    await createFilePromotionStore(dir).apply(A, NOW, () => ({ value: null, change: null }));
    const path = join(dir, PROMOTION_STORE_FILE_NAME);
    const before = stateOf(path);
    expect(before.tables).not.toContain(PLANS_TABLE);
    expect(await createFilePacePlanStore(dir).history(A)).toEqual([]);
    expect(stateOf(path)).toEqual(before);
  });

  test("reading the promotion history adds nothing to an empty file or to one with only plans", async () => {
    const dir = tempDir();
    const path = join(dir, PROMOTION_STORE_FILE_NAME);
    // An empty private file: nothing was ever recorded in it.
    writeFileSync(path, "", { mode: 0o600 });
    expect(await readPromotionEvents(dir, A)).toEqual([]);
    expect(await createFilePacePlanStore(dir).history(A)).toEqual([]);
    expect(statSync(path).size).toBe(0);
    expect(readdirSync(dir)).toEqual([PROMOTION_STORE_FILE_NAME]);
    // Then a plan is recorded, and no promotion ever was.
    await createFilePacePlanStore(dir).record(A, NOW, plan(FAST));
    const before = stateOf(path);
    expect(before.tables).toEqual([PLANS_TABLE]);
    expect(await readPromotionEvents(dir, A)).toEqual([]);
    expect(await createFilePromotionStore(dir).everything()).toEqual({
      events: new Map(),
      marks: [],
    });
    expect(stateOf(path)).toEqual(before);
    expect(readdirSync(dir)).toEqual([PROMOTION_STORE_FILE_NAME]);
    await expect(readPromotionEvents(dir, "not-a-binding")).rejects.toThrow("invalid binding");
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
