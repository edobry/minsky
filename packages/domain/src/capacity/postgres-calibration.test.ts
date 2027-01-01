import { expect, test } from "bun:test";
import { buildCalibrationReport, calibrationRange, MAX_ROWS } from "./calibration-job";
import { publishCalibration, publishProjection } from "./calibration-publication";
import { projectPromotions } from "./promotion-projection";
import { createPostgresCalibration, type CalibrationQuery } from "./postgres-calibration";

const cutoffMs = Date.UTC(2026, 11, 20);
const token = { quotaRevision: 3, promotionRevision: 7, cutoffMs };
const projection = projectPromotions({ events: new Map(), marks: [] });
const publication = { token, projection };
const current = {
  quota: token.quotaRevision,
  revision: token.promotionRevision,
  cutoff: cutoffMs,
  checksum: projection.checksum,
  publication,
  latest: null,
};

type Row = Record<string, unknown>;
const READ = "isolation level repeatable read read only";
const WRITE = "isolation level read committed";
const SNAPSHOT = "capacity_calibration_snapshot";
const LOCK = "capacity_lock_quota";

function fixture(states: Row[], saved = true) {
  const order: string[] = [];
  const writes: unknown[] = [];
  const portable: unknown[] = [];
  const scans: { sql: string; params: unknown[]; size: number }[] = [];
  let active = false;
  const db = createPostgresCalibration({
    async begin<T>(mode: string, run: (tx: CalibrationQuery) => Promise<{ value: T }>) {
      if (active) throw new Error("overlapping-transactions");
      active = true;
      order.push(mode);
      try {
        const tx: CalibrationQuery = {
          unsafe(sql, params = []) {
            const rows: Row[] = [];
            if (sql.includes(SNAPSHOT)) {
              order.push("snapshot");
              const state = states.shift();
              if (state) rows.push(state);
            } else if (sql.includes(LOCK)) order.push("lock");
            else if (sql.includes("capacity_store_")) {
              order.push(sql.includes("store_projection") ? "projection" : "report");
              writes.push(JSON.parse(String(params[0])));
              if (sql.includes("store_projection")) portable.push(params[1]);
              rows.push({ saved });
            } else if (!sql.includes("capacity_quota_history")) {
              throw new Error("unexpected-statement");
            }
            return Object.assign(Promise.resolve(rows), {
              async *cursor(size: number) {
                if (!active) throw new Error("read-after-close");
                scans.push({ sql, params, size });
                order.push("cursor");
                yield [];
              },
            });
          },
        };
        return await run(tx);
      } finally {
        active = false;
        order.push("close");
      }
    },
  });
  return { db, order, writes, scans, portable };
}

test("the complete report uses one snapshot and a separate locked comparison", async () => {
  const { db, order, writes, scans } = fixture([current, current]);
  expect(await publishCalibration(db, cutoffMs)).toBe("published");
  expect(order).toEqual([
    READ,
    "snapshot",
    "cursor",
    "close",
    WRITE,
    "lock",
    "snapshot",
    "report",
    "close",
  ]);
  expect(scans).toHaveLength(1);
  const [scan] = scans;
  expect(scan?.size).toBe(4096);
  expect(scan?.params).toEqual([calibrationRange(cutoffMs).fromMs, cutoffMs, MAX_ROWS + 1]);
  expect(scan?.sql).toMatch(/order by observed_at_ms, received_at_ms nulls last, id/i);
  async function* empty() {
    yield [];
  }
  const report = await buildCalibrationReport(empty(), cutoffMs, {
    readProjection: async () => projection,
  });
  expect(writes).toEqual([{ token, checksum: projection.checksum, report }]);
});

test("a changed quota revision at commit refuses the computed result", async () => {
  const { db, writes, order } = fixture([current, { ...current, quota: 4 }]);
  expect(await publishCalibration(db, cutoffMs)).toBe("stale");
  expect(order.slice(-4)).toEqual([WRITE, "lock", "snapshot", "close"]);
  expect(writes).toEqual([]);
});

test("pending proof never opens the cursor and cannot replace the projection", async () => {
  const pending = { ...current, checksum: null };
  const { db, scans, writes } = fixture([pending, pending]);
  expect(await publishCalibration(db, cutoffMs)).toBe("unavailable");
  expect(await publishProjection(db, publication)).toBe("unavailable");
  expect(scans).toEqual([]);
  expect(writes).toEqual([]);
});

test("only the portable projection is stored, and a rejected database write cannot succeed", async () => {
  const first = { ...current, publication: null };
  const { db, writes, order, portable } = fixture([first, current]);
  expect(await publishProjection(db, publication)).toBe("published");
  expect(await publishProjection(db, publication)).toBe("unchanged");
  expect(writes).toEqual([publication]);
  expect(portable).toEqual([JSON.stringify({ version: 1, windows: [], marks: [] })]);
  expect(order).toEqual([
    WRITE,
    "lock",
    "snapshot",
    "projection",
    "close",
    WRITE,
    "lock",
    "snapshot",
    "close",
  ]);
  expect(await publishProjection(fixture([first], false).db, publication)).toBe("stale");
});

test("the private receipt covers the original bytes even after JSON storage reorders keys", async () => {
  const interval = { from: 15, to: 30, until: 30 };
  const body = {
    version: 1,
    windows: [{ provider: "openai", from: 15, to: 30, markable: [interval] }],
    marks: [],
  };
  const bytes = JSON.stringify(body);
  const checksum = Bun.SHA256.hash(bytes, "hex");
  const reordered = {
    checksum,
    marks: [],
    windows: [
      { markable: [{ until: 30, to: 30, from: 15 }], to: 30, provider: "openai", from: 15 },
    ],
    version: 1,
  };
  const { db, portable } = fixture([{ ...current, checksum, publication: null }]);
  expect(await publishProjection(db, { token, projection: reordered })).toBe("published");
  expect(portable).toEqual([bytes]);
});
