import { describe, test, expect } from "bun:test";
import { assessResetCycle } from "./reset-cycle";
import { parseResetJournal, projectResetOutlook, supervisorOutlook } from "./reset-journal";

const NOW = Date.parse("2026-12-26T01:00:00Z");
const MIN = 60_000;
const END = NOW + 100 * MIN;
const KEY = "a".repeat(64);
const POST = "52";
const DUE = NOW + 10 * MIN;
const PENDING = { status: "pending" as const, reason: "Pending." };

const liveOffer = {
  id: POST,
  sourceUrl: `https://x.com/thsottiaux/status/${POST}`,
  announcedAt: NOW - MIN,
  deadline: DUE,
  checkedAt: NOW,
  verifiedUntil: NOW + MIN,
  status: "scheduled",
  forecast: null,
} as const;

function example(
  includeShort = false,
  passiveAt = NOW,
  offer: NonNullable<Parameters<typeof supervisorOutlook>[4]> = liveOffer
) {
  const row = {
    planType: "promax",
    observedAt: NOW,
    receivedAt: NOW,
    limitId: "codex",
    scope: "none",
    durationMinutes: 10080,
    usedPercent: 22,
    resetAt: END,
  };
  const short = { ...row, durationMinutes: 300, usedPercent: 30, resetAt: NOW + 25 * MIN };
  const limits = includeShort ? [row, short] : [row];
  const state = assessResetCycle(
    {
      now: NOW,
      binding: KEY,
      prior: null,
      offer,
      host: null,
      rows: [],
      policy: { approved: true, enabled: true, until: DUE },
      work: null,
      meter: {
        direct: limits,
        passive: limits.map((r) => ({ ...r, observedAt: passiveAt })),
        matched: true,
        plan: "promax",
        localPlan: "promax",
        availableResetCredits: 0,
      },
      applied: null,
    },
    () => PENDING
  );
  return { row, state, short };
}

describe("private pace journal", () => {
  test("private advice needs the same complete limits even after a live account read", () => {
    const { row, short, state } = example(true);
    const journal = parseResetJournal({
      ...state,
      decision: {
        ...state.decision,
        outlook: { ...state.decision.outlook, recommended: "elevated", usablePoints: 1 },
      },
    });
    const live = [row, short];
    const next = NOW + 100;
    const observed = { observedAt: next, receivedAt: next };
    const newer = live.map((r) => ({ ...r, ...observed }));
    const project = (history: typeof live | null) =>
      supervisorOutlook(journal, KEY, live, next, liveOffer, history, "promax");
    expect(project(newer)?.recommended).toBe("elevated");
    for (const history of [
      null,
      [],
      [row],
      [row, short, { ...short, ...observed, usedPercent: 100 }],
      [row, short, { ...row, ...observed }, { ...short, ...observed, usedPercent: 31 }],
      [row, short, { ...short, observedAt: NOW - 1, receivedAt: NOW - 1, usedPercent: 100 }],
      [row, { ...short, receivedAt: next + 1 }],
      [row, short, { ...short, durationMinutes: 120 }],
    ])
      expect(project(history)).toBeUndefined();
    expect(supervisorOutlook(state, KEY, live, next, liveOffer, null, "promax")).toEqual(
      state.decision.outlook
    );
    expect(supervisorOutlook(journal, KEY, live, next, null, newer, "promax")).toBeUndefined();
  });

  test("the command rejects a prior plan even if every limit matches", () => {
    const { row, state } = example();
    const journal = parseResetJournal({
      ...state,
      decision: {
        ...state.decision,
        outlook: {
          ...state.decision.outlook,
          recommended: "elevated",
          applied: "reduced",
          usablePoints: 1,
        },
      },
    });
    const changed = { ...row, planType: "plus" };
    expect(
      supervisorOutlook(journal, KEY, [row], NOW, liveOffer, [row], "promax")?.recommended
    ).toBe("elevated");
    expect(supervisorOutlook(journal, KEY, [row], NOW, liveOffer, [row], "plus")).toBeUndefined();
    expect(supervisorOutlook(journal, KEY, [row], NOW, liveOffer, [row], null)).toBeUndefined();
    expect(
      supervisorOutlook(journal, KEY, [row], NOW, liveOffer, [changed], "promax")
    ).toBeUndefined();
    expect(
      supervisorOutlook(journal, KEY, [row], NOW, liveOffer, [{ ...row, planType: null }], "promax")
    ).toBeUndefined();
    const reduced = parseResetJournal({
      ...state,
      decision: { ...state.decision, outlook: { ...state.decision.outlook, applied: "reduced" } },
    });
    expect(supervisorOutlook(reduced, KEY, [row], NOW, liveOffer, null, "plus")).toBeUndefined();
  });

  test("an edited or cancelled announcement invalidates advice with or without a receipt", () => {
    const { row, state } = example();
    const journal = parseResetJournal({
      ...state,
      decision: {
        ...state.decision,
        outlook: { ...state.decision.outlook, recommended: "reduced", applied: "reduced" },
      },
    });
    const read = (offer: Parameters<typeof supervisorOutlook>[4]) =>
      supervisorOutlook(journal, KEY, [row], NOW, offer, null, "promax");
    expect(read(liveOffer)).toMatchObject({ recommended: "reduced", applied: "reduced" });
    for (const changed of [
      null,
      { ...liveOffer, id: "54" },
      { ...liveOffer, announcedAt: NOW - 1 },
      { ...liveOffer, deadline: DUE + 1 },
      { ...liveOffer, status: "cancelled" as const },
      { ...liveOffer, status: "confirmed" as const },
      { ...liveOffer, sourceUrl: "https://x.com/thsottiaux/status/54" },
    ]) {
      // Clearing only the receipt would still advise slowing down against the superseded deadline.
      expect(read(changed)).toBeUndefined();
      expect(supervisorOutlook(state, KEY, [row], NOW, changed, null, "promax")).toBeUndefined();
      expect(projectResetOutlook(journal, KEY, [row], NOW, changed)).toBeUndefined();
      expect(projectResetOutlook(state, KEY, [row], NOW, changed)).toBeUndefined();
    }
    const terminal = parseResetJournal({
      ...state,
      decision: {
        ...state.decision,
        stage: "ended",
        end: { id: POST, by: NOW },
        outlook: {
          ...state.decision.outlook,
          status: "confirmed",
          confirmation: "observed",
          applied: null,
        },
      },
    });
    expect(supervisorOutlook(terminal, KEY, [row], NOW, null, null, "promax")).toMatchObject({
      status: "confirmed",
      confirmation: "observed",
      applied: null,
    });
  });

  test("the public confirmation cannot inherit the reason for a pending schedule or vice versa", () => {
    const pending = { ...liveOffer, status: "uncertain", verifiedUntil: null } as const;
    const reported = { ...pending, status: "confirmed" } as const;
    const unverified = { ...liveOffer, verifiedUntil: null };
    for (const [then, now] of [
      [pending, reported],
      [reported, pending],
      [unverified, reported],
      [reported, unverified],
      [unverified, liveOffer],
    ] as const) {
      const { row, state } = example(false, NOW, then);
      const journal = parseResetJournal(structuredClone(state));
      const read = (source: typeof then | typeof now) =>
        supervisorOutlook(journal, KEY, [row], NOW, source, null, "promax");
      expect(journal.decision.outlook).toMatchObject({ status: "uncertain", applied: null });
      expect(read(then)?.reason).toBe(state.decision.outlook.reason);
      expect(read(now)).toBeUndefined();
      expect(projectResetOutlook(journal, KEY, [row], NOW, now)).toBeUndefined();
    }
  });

  test("prior journals keep the account history but cannot prove a current source state", () => {
    const { state, row } = example();
    const legacy = parseResetJournal(
      JSON.parse(JSON.stringify({ ...state, noticeStatus: undefined }))
    );
    expect(legacy.frames).toEqual(state.frames);
    expect(projectResetOutlook(legacy, KEY, [row], NOW, liveOffer)).toBeUndefined();
  });

  test("projects only the announced reset, only for the same fresh owner and week", () => {
    const { row, state } = example();
    const decoded = parseResetJournal(structuredClone(state));
    expect(decoded).toEqual(state);
    const projection = projectResetOutlook(decoded, KEY, [row], NOW, liveOffer);
    expect(projection).toEqual(state.decision.outlook);
    expect(JSON.stringify(projection)).not.toContain(KEY);
    expect(projection).not.toHaveProperty("frames");
    for (const [key, rows, at] of [
      ["b".repeat(64), [row], NOW],
      [KEY, [], NOW],
      [KEY, [{ ...row, resetAt: END - 1 }], NOW],
      [KEY, [row, row], NOW],
      [KEY, [{ ...row, observedAt: NOW + 1 }], NOW],
      [KEY, [{ ...row, usedPercent: 1 }], NOW],
      [KEY, [row], NOW - 1],
      [KEY, [row], NOW + MIN],
    ] as const)
      expect(projectResetOutlook(decoded, key, rows, at, liveOffer)).toBeUndefined();
  });

  test("keeps a recommendation to slow down separate from a confirmed change", () => {
    const { row, state } = example();
    for (const applied of [null, "reduced"]) {
      const decoded = parseResetJournal({
        ...state,
        decision: {
          ...state.decision,
          stage: "reduce",
          outlook: { ...state.decision.outlook, recommended: "reduced", applied },
        },
      });
      expect(projectResetOutlook(decoded, KEY, [row], NOW, liveOffer)).toMatchObject({
        recommended: "reduced",
        applied,
      });
    }
  });

  test("a new balance or binding short limit cannot inherit a recommendation to speed up", () => {
    const { row, state } = example();
    const decision = state.decision;
    const record = {
      ...state,
      decision: {
        ...decision,
        stage: "prepare" as const,
        outlook: { ...decision.outlook, recommended: "elevated" as const },
      },
    };
    const view = parseResetJournal(record);
    const short = { ...row, durationMinutes: 300 };
    expect(projectResetOutlook(view, KEY, [row], NOW, liveOffer)?.recommended).toBe("elevated");
    for (const rows of [
      [{ ...row, usedPercent: row.usedPercent + 1 }],
      [row, { ...short, usedPercent: 100 }],
      [row, { ...short, observedAt: NOW - 2 * MIN }],
      [row, { ...short, resetAt: NOW }],
      [row, short, short],
      [{ ...row, usedPercent: Number.NaN }],
    ])
      expect(projectResetOutlook(view, KEY, rows, NOW, liveOffer)).toBeUndefined();
  });

  test("a delayed balance cannot carry a newer recommendation, even on later receipt", () => {
    const at = NOW - 8000;
    const { row, state } = example(false, at);
    const { decision } = state;
    const view = parseResetJournal({
      ...state,
      decision: { ...decision, outlook: { ...decision.outlook, recommended: "elevated" } },
    });
    const viewer = { ...row, observedAt: at };
    expect(projectResetOutlook(view, KEY, [viewer], NOW, liveOffer)?.recommended).toBe("elevated");
    const delayed = { ...viewer, observedAt: at - 1 };
    expect(projectResetOutlook(view, KEY, [delayed], NOW, liveOffer)).toBeUndefined();
    for (const offer of [
      null,
      { ...liveOffer, status: "cancelled" as const },
      { ...liveOffer, deadline: DUE + MIN },
      { ...liveOffer, id: "53" },
      { ...liveOffer, announcedAt: NOW },
      { ...liveOffer, sourceUrl: `${liveOffer.sourceUrl}3` },
      { ...liveOffer, verifiedUntil: null },
      { ...liveOffer, verifiedUntil: NOW },
    ])
      expect(projectResetOutlook(view, KEY, [viewer], NOW, offer)).toBeUndefined();
  });

  test("additional pace requires the same complete set of active limits as the service read", () => {
    const { row, state, short } = example(true);
    const view = parseResetJournal({
      ...state,
      decision: {
        ...state.decision,
        stage: "prepare",
        outlook: { ...state.decision.outlook, recommended: "elevated" },
      },
    });
    expect(projectResetOutlook(view, KEY, [short, row], NOW, liveOffer)?.recommended).toBe(
      "elevated"
    );
    for (const rows of [
      [row],
      [row, { ...short, resetAt: short.resetAt + MIN }],
      [row, { ...short, durationMinutes: 240 }],
      [row, { ...short, usedPercent: short.usedPercent + 1 }],
      [row, short, { ...short, durationMinutes: 120 }],
    ])
      expect(projectResetOutlook(view, KEY, rows, NOW, liveOffer)).toBeUndefined();
  });

  test("malformed state cannot gain authority, cross identities or extend validity", () => {
    const { state } = example();
    const { decision } = state;
    for (const bad of [
      null,
      { ...state, untrusted: true },
      { ...state, binding: "other" },
      { ...state, frames: [{ ...state.frames[0], accountRef: "b".repeat(64) }] },
      { ...state, frames: [{ ...state.frames[0], limitId: "review" }] },
      { ...state, frames: [{ ...state.frames[0], passiveAt: NOW + MIN }] },
      { ...state, frames: [{ ...state.frames[0], passiveAt: undefined }] },
      { ...state, frames: [state.frames[0], state.frames[0]] },
      { ...state, frames: [{ ...state.frames[0], scope: "model-only" }] },
      { ...state, frames: [{ ...state.frames[0], scope: undefined }] },
      { ...state, deadline: DUE + 1 },
      { ...state, post: "53" },
      { ...state, decision: { ...decision, starts: 1 } },
      { ...state, decision: { ...decision, expiresAt: NOW + 2 * MIN } },
      {
        ...state,
        decision: {
          ...decision,
          outlook: { ...decision.outlook, sourceUrl: "https://example.com/" },
        },
      },
      { ...state, decision: { ...decision, outlook: { ...decision.outlook, private: "private" } } },
    ])
      expect(() => parseResetJournal(bad)).toThrow("Invalid reset decision");
  });
});
