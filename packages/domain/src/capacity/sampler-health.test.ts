import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { recordTick, HEALTH_WINDOW_MS, MAX_TICKS } from "./sampler-health";

const NOW = Date.UTC(2026, 11, 20);
const INTERVAL = 60_000;
const accepted = { claude: "accepted", codex: "unchanged" } as const;

describe("sampler health", () => {
  test("keeps real attempts and orders both latest and success by insertion after clock rollback", () => {
    const db = new Database(":memory:");
    try {
      recordTick(db, NOW, accepted);
      const corrected = NOW - INTERVAL;
      recordTick(db, corrected, { claude: "stale", codex: "accepted" });
      expect(db.query("SELECT * FROM coverage ORDER BY provider").all()).toEqual([
        { provider: "claude", ticks: 2, last_tick: corrected, last_success: NOW, latest: "stale" },
        {
          provider: "codex",
          ticks: 2,
          last_tick: corrected,
          last_success: corrected,
          latest: "accepted",
        },
      ]);
    } finally {
      db.close();
    }
  });

  test("counts only recorded ticks, preserving last success across gaps and failures", () => {
    const db = new Database(":memory:");
    try {
      recordTick(db, NOW, accepted);
      recordTick(db, NOW + INTERVAL, { claude: "unchanged", codex: "timeout" });
      recordTick(db, NOW + 10 * INTERVAL, { claude: "stale", codex: "persistence-failed" });
      expect(db.query("SELECT * FROM coverage ORDER BY provider").all()).toEqual([
        {
          provider: "claude",
          ticks: 3,
          last_tick: NOW + 10 * INTERVAL,
          last_success: NOW + INTERVAL,
          latest: "stale",
        },
        {
          provider: "codex",
          ticks: 3,
          last_tick: NOW + 10 * INTERVAL,
          last_success: NOW,
          latest: "persistence-failed",
        },
      ]);
      expect(
        db.query("SELECT * FROM reasons WHERE provider = 'claude' ORDER BY reason").all()
      ).toEqual(
        ["accepted", "stale", "unchanged"].map((reason) => ({
          provider: "claude",
          reason,
          ticks: 1,
        }))
      );
    } finally {
      db.close();
    }
  });

  test("bounds age and volume and rejects unrecognized codes", () => {
    const db = new Database(":memory:");
    try {
      recordTick(db, NOW - HEALTH_WINDOW_MS, accepted);
      recordTick(db, NOW, { claude: "timeout", codex: "accepted" });
      expect(db.query("SELECT last_success FROM coverage WHERE provider = 'claude'").get()).toEqual(
        { last_success: null }
      );
      expect(() =>
        recordTick(db, NOW, { ...accepted, claude: "sensitive" as "accepted" })
      ).toThrow();
      expect(db.query("SELECT count(*) AS n FROM ticks").get()).toEqual({ n: 1 });
      db.run(
        "WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x < ?) INSERT INTO ticks SELECT ?+x, 'stale', 'accepted' FROM n",
        [MAX_TICKS, NOW]
      );
      recordTick(db, NOW + MAX_TICKS + 1, accepted);
      expect(db.query("SELECT count(*) AS n, min(at_ms) AS oldest FROM ticks").get()).toEqual({
        n: MAX_TICKS,
        oldest: NOW + 2,
      });
    } finally {
      db.close();
    }
  });
});
