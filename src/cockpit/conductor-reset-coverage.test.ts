import { expect, test } from "bun:test";
import {
  bothClients,
  setup,
  HOUR,
  NATIVE,
  NOW,
} from "../adapters/shared/commands/capacity-recommend-fixtures";
import { needsResetHistory } from "@minsky/domain/capacity/reset-coverage";
import { assessResetCycle } from "@minsky/domain/capacity/reset-cycle";
import { currentResetOffer } from "@minsky/domain/capacity/reset-trigger";
import { parseResetJournal, supervisorOutlook } from "@minsky/domain/capacity/reset-journal";
import type { ResetNoticeState } from "@minsky/domain/capacity/codex-reset-notice";
import { readCodexReading } from "./conductor-codex-reading";
import { resetBinding } from "../commands/ops/reset-store";

const COVERAGE_PATH = "resetOutlook.conditionalCoverage";
const binding = resetBinding(NATIVE);
const direct = {
  durationMinutes: 10080,
  receivedAt: NOW - 10000,
  observedAt: NOW - 10000,
  usedPercent: 80,
  resetAt: NOW + 48 * HOUR,
  planType: "plus" as const,
  limitId: "codex",
  scope: "none",
};
const week = { ...direct, receivedAt: NOW - 12_000, observedAt: NOW - 12_000 };
// The first comparison point is a full hour before the direct sample.
// Its five-hour window must already have started at that observation.
const short = {
  ...week,
  durationMinutes: 300,
  resetAt: direct.observedAt + 4 * HOUR,
  usedPercent: 20,
};

function forecast(deadline = NOW + 6 * HOUR, includeShort = false) {
  const notice: ResetNoticeState = {
    source: "codex-resets.com",
    scope: "public-codex",
    confidence: "single-source",
    corroboratedUntil: NOW + 60_000,
    corroboration: "agreed",
    health: "ok",
    reason: null,
    cursor: NOW - 1000,
    lastSuccessAt: NOW,
    checkedAt: NOW,
    nextCheckAt: NOW + 60_000,
    failures: 0,
    archive: [],
    notice: {
      id: "27",
      kind: "promise",
      sourceUrl: "https://x.com/thsottiaux/status/27",
      announcedAt: NOW - 2 * HOUR,
      firstSeenAt: NOW - HOUR,
      updatedAt: NOW - HOUR,
      status: "scheduled",
      deadline,
      bound: "by",
      zone: "PT",
      supersededBy: null,
    },
  };
  const offer = currentResetOffer(notice, NOW);
  const passive = includeShort ? [week, short] : [week];
  const windows = passive.map((w) => ({
    ...w,
    observedAt: direct.observedAt,
    receivedAt: direct.receivedAt,
  }));
  const rows = [
    ...passive,
    ...windows.map((w) => ({
      ...w,
      usedPercent: w.usedPercent - 4,
      observedAt: w.observedAt - HOUR,
      receivedAt: w.receivedAt - HOUR,
    })),
  ];
  const journal = parseResetJournal(
    assessResetCycle(
      {
        binding,
        now: NOW,
        prior: null,
        offer,
        host: null,
        rows,
        policy: { supervisorOnly: true, enabled: true, until: deadline },
        work: null,
        applied: null,
        meter: {
          direct: windows,
          passive,
          matched: true,
          plan: "plus",
          localPlan: "plus",
          availableResetCredits: 0,
        },
      },
      () => ({ status: "pending", reason: "Awaiting account evidence" })
    )
  );
  const source = {
    account: async () => NATIVE,
    now: () => NOW,
    latest: async () => passive.map((w) => ({ ...w, coherent: true })),
    resetJournal: async () => journal,
    resetNotice: async () => notice,
    history: async () => rows,
  };
  return { source, journal, notice, rows, windows, offer };
}

test("the registered recommendation and signed-in reader expose the same measured intervals", async () => {
  const { source, journal, rows, windows, offer } = forecast();
  const clients = bothClients();
  // The default command fixture has no live credit count. The paired frame
  // was assessed with zero, so only an explicit zero supports the comparison.
  let liveCredits: number | null = 0;
  const config = {
    ...clients,
    collect: (async (request) => {
      const result = await clients.collect(request);
      if (result.kind !== "collected" || result.provider !== "openai") return result;
      return {
        ...result,
        ...(liveCredits === null ? {} : { availableResetCredits: liveCredits }),
        readings: result.readings.map((r) => ({ ...r, ...windows[0] })),
      };
    }) satisfies typeof clients.collect,
  };
  const { command } = setup({
    ...config,
    resetAdvice: async (key, shown, plan, credits) =>
      supervisorOutlook(journal, resetBinding(key), shown, NOW, offer, rows, plan, credits),
  });
  const request = { demand: { "all/10080": 3, "all/300": 3 } };
  const context = { interface: "cli" as const };
  const baseline = await setup(config).command.execute(request, context);
  const agent = await command.execute(request, context);
  const browser = await readCodexReading(source);
  expect(agent).toHaveProperty(COVERAGE_PATH);
  expect(browser).toHaveProperty(COVERAGE_PATH);
  if (browser.status !== "ok") throw Error("missing private reading");
  expect(agent).toEqual({ ...(baseline as object), resetOutlook: browser.resetOutlook });
  for (const count of [null, 1]) {
    liveCredits = count;
    const unpaired = await command.execute(request, context);
    expect(unpaired).toHaveProperty("resetOutlook.recentPointsPerHour", 4);
    expect(unpaired).not.toHaveProperty(COVERAGE_PATH);
    expect(unpaired).not.toHaveProperty("resetOutlook.paceBasis");
  }
  const ordinary = browser.outlook?.windows[0]?.runsOutAt;
  if (!ordinary) throw Error("missing ordinary run-out");
  expect(browser.resetOutlook?.conditionalCoverage?.before?.endAt).toBe(ordinary);
  expect(browser.resetOutlook?.paceBasis?.observedAt).toBe(direct.observedAt);
  for (const id of [
    binding,
    NATIVE,
    "planType",
    "receivedAt",
    "passiveAt",
    "availableResetCredits",
  ]) {
    expect(JSON.stringify(browser.resetOutlook)).not.toContain(id);
  }
});

test("matching scheduled ordinary and reduced decisions request history without extra collection", () => {
  for (const deadline of [NOW + 2 * HOUR, NOW + 6 * HOUR]) {
    const { journal } = forecast(deadline);
    expect(needsResetHistory(journal, NOW)).toBe(true);
    expect(needsResetHistory(journal, journal.decision.expiresAt)).toBe(false);
    const outlook = journal.decision.outlook;
    for (const patch of [
      { applied: "hold" as const },
      { recentPointsPerHour: null },
      { status: "cancelled" as const },
    ]) {
      const record = {
        ...journal,
        decision: { ...journal.decision, outlook: { ...outlook, ...patch } },
      };
      expect(needsResetHistory(record, NOW)).toBe(false);
    }
    for (const recommended of ["elevated", "push"] as const) {
      const old = {
        ...journal,
        decision: {
          ...journal.decision,
          outlook: { ...outlook, recommended, recentPointsPerHour: null },
        },
      };
      expect(needsResetHistory(old, NOW)).toBe(true);
    }
  }
});

test("a hold issued during a history read withdraws both spans without losing the balance", async () => {
  const { source, journal } = forecast();
  let live = journal;
  const browser = await readCodexReading({
    ...source,
    resetJournal: async () => live,
    history: async () => {
      const outlook = { ...journal.decision.outlook, applied: "hold" as const };
      live = { ...journal, decision: { ...journal.decision, outlook } };
      return source.history();
    },
  });
  expect(browser).toMatchObject({ status: "ok", reading: { observations: [{ usedPercent: 80 }] } });
  expect(browser).not.toHaveProperty(COVERAGE_PATH);
  expect(browser).not.toHaveProperty("resetOutlook.paceBasis");
  expect(browser).toHaveProperty("resetOutlook.applied", "hold");
});

test("revisions, late expiry, lost decisions and identity changes stay separate from the native balance", async () => {
  const { source, notice, journal } = forecast();
  const withdrawal = notice.notice && { ...notice.notice, status: "cancelled" as const };
  const patches = [
    { resetNotice: async () => ({ ...notice, notice: withdrawal }) },
    { now: () => journal.decision.expiresAt },
    { history: async () => null },
    {
      history: async () =>
        source.history().then((list) => list.filter((w) => w.observedAt === week.observedAt)),
    },
    { latest: async () => [{ ...week, usedPercent: 81, coherent: true }] },
  ];
  for (const patch of patches) {
    const response = await readCodexReading({ ...source, ...patch });
    expect(response.status).toBe("ok");
    expect(response).not.toHaveProperty(COVERAGE_PATH);
    expect(response).toHaveProperty("reading.observations.0.usedPercent");
  }
  let count = 0;
  const stale = await readCodexReading({
    ...source,
    resetJournal: async () => (++count === 1 ? journal : null),
  });
  expect(stale.status).toBe("ok");
  expect(stale).not.toHaveProperty("resetOutlook");
  let current = NATIVE;
  const changed = await readCodexReading({
    ...source,
    account: async () => current,
    history: async () => {
      current = "changed";
      return source.history();
    },
  });
  expect(changed).toEqual({ status: "unavailable", reason: "not-signed-in" });
});

test("the private readings agree with the independently limiting five-hour rows in either order", async () => {
  for (const deadline of [NOW + 2 * HOUR, NOW + 6 * HOUR]) {
    const { source, windows, journal, rows, offer } = forecast(deadline, true);
    const browser = await readCodexReading({
      ...source,
      latest: async () => (await source.latest()).reverse(),
    });
    if (browser.status !== "ok") throw Error("missing reading");
    const reply = supervisorOutlook(
      journal,
      binding,
      windows,
      NOW,
      offer,
      rows.toReversed(),
      "plus",
      0
    );
    if (!reply) throw Error("missing signed-in advice");
    expect(browser.resetOutlook).toEqual(reply);
    expect(reply?.conditionalCoverage?.windows.map((w) => w.durationMinutes)).toEqual([300, 10080]);
    expect(reply?.conditionalCoverage?.before?.endAt).toBe(Math.min(deadline, short.resetAt));
    if (deadline < short.resetAt) {
      expect(reply?.conditionalCoverage?.after).toMatchObject({
        endAt: short.resetAt,
        durationMinutes: 300,
        endCause: "reassess",
      });
    } else {
      expect(reply?.conditionalCoverage).toMatchObject({
        after: null,
        unavailableReason: "short-limit",
      });
    }
  }
});

test("a same-rate substitution leaves the balance in the private reading without an inferred interval", async () => {
  const { source } = forecast();
  const at = direct.observedAt - HOUR / 2;
  const shortened = [{ ...week, observedAt: at, receivedAt: at, usedPercent: 78 }, week];
  const browser = await readCodexReading({ ...source, history: async () => shortened });
  if (browser.status !== "ok") throw Error("missing signed-in reading");
  expect(browser.reading.observations[0]?.usedPercent).toBe(80);
  expect(browser.resetOutlook?.recentPointsPerHour).toBe(4);
  expect(browser.resetOutlook?.bound).toBe("by");
  expect(browser.resetOutlook?.paceBasis).toBeUndefined();
  expect(browser.resetOutlook?.conditionalCoverage).toBeUndefined();
});
