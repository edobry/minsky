import { describe, expect, test } from "bun:test";
import { buildCalibrationReport } from "./calibration-job";
import {
  publishCalibration,
  publishProjection,
  type CalibrationBoundary,
  type CalibrationWrite,
  type CalibrationSnapshot,
  type PublishedCalibration,
} from "./calibration-publication";
import { CLAUDE_USAGE_SOURCE } from "./claude-source";
import { projectPromotions } from "./promotion-projection";
import { promotionChangeSchema } from "./promotions";

const cutoffMs = Date.UTC(2026, 11, 20);
const observedAt = cutoffMs - 500;
const token = { quotaRevision: 3, promotionRevision: 7, cutoffMs };
const accountRef = "11111111-1111-4111-8111-111111111111";
const binding = "0123456789abcdef";
const id = "private-campaign";
const plan = "private-plan";
const provider = "anthropic";
const sample = {
  provider,
  source: CLAUDE_USAGE_SOURCE,
  limitId: "claude",
  scope: "all",
  durationMinutes: 300,
  accountRef,
  sessionRef: null,
  share: null,
  epoch: null,
  observedAt,
  receivedAt: null,
  usedPercent: 12,
  resetAt: cutoffMs + 1000,
};
const rows = [[sample], [{ ...sample, observedAt: cutoffMs }]];
const change = promotionChangeSchema.parse({
  action: "record",
  record: {
    id,
    provider,
    plan,
    source: "operator-observed",
    observedAt,
    timezone: "America/New_York",
    start: { exact: observedAt, notBefore: null, notAfter: null },
    endsAt: cutoffMs,
    terms: {
      kind: "usage-boost",
      maxFactor: 2,
      provenFactor: null,
      pools: null,
      models: null,
      surfaces: null,
      peakExceptions: "unknown",
      meterBasis: "unknown",
    },
  },
});
const offer = { seq: 1, appliedAt: observedAt, change };
const withdrawal = {
  seq: 2,
  appliedAt: cutoffMs,
  change: promotionChangeSchema.parse({ action: "withdraw", id }),
};
const projection = projectPromotions({ events: new Map([[binding, [offer]]]), marks: [] });
const empty = projectPromotions({
  events: new Map([[binding, [offer, withdrawal]]]),
  marks: [],
});
const publication = { token, projection };

async function* batches(input = rows) {
  yield* input;
}

function ready(promotionRevision: number, evidence: typeof projection) {
  return { status: "ready" as const, promotionRevision, checksum: evidence.checksum };
}

class MemoryBoundary implements CalibrationBoundary {
  current = token;
  promotion: CalibrationSnapshot["promotion"] = ready(token.promotionRevision, projection);
  input = rows;
  publication: unknown = null;
  latest?: PublishedCalibration;
  writes = 0;
  fail = false;

  snapshotAggregate(): PublishedCalibration {
    if (!this.latest) throw new Error("expected a published aggregate");
    return structuredClone(this.latest);
  }

  async read<T>(consume: (view: CalibrationSnapshot) => Promise<T>) {
    return consume({
      current: this.current,
      promotion: this.promotion,
      publication: this.publication,
      batches: batches(this.input),
    });
  }

  async commit(decide: Parameters<CalibrationBoundary["commit"]>[0]) {
    const write: CalibrationWrite = decide({
      current: this.current,
      promotion: this.promotion,
      publication: this.publication,
      latest: this.latest,
    });
    if (this.fail) throw new Error("aborted");
    if (write.status === "published") {
      if ("publication" in write) this.publication = write.publication;
      else this.latest = write.aggregate;
      this.writes++;
    }
    return write.status;
  }
}

// Pause just before acquiring the write lock. Other writers can finish in any chosen order.
function pauseWriter(db: MemoryBoundary) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const boundary: CalibrationBoundary = {
    read: db.read.bind(db),
    async commit(decide) {
      entered.resolve();
      await release.promise;
      return db.commit(decide);
    },
  };
  return { boundary, entered: entered.promise, release: release.resolve };
}

describe("calibration publication", () => {
  test("a restarted publisher cannot bless old history during an interrupted edit", async () => {
    const db = new MemoryBoundary();
    await publishProjection(db, publication);
    await publishCalibration(db, cutoffMs);
    const prior = db.snapshotAggregate();
    const next = token.promotionRevision + 1;
    db.current = { ...token, promotionRevision: next };
    db.promotion = { status: "pending", promotionRevision: next };
    // Crash after reserving the revision but before committing the private withdrawal.
    const relabeled = { token: db.current, projection };
    expect(await publishProjection(db, relabeled)).toBe("unavailable");
    expect(await publishProjection(db, { token: db.current, projection: empty })).toBe(
      "unavailable"
    );
    expect(await publishCalibration(db, cutoffMs)).toBe("unavailable");
    expect(db.publication).toEqual(publication);
    expect(db.snapshotAggregate()).toEqual(prior);
    expect(db.writes).toBe(2);

    db.promotion = ready(next, empty);
    expect(await publishProjection(db, relabeled)).toBe("conflict");
    expect(await publishProjection(db, { token: db.current, projection: empty })).toBe("published");
    expect(await publishCalibration(db, cutoffMs)).toBe("published");
  });

  test("an unconfirmed revision blocks both a matching read and an in-flight report", async () => {
    const db = new MemoryBoundary();
    await publishProjection(db, publication);
    const writer = pauseWriter(db);
    const report = publishCalibration(writer.boundary, cutoffMs);
    await writer.entered;
    db.promotion = { status: "pending", promotionRevision: token.promotionRevision };
    writer.release();
    expect(await report).toBe("stale");
    expect(await publishCalibration(db, cutoffMs)).toBe("unavailable");
    expect(db.latest).toBeUndefined();
  });

  test("a receipt from another revision cannot authorize the same checksum", async () => {
    const db = new MemoryBoundary();
    db.promotion = ready(token.promotionRevision - 1, projection);
    expect(await publishProjection(db, publication)).toBe("unavailable");
    db.publication = publication;
    expect(await publishCalibration(db, cutoffMs)).toBe("unavailable");
    expect(db.writes).toBe(0);
  });

  for (const [name, evidence, isolated] of [
    ["active", projection, 1],
    ["withdrawn", empty, 0],
  ] as const) {
    test(`a verified ${name} offer reproduces the complete hourly aggregate`, async () => {
      const db = new MemoryBoundary();
      db.promotion = ready(token.promotionRevision, evidence);
      const expected = await buildCalibrationReport(batches(), cutoffMs, {
        readProjection: async () => evidence,
      });
      expect(expected.rows).toBe(2);
      expect(expected.promotional).toEqual({ status: "applied", isolated });
      expect(await publishProjection(db, { token, projection: evidence })).toBe("published");
      expect(await publishCalibration(db, cutoffMs)).toBe("published");
      expect(db.latest).toEqual({ token, checksum: evidence.checksum, report: expected });
      for (const secret of [accountRef, binding, id, plan]) {
        expect(JSON.stringify([db.publication, db.latest])).not.toContain(secret);
      }
    });
  }

  test("only a complete, consistent envelope can reach either write", async () => {
    const db = new MemoryBoundary();
    for (const bad of [
      undefined,
      null,
      {},
      { token },
      { ...publication, binding },
      { ...publication, token: { ...token, quotaRevision: -1 } },
      { ...publication, token: { ...token, promotionRevision: 0.1 } },
      { ...publication, token: { ...token, cutoffMs: Number.MAX_SAFE_INTEGER } },
      { token, projection: { ...projection, windows: [] } },
      { token, projection: { ...projection, checksum: empty.checksum } },
      { token, projection: { ...projection, accountRef } },
    ]) {
      db.publication = null;
      expect(await publishProjection(db, bad)).toBe("unavailable");
      db.publication = bad;
      expect(await publishCalibration(db, cutoffMs)).toBe("unavailable");
    }
    expect(db.writes).toBe(0);
  });

  test("a repeat is a no-op and a different checksum cannot reuse a revision", async () => {
    const db = new MemoryBoundary();
    expect(await publishProjection(db, publication)).toBe("published");
    expect(await publishProjection(db, structuredClone(publication))).toBe("unchanged");
    expect(await publishProjection(db, { token, projection: empty })).toBe("conflict");
    db.current = { ...token, quotaRevision: token.quotaRevision + 1 };
    expect(await publishProjection(db, { token: db.current, projection: empty })).toBe("conflict");
    expect(db.writes).toBe(1);
    expect(db.publication).toEqual(publication);
  });

  test("overlapping identical reports write once and contradictory results cannot replace them", async () => {
    const db = new MemoryBoundary();
    await publishProjection(db, publication);
    const first = pauseWriter(db);
    const pending = publishCalibration(first.boundary, cutoffMs);
    await first.entered;
    expect(await publishCalibration(db, cutoffMs)).toBe("published");
    const original = db.snapshotAggregate();
    first.release();
    expect(await pending).toBe("unchanged");
    // Simulate a broken adapter returning different rows without advancing the revision.
    db.input = [[sample]];
    expect(await publishCalibration(db, cutoffMs)).toBe("conflict");
    expect(db.writes).toBe(2);
    expect(db.latest).toEqual(original);
  });

  test("a missing prior publication cannot be re-created over a retained aggregate", async () => {
    const db = new MemoryBoundary();
    await publishProjection(db, publication);
    await publishCalibration(db, cutoffMs);
    db.publication = null;
    expect(await publishProjection(db, publication)).toBe("unavailable");
    expect(db.publication).toBeNull();
    expect(db.writes).toBe(2);
  });

  test("both writers reject an exclusion revision that contradicts a retained aggregate", async () => {
    const db = new MemoryBoundary();
    await publishProjection(db, publication);
    await publishCalibration(db, cutoffMs);
    const original = db.snapshotAggregate();
    db.current = { ...token, quotaRevision: token.quotaRevision + 1 };
    const contradictory = { token: db.current, projection: empty };
    db.publication = contradictory;
    expect(await publishProjection(db, contradictory)).toBe("conflict");
    expect(await publishCalibration(db, cutoffMs)).toBe("conflict");
    expect(db.latest).toEqual(original);
    expect(db.writes).toBe(2);
  });

  test("a malformed prior aggregate token blocks both writes", async () => {
    const db = new MemoryBoundary();
    await publishProjection(db, publication);
    await publishCalibration(db, cutoffMs);
    if (!db.latest) throw new Error("expected a published aggregate");
    db.latest = { ...db.latest, token: { ...token, promotionRevision: -1 } };
    expect(await publishProjection(db, publication)).toBe("unavailable");
    expect(await publishCalibration(db, cutoffMs)).toBe("unavailable");
    expect(db.writes).toBe(2);
  });

  test("an equal-time import invalidates the read and the in-flight result", async () => {
    const db = new MemoryBoundary();
    const slow = pauseWriter(db);
    await publishProjection(db, publication);
    const old = publishCalibration(slow.boundary, cutoffMs);
    await slow.entered;
    db.input = [...rows, [{ ...sample, durationMinutes: 60 }]];
    db.current = { ...token, quotaRevision: token.quotaRevision + 1 };
    expect(await publishCalibration(db, cutoffMs)).toBe("unavailable");
    expect(await publishProjection(db, publication)).toBe("stale");
    expect(await publishProjection(db, { token: db.current, projection })).toBe("published");
    expect(await publishCalibration(db, cutoffMs)).toBe("published");
    slow.release();
    expect(await old).toBe("stale");
    expect(db.latest?.report.rows).toBe(3);
    expect(db.latest?.token).toEqual(db.current);
  });

  test("a withdrawal fences both an older producer and an overlapping report", async () => {
    const db = new MemoryBoundary();
    await publishProjection(db, publication);
    const producer = pauseWriter(db);
    const writer = pauseWriter(db);
    const pending = publishProjection(producer.boundary, publication);
    const old = publishCalibration(writer.boundary, cutoffMs);
    await Promise.all([producer.entered, writer.entered]);
    db.current = { ...token, promotionRevision: token.promotionRevision + 1 };
    db.promotion = ready(db.current.promotionRevision, empty);
    const corrected = { token: db.current, projection: empty };
    expect(await publishProjection(db, corrected)).toBe("published");
    expect(await publishCalibration(db, cutoffMs)).toBe("published");
    producer.release();
    writer.release();
    expect(await pending).toBe("stale");
    expect(await old).toBe("stale");
    expect(db.publication).toEqual(corrected);
    expect(db.latest?.report.promotional).toEqual({ status: "applied", isolated: 0 });
  });

  test("a previous cutoff cannot cover another hour, even with identical revisions", async () => {
    const db = new MemoryBoundary();
    await publishProjection(db, publication);
    const next = cutoffMs + 3_600_000;
    expect(await publishCalibration(db, next)).toBe("unavailable");
    db.current = { ...token, cutoffMs: next };
    expect(await publishCalibration(db, next)).toBe("unavailable");
    expect(await publishProjection(db, publication)).toBe("stale");
    expect(await publishProjection(db, { token: db.current, projection })).toBe("published");
    expect(await publishCalibration(db, next)).toBe("published");
    expect(db.latest?.report.cutoffMs).toBe(next);
  });

  test("a failed transaction leaves the previous evidence and aggregate intact", async () => {
    const db = new MemoryBoundary();
    await publishProjection(db, publication);
    await publishCalibration(db, cutoffMs);
    const before = db.snapshotAggregate();
    db.current = { ...token, promotionRevision: token.promotionRevision + 1 };
    db.promotion = ready(db.current.promotionRevision, empty);
    db.fail = true;
    const replacement = { token: db.current, projection: empty };
    await expect(publishProjection(db, replacement)).rejects.toThrow("aborted");
    expect(db.publication).toEqual(publication);
    expect(await publishCalibration(db, cutoffMs)).toBe("unavailable");
    expect(db.latest).toEqual(before);
  });

  test("publishProjection detaches caller input before waiting for commit", async () => {
    const db = new MemoryBoundary();
    const writer = pauseWriter(db);
    const draft = structuredClone(publication);
    const pending = publishProjection(writer.boundary, draft);
    await writer.entered;
    draft.token.quotaRevision += 1;
    Object.assign(draft.projection, { checksum: empty.checksum, windows: [] });
    writer.release();
    expect(await pending).toBe("published");
    expect(db.publication).toEqual(publication);
    expect(db.writes).toBe(1);
  });

  test("an aborted report commit keeps the prior aggregate and current evidence intact", async () => {
    const db = new MemoryBoundary();
    expect(await publishProjection(db, publication)).toBe("published");
    expect(await publishCalibration(db, cutoffMs)).toBe("published");
    const before = db.snapshotAggregate();
    expect(before).toBeDefined();
    db.current = { ...token, promotionRevision: token.promotionRevision + 1 };
    db.promotion = ready(db.current.promotionRevision, empty);
    const replacement = { token: db.current, projection: empty };
    expect(await publishProjection(db, replacement)).toBe("published");
    db.fail = true;
    await expect(publishCalibration(db, cutoffMs)).rejects.toThrow("aborted");
    expect(db.latest).toEqual(before);
    expect(db.publication).toEqual(replacement);
    expect(db.writes).toBe(3);
  });
});
