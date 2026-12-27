/* eslint-disable custom/no-real-fs-in-tests -- the subject is what a pace read leaves on disk in
   the real private SQLite file; an in-memory store could not show a table being created. */
/**
 * The pace read changes nothing on disk (mt#6285). It is put together from the same file wiring
 * the live read uses, over a temporary private directory. Every plan and value here is made up.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NO_PACE_HISTORY } from "@minsky/domain/capacity/pace-history";
import { pacePlanSchema } from "@minsky/domain/capacity/pace-plan";
import { createFilePacePlanStore } from "@minsky/domain/capacity/pace-plan-store";
import {
  createFilePromotionStore,
  PROMOTION_STORE_FILE_NAME,
} from "@minsky/domain/capacity/promotion-store";
import { promotionChangeSchema } from "@minsky/domain/capacity/promotions";
import { assemblePace, filePaceRecords, type PaceSource } from "./capacity-pace";

const NATIVE = "11111111-2222-4333-8444-555555555555";
const BINDING = "0123456789abcdef";
const NOW = Date.parse("2026-03-10T12:00:00Z");
const HOUR = 3_600_000;
const RESET_ID = "fable-reset-test";
const dirs: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "pace-read-files-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** The live read's own file wiring, with a made-up account and no stored readings. */
const sourceOver = (dir: string): PaceSource => ({
  account: async () => ({ nativeId: NATIVE, binding: BINDING }),
  ...filePaceRecords(dir),
  history: async () => NO_PACE_HISTORY,
  linkFor: async () => () => undefined,
});

function tablesOf(path: string): string[] {
  const db = new Database(path, { readonly: true });
  const names = db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((row) => row.name);
  db.close(false);
  return names.sort();
}

describe("the pace read and the private file", () => {
  test("with no file it reads no plan and no reset, and creates nothing", async () => {
    const dir = tempDir();
    expect(await assemblePace(sourceOver(dir), NOW)).toMatchObject({
      kind: "pace",
      plan: { state: "none" },
      reset: { state: "none", reason: "no-reset-recorded" },
    });
    expect(readdirSync(dir)).toEqual([]);
  });

  test("an empty file stays empty", async () => {
    const dir = tempDir();
    const path = join(dir, PROMOTION_STORE_FILE_NAME);
    writeFileSync(path, "", { mode: 0o600 });
    expect(await assemblePace(sourceOver(dir), NOW)).toMatchObject({
      kind: "pace",
      plan: { state: "none" },
      reset: { state: "none", reason: "no-reset-recorded" },
    });
    expect(statSync(path).size).toBe(0);
    expect(readdirSync(dir)).toEqual([PROMOTION_STORE_FILE_NAME]);
  });

  test("a file that holds only a recorded plan gets no table added by the read", async () => {
    const dir = tempDir();
    const path = join(dir, PROMOTION_STORE_FILE_NAME);
    const plan = pacePlanSchema.parse({
      name: "Spread to the renewal",
      why: "Made up for this test.",
      strategy: "spread-evenly",
      setBy: "the principal",
      chosenAt: NOW - 60_000,
    });
    await createFilePacePlanStore(dir).record(BINDING, NOW - 30_000, plan);
    const before = { tables: tablesOf(path), size: statSync(path).size };
    expect(before.tables).toEqual(["pace_plans_v1"]);
    expect(await assemblePace(sourceOver(dir), NOW)).toMatchObject({
      kind: "pace",
      plan: { state: "active", name: "Spread to the renewal" },
    });
    expect({ tables: tablesOf(path), size: statSync(path).size }).toEqual(before);
    expect(readdirSync(dir)).toEqual([PROMOTION_STORE_FILE_NAME]);
  });

  test("a recorded reset is read through the same wiring, and the file stays as it was", async () => {
    const dir = tempDir();
    const path = join(dir, PROMOTION_STORE_FILE_NAME);
    const confirmedAt = NOW - HOUR;
    const [record, confirm] = [
      {
        action: "record",
        record: {
          id: RESET_ID,
          provider: "anthropic",
          plan: null,
          source: "operator-observed",
          observedAt: confirmedAt - HOUR,
          timezone: "UTC",
          start: { exact: confirmedAt - 2 * HOUR, notBefore: null, notAfter: null },
          endsAt: NOW + 720 * HOUR,
          terms: {
            kind: "reset-grant",
            count: 1,
            resetScope: ["model:fable"],
            models: ["fable"],
            surfaces: null,
          },
        },
      },
      { action: "confirm", id: RESET_ID, confirmedAt, availability: "shown" },
    ].map((raw) => promotionChangeSchema.parse(raw));
    // Recorded by the store that may write, as the promotion commands do.
    const store = createFilePromotionStore(dir);
    await store.apply(BINDING, confirmedAt, () => ({ value: null, change: record ?? null }));
    await store.apply(BINDING, confirmedAt, () => ({ value: null, change: confirm ?? null }));
    const before = { tables: tablesOf(path), size: statSync(path).size };
    expect(await assemblePace(sourceOver(dir), NOW)).toMatchObject({
      kind: "pace",
      reset: {
        state: "not-yet",
        clears: { known: true, value: "fable" },
        confirmedAt: { known: true, value: confirmedAt },
      },
    });
    expect({ tables: tablesOf(path), size: statSync(path).size }).toEqual(before);
    expect(readdirSync(dir)).toEqual([PROMOTION_STORE_FILE_NAME]);
  });
});
