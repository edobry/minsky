/* eslint-disable custom/no-real-fs-in-tests -- the subject is cross-handle and cross-process write
   serialization on the real private SQLite ledger file; an in-memory double could not show an
   interleaving anomaly or a lost confirmation. Every test uses its own mkdtemp directory. */
/**
 * Capacity reset-ledger integration (mt#5579): real SQLite, several handles on one state
 * directory, overlapping assessments at the provider boundary. Synthetic readings and offers
 * only; nothing here touches user state.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CapacitySnapshot } from "@minsky/domain/capacity/collector";
import {
  assessProviderCapacity,
  type ProviderAssessment,
} from "@minsky/domain/capacity/provider-assessment";
import { createFileResetLedger, type ResetLedger } from "@minsky/domain/capacity/reset-ledger";
import { answerOf } from "@minsky/domain/capacity/snapshot-cache";

const WEEK = 10_080;
const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const REF = "an-fedcba9876543210fedcba9876543210";
const binding = createHash("sha256")
  .update(`reset-binding:anthropic:${REF}`)
  .digest("hex")
  .slice(0, 16);

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

// ── Ledger handles ───────────────────────────────────────────────────────────

const LEDGER_BINDING = "0123456789abcdef";
const LEDGER_NOW = 1_800_000_000_000;
const ledgerOffer = (id: string, confirmedAt = LEDGER_NOW) => ({
  id,
  expiresAt: confirmedAt + 3_600_000,
  confirmedAt,
});

describe("file reset ledger commit", () => {
  test("decides on state read under the write lock and returns what it retained", async () => {
    const dir = tempDir("reset-ledger-");
    const first = createFileResetLedger(dir);
    const second = createFileResetLedger(dir);
    await first.commit(LEDGER_BINDING, LEDGER_NOW, () => ({
      value: null,
      spend: [ledgerOffer("a")],
    }));
    const seen = await second.commit(LEDGER_BINDING, LEDGER_NOW, (retained) => ({
      value: retained.map((s) => s.id),
      spend: [ledgerOffer("b")],
    }));
    expect(seen).toEqual(["a"]);
    await expect(
      second.commit(LEDGER_BINDING, LEDGER_NOW, () => ({
        value: 1,
        spend: [{ ...ledgerOffer("a"), confirmedAt: LEDGER_NOW + 3 }],
      }))
    ).rejects.toThrow();
    expect((await first.read(LEDGER_BINDING)).map((s) => s.id).sort()).toEqual(["a", "b"]);
  });
});

describe("file reset ledger across handles and processes", () => {
  test("a stale replay on another handle after a conflicting write is rejected and rolls the batch back", async () => {
    const dir = tempDir("reset-ledger-");
    const first = createFileResetLedger(dir);
    const second = createFileResetLedger(dir);
    expect(await second.read(LEDGER_BINDING)).toEqual([]); // stale reader sees an empty ledger
    await first.record(LEDGER_BINDING, [ledgerOffer("a")], LEDGER_NOW);
    await expect(
      second.record(
        LEDGER_BINDING,
        [ledgerOffer("n"), { ...ledgerOffer("a"), confirmedAt: LEDGER_NOW + 7 }],
        LEDGER_NOW
      )
    ).rejects.toThrow(/conflict/);
    expect(await first.read(LEDGER_BINDING)).toEqual([ledgerOffer("a")]); // "n" rolled back
  });

  test("overlapping writers in separate processes never drop each other's confirmations", async () => {
    const dir = tempDir("reset-ledger-");
    const module = join(import.meta.dir, "../../packages/domain/src/capacity/reset-ledger.ts");
    const writers = Array.from({ length: 8 }, (_, i) =>
      Bun.spawn(
        [
          Bun.argv[0] as string,
          "-e",
          `import { createFileResetLedger } from ${JSON.stringify(module)};
           await createFileResetLedger(${JSON.stringify(dir)}).record(${JSON.stringify(LEDGER_BINDING)},
             [{ id: "o${i}", expiresAt: 1800003600000, confirmedAt: 1800000000000 + ${i} }], 1800000000000);`,
        ],
        { stdout: "pipe", stderr: "pipe" }
      )
    );
    const codes = await Promise.all(writers.map((w) => w.exited));
    expect(codes).toEqual(writers.map(() => 0));
    const ids = (await createFileResetLedger(dir).read(LEDGER_BINDING)).map((s) => s.id).sort();
    expect(ids).toEqual(Array.from({ length: 8 }, (_, i) => `o${i}`));
  });
});

// ── Overlapping assessments ──────────────────────────────────────────────────

const row = (scope: string, usedPercent: number, share: number | null) => ({
  provider: "anthropic" as const,
  accountRef: REF,
  limitId: "claude",
  scope,
  durationMinutes: WEEK,
  source: "claude-usage",
  usedPercent,
  observedAt: NOW,
  resetAt: NOW + 48 * HOUR,
  receivedAt: NOW,
  share,
  epoch: 0,
});
const readings = [row("all", 68.7, null), row("model:fable", 92, 0.5)];
const snapshot = (): CapacitySnapshot => ({
  kind: "collected",
  provider: "anthropic",
  accountRef: REF,
  readings,
  accountState: { latestAnswer: answerOf(readings), boundaries: {} },
});

const A = { id: "a", expiresAt: NOW + 5 * HOUR };
const B = { id: "b", expiresAt: NOW + 6 * HOUR };
const evidence = (over: Record<string, unknown> = {}) => ({
  recordedAt: NOW - HOUR,
  scope: "model:fable",
  weeklyResetAt: NOW + 48 * HOUR,
  scopedResetAt: NOW + 48 * HOUR,
  accountBinding: binding,
  usedPercentAtRecording: { shared: 68.7, scoped: 92 },
  offers: [A, B],
  terms: { restores: "scoped-to-zero", refund: "scoped-share" },
  ...over,
});
const confirm = (offerId: string, confirmedAt = NOW - 60_000) => ({
  confirmedUsed: [{ offerId, confirmedAt }],
});

/** Both calls complete collection before either is allowed to continue to the ledger. */
function overlapped() {
  const dir = tempDir("reset-race-");
  let arrived = 0;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const collect = async (): Promise<CapacitySnapshot> => {
    arrived += 1;
    if (arrived === 2) release();
    await gate;
    return snapshot();
  };
  // Every read is also stale-by-construction: it completes before any write lands.
  const stale = (ledger: ResetLedger): ResetLedger => ({
    ...ledger,
    read: async (b) => {
      const rows = await ledger.read(b);
      await gate;
      return rows;
    },
  });
  const call = (resetEvidence: unknown) =>
    assessProviderCapacity(
      {
        provider: "anthropic",
        model: "fable",
        resetEvidence,
        resetDemand: { scopedPoints: 2, sharedPoints: 1 },
      },
      {
        caller: { kind: "local", env: {} },
        claudeVersion: async () => "2.1.353",
        collect,
        now: () => NOW,
        resetLedger: stale(createFileResetLedger(dir)),
      }
    );
  return { dir, call, ledger: () => createFileResetLedger(dir) };
}

type Assessment = Extract<ProviderAssessment, { kind: "assessment" }>;
const resetsOf = (r: ProviderAssessment) => {
  expect(r.kind).toBe("assessment");
  const resets = (r as Assessment).resets;
  if (resets === undefined) throw new Error("expected resets");
  return resets;
};

describe("overlapping reset assessments", () => {
  test("different offers from one two-offer import are each consistent with the final ledger", async () => {
    const h = overlapped();
    const [x, y] = (await Promise.all([
      h.call(evidence(confirm("a"))),
      h.call(evidence(confirm("b"))),
    ])) as [ProviderAssessment, ProviderAssessment];
    const rx = resetsOf(x);
    const ry = resetsOf(y);
    // Some serial order exists: one saw its own spend only, the later saw both.
    expect([rx.unusedCount, ry.unusedCount].sort()).toEqual([0, 1]);
    const [first, second] = rx.unusedCount === 1 ? [rx, ry] : [ry, rx];
    expect(first.newlySpent).toHaveLength(1);
    expect(first.offers.map((o) => o.id)).not.toContain(first.newlySpent[0]?.id);
    // The later call sees the earlier one's spend, so it cannot offer or project it.
    expect(second.offers).toEqual([]);
    expect(second.status).toBe("known-zero");
    expect(first.status).toBe("available");
    const retained = (await h.ledger().read(binding)).map((s) => s.id).sort();
    expect(retained).toEqual(["a", "b"]);
    // The remaining offer reported by the first is spent by the time the ledger settles.
    expect(retained).toContain(first.offers[0]?.id);
  });

  test("the same offer confirmed twice is acknowledged once and counted once", async () => {
    const h = overlapped();
    const results = await Promise.all([
      h.call(evidence(confirm("a"))),
      h.call(evidence(confirm("a"))),
    ]);
    const [rx, ry] = results.map(resetsOf);
    expect([rx?.newlySpent.length, ry?.newlySpent.length].sort()).toEqual([0, 1]);
    expect(rx?.unusedCount).toBe(1);
    expect(ry?.unusedCount).toBe(1);
    expect(await h.ledger().read(binding)).toHaveLength(1);
  });

  test("the same id with a different expiry is withheld, never retained twice", async () => {
    const h = overlapped();
    const other = { ...A, expiresAt: A.expiresAt + HOUR };
    const results = await Promise.all([
      h.call(evidence(confirm("a"))),
      h.call(evidence({ offers: [other, B], ...confirm("a") })),
    ]);
    const statuses = results.map((r) => resetsOf(r).status).sort();
    expect(statuses).toContain("unusable");
    const retained = await h.ledger().read(binding);
    expect(retained).toHaveLength(1);
    expect(retained[0]?.id).toBe("a");
  });

  test("the same id with a different confirmation instant is not trusted", async () => {
    const h = overlapped();
    const results = await Promise.all([
      h.call(evidence(confirm("a", NOW - 60_000))),
      h.call(evidence(confirm("a", NOW - 30_000))),
    ]);
    const issues = results.flatMap((r) => resetsOf(r).issues);
    expect(issues).toContain("invalid-confirmation");
    expect(await h.ledger().read(binding)).toHaveLength(1);
  });

  test("an import missing the other call's offer cannot revive or hide it", async () => {
    const h = overlapped();
    const results = await Promise.all([
      h.call(evidence(confirm("a"))),
      h.call(evidence({ offers: [B], ...confirm("b") })),
    ]);
    // Its own spend of b, and a's spend by the other call, are both settled in its own answer.
    expect(resetsOf(results[1] as ProviderAssessment).offers).toEqual([]);
    // The other call lists b only if it was serialized before b's spend, never after.
    const first = resetsOf(results[0] as ProviderAssessment);
    expect(first.offers.map((o) => o.id)).not.toContain("a");
    expect((await h.ledger().read(binding)).map((s) => s.id).sort()).toEqual(["a", "b"]);
  });

  test("a call spending an offer that a concurrent write already exhausted sees none left", async () => {
    const h = overlapped();
    const results = await Promise.all([
      h.call(evidence({ offers: [A], ...confirm("a") })),
      h.call(evidence({ offers: [A] })),
    ]);
    const counts = results.map((r) => resetsOf(r).unusedCount);
    // The read-only caller either preceded the write (1) or followed it (0); never a spent offer
    // alongside a retained tombstone for it.
    const retained = await h.ledger().read(binding);
    expect(retained.map((s) => s.id)).toEqual(["a"]);
    const readOnly = resetsOf(results[1] as ProviderAssessment);
    if (counts[1] === 1) expect(readOnly.offers.map((o) => o.id)).toEqual(["a"]);
    else expect(readOnly.offers).toEqual([]);
    expect(resetsOf(results[0] as ProviderAssessment).unusedCount).toBe(0);
  });
});
