import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { buildCalibrationReport } from "./calibration-job";
import { CLAUDE_USAGE_SOURCE } from "./claude-source";
import { projectPromotions, projectedIsolator } from "./promotion-projection";
import {
  foldPromotions,
  promotionalIsolator,
  promotionChangeSchema,
  type PromotionEvent,
  type ObservationKey,
} from "./promotions";

const A = "0123456789abcdef";
const B = "fedcba9876543210";
const ID = "private-campaign";
const START = Date.UTC(2026, 11, 21);
const END = START + 20_000;
const ENTERED = START + 1_000;
const CHANGE = ENTERED + 5_000;
const DURING = ENTERED + 1;
const provider = "anthropic";
const row = (observedAt: number) => ({
  provider,
  limitId: "claude",
  scope: "all",
  durationMinutes: 300,
  observedAt,
});
const mark = (binding: string, observedAt: number) => ({
  binding,
  recordId: ID,
  ...row(observedAt),
});
const event = (seq: number, appliedAt: number, change: unknown): PromotionEvent => ({
  seq,
  appliedAt,
  change: promotionChangeSchema.parse(change),
});
const boost = (start = START, endsAt = END) => ({
  action: "record",
  record: {
    id: ID,
    provider,
    plan: "private-plan",
    source: "operator-observed",
    observedAt: START,
    timezone: "America/New_York",
    start: { exact: start, notBefore: null, notAfter: null },
    endsAt,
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
const first = event(1, ENTERED, boost());
const withdrawn = event(2, CHANGE, { action: "withdraw", id: ID });
const history = {
  events: new Map([
    [A, [first]],
    [B, [first, withdrawn]],
  ]),
  marks: [mark(A, DURING), mark(B, DURING + 1)],
};
const roundTrip = (x: unknown): unknown => JSON.parse(JSON.stringify(x));

describe("promotion projection", () => {
  test("a withdrawn record cannot borrow another account's identically named window", () => {
    const local = promotionalIsolator(
      new Map([...history.events].map(([binding, events]) => [binding, foldPromotions(events)])),
      history.marks
    );
    const transported = projectedIsolator(roundTrip(projectPromotions(history)));
    const cases: [ObservationKey, boolean][] = [
      [row(START - 1), false],
      [row(START), true],
      [row(ENTERED), false],
      [row(DURING), true],
      [row(DURING + 1), false],
      [{ ...row(DURING), durationMinutes: 60 }, false],
      [{ ...row(DURING), scope: "model:opus" }, false],
      [{ ...row(DURING + 1), receivedAt: null }, true],
      [{ ...row(START), provider: "openai" }, false],
      [{ ...row(END - 1), receivedAt: null }, true],
      [{ ...row(END), receivedAt: null }, false],
    ];
    for (const [observation, expected] of cases) {
      expect(local(observation)).toBe(expected);
      expect(transported(observation)).toBe(expected);
    }
  });

  const reading = (observedAt: number, receivedAt: number | null = observedAt) => ({
    ...row(observedAt),
    source: CLAUDE_USAGE_SOURCE,
    accountRef: "11111111-1111-4111-8111-111111111111",
    receivedAt,
    sessionRef: null,
    share: null,
    epoch: null,
    usedPercent: 12,
    resetAt: END + 1000,
  });

  test("a reading published as the quota cursor opens is never used without its committed mark", async () => {
    let latest = projectPromotions({ events: history.events, marks: [] });
    const original = latest;
    async function* batches() {
      // The sampler commits the mark first. Only then is its quota row visible.
      latest = projectPromotions(history);
      yield [reading(DURING)];
      yield [reading(END)];
    }
    const report = await buildCalibrationReport(batches(), END, {
      readProjection: async () => latest,
    });
    expect(projectedIsolator(original)(row(DURING))).toBe(false);
    expect(report.rows).toBe(2);
    expect(report.promotional).toEqual({ status: "applied", isolated: 1 });
  });

  test("a correction before the cursor finishes is included without re-reading quota rows", async () => {
    let latest = projectPromotions(history);
    let reads = 0;
    async function* batches() {
      yield [reading(DURING)];
      latest = projectPromotions({
        events: new Map([[A, [first, withdrawn]]]),
        marks: [mark(A, DURING)],
      });
    }
    const report = await buildCalibrationReport(batches(), END, {
      readProjection: async () => {
        reads++;
        return latest;
      },
    });
    expect(reads).toBe(1);
    expect(report.promotional).toEqual({ status: "applied", isolated: 0 });
  });

  test("transported evidence produces the same quota and burst report over multiple batches", async () => {
    const local = promotionalIsolator(
      new Map([...history.events].map(([binding, events]) => [binding, foldPromotions(events)])),
      history.marks
    );
    async function* batches() {
      yield [reading(START), reading(DURING)];
      yield [reading(DURING + 1), reading(CHANGE, null), reading(END)];
    }
    const original = await buildCalibrationReport(batches(), END, { isolate: local });
    const report = await buildCalibrationReport(batches(), END, {
      readProjection: async () => roundTrip(projectPromotions(history)),
    });
    expect(report).toEqual(original);
    expect(report).toMatchObject({ rows: 5, promotional: { status: "applied", isolated: 3 } });
  });

  test("a correction clips older marks but keeps receipt boundaries and historical exclusions", () => {
    const narrowed = event(2, CHANGE, boost(DURING + 1, END));
    const isolate = projectedIsolator(
      roundTrip(
        projectPromotions({
          events: new Map([[A, [first, narrowed]]]),
          marks: [mark(A, DURING)],
        })
      )
    );
    expect(isolate(row(DURING))).toBe(false);
    expect(isolate({ ...row(DURING + 1), receivedAt: CHANGE - 1 })).toBe(false);
    expect(isolate({ ...row(DURING + 1), receivedAt: CHANGE })).toBe(true);
    expect(isolate(row(CHANGE))).toBe(false);
  });

  test("a late backdated record excludes its whole expired window even alongside a live one", () => {
    const late = event(1, END + 1, boost());
    const isolate = projectedIsolator(
      roundTrip(
        projectPromotions({
          events: new Map([
            [A, [first]],
            [B, [late]],
          ]),
          marks: [],
        })
      )
    );
    expect(isolate(row(DURING))).toBe(true);
    expect(isolate(row(END))).toBe(false);
  });

  test("only effective intervals and unique observation identities cross the boundary", () => {
    const confirmation = event(2, CHANGE, {
      action: "confirm",
      id: ID,
      confirmedAt: CHANGE,
      availability: "shown",
    });
    const wire = projectPromotions({
      events: new Map([
        [A, [first, confirmation]],
        [B, [first]],
      ]),
      marks: [mark(A, DURING), mark(B, DURING)],
    });
    expect(roundTrip(wire)).toEqual({
      version: 1,
      checksum: expect.stringMatching(/^[0-9a-f]{64}$/),
      windows: [
        {
          provider,
          from: START,
          to: END,
          markable: [{ from: ENTERED, to: END, until: Number.MAX_SAFE_INTEGER }],
        },
      ],
      marks: [row(DURING)],
    });
    for (const secret of [
      A,
      B,
      ID,
      "private-plan",
      "America/New_York",
      "shown",
      "operator-observed",
    ]) {
      expect(JSON.stringify(wire)).not.toContain(secret);
    }
    expect(wire).toEqual(projectPromotions(history));
  });

  test("the same evidence survives reordered object keys and reversed account order", () => {
    const second = event(1, CHANGE, boost(CHANGE, END));
    const events = new Map([
      [A, [first]],
      [B, [second]],
    ]);
    const marks = [mark(A, DURING), mark(B, CHANGE + 1)];
    const wire = projectPromotions({ events, marks });
    expect(
      projectPromotions({
        events: new Map([...events].reverse()),
        marks: [...marks].reverse(),
      })
    ).toEqual(wire);
    const reordered = {
      checksum: wire.checksum,
      marks: wire.marks.map(({ observedAt, scope, ...key }) => ({ observedAt, scope, ...key })),
      version: wire.version,
      windows: wire.windows.map(({ markable, ...window }) => ({
        markable: markable.map(({ from, to, until }) => ({ until, to, from })),
        ...window,
      })),
    };
    const isolate = projectedIsolator(roundTrip(reordered));
    expect(isolate(row(DURING))).toBe(true);
    expect(isolate(row(CHANGE))).toBe(false);
    expect(isolate(row(CHANGE + 1))).toBe(true);
  });

  test("a withdrawal and restore preserve the gap and the previous receipt cutoff", () => {
    const restored = event(3, CHANGE + 2, boost());
    const wire = projectPromotions({
      events: new Map([[A, [first, withdrawn, restored]]]),
      marks: [],
    });
    const isolate = projectedIsolator(roundTrip(wire));
    expect(isolate(row(DURING))).toBe(false);
    expect(isolate({ ...row(DURING), receivedAt: CHANGE })).toBe(true);
    expect(isolate(row(CHANGE + 1))).toBe(true);
    expect(isolate(row(CHANGE + 2))).toBe(false);
  });

  test("an explicit empty projection survives transport, absence and damage do not", () => {
    const empty = projectPromotions({ events: new Map(), marks: [] });
    expect(projectedIsolator(roundTrip(empty))(row(START))).toBe(false);
    const wire = projectPromotions(history);
    for (const bad of [
      undefined,
      null,
      {},
      { ...wire, version: 2 },
      { ...wire, windows: [] },
      { ...wire, marks: [] },
      { ...wire, checksum: empty.checksum },
      { ...wire, extra: A },
      { ...wire, marks: [mark(A, DURING)] },
    ]) {
      expect(() => projectedIsolator(bad)).toThrow();
    }
  });

  test("even an intact checksum cannot admit a malformed interval or a private identifier", () => {
    const { version, windows, marks } = projectPromotions(history);
    const [w] = windows;
    for (const fields of [
      { windows: [{ ...w, from: END }], marks },
      { windows: [{ ...w, markable: [{ from: START, to: END, until: CHANGE }] }], marks },
      {
        windows: [
          { ...w, markable: [{ from: START, to: END, until: Number.MAX_SAFE_INTEGER - 1 }] },
        ],
        marks,
      },
      { windows, marks: [{ ...row(DURING), scope: A }] },
      { windows, marks: [{ ...row(DURING), limitId: ID }] },
      { windows, marks: [row(END)] },
      { windows, marks: [{ ...row(DURING), durationMinutes: 0 }] },
    ]) {
      const body = { version, ...fields };
      const checksum = createHash("sha256").update(JSON.stringify(body)).digest("hex");
      expect(() => projectedIsolator({ ...body, checksum })).toThrow();
    }
  });

  test("invalid private events or orphaned marks cannot turn into a clean projection", () => {
    if (first.change.action !== "record") throw new Error("expected a recorded offer");
    const malformed: PromotionEvent = {
      ...first,
      change: {
        action: "record",
        record: { ...first.change.record, endsAt: START - 1 },
      },
    };
    for (const corrupt of [
      { events: new Map([[A, [malformed]]]), marks: [] },
      { events: new Map([["invalid", [first]]]), marks: [] },
      { events: new Map([[A, [{ ...first, appliedAt: Number.MAX_SAFE_INTEGER }]]]), marks: [] },
      { events: new Map([[A, [withdrawn]]]), marks: [] },
      { events: new Map([[A, [{ ...withdrawn, seq: 1 }]]]), marks: [] },
      { events: new Map([[A, [first, { ...withdrawn, seq: 3 }]]]), marks: [] },
      { events: new Map([[A, [first]]]), marks: [mark(B, DURING)] },
      { events: history.events, marks: [{ ...mark(A, DURING), provider: "openai" }] },
      { events: history.events, marks: [{ ...mark(B, DURING), limitId: A }] },
    ])
      expect(() => projectPromotions(corrupt)).toThrow();
  });
});
