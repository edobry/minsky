import { afterAll, afterEach, test, expect } from "bun:test";
import { cleanup, render, screen, within, fireEvent } from "@testing-library/react";
import { codexSeries } from "../lib/conductor-series";
import { fetchCodexReading } from "../lib/conductor-claude";
import { ConductorOutlook } from "./ConductorOutlook";

afterEach(cleanup);
// Happy DOM's AsyncTaskManager queues a 1 ms completion task before the last
// abort event. Drain that turn after all assertions without waiting for other
// files' browser tasks or creating a new timer on the shared window.
afterAll(() => Bun.sleep(1));

const graph = () => within(screen.getByRole("region", { name: "Pace and decisions" }));
async function get(history: unknown) {
  // Drain only this request. Waiting for an idle window also waits on unrelated
  // work from other tests that use the same browser.
  let deadline = Promise.resolve();
  const fake = Object.assign(
    async (_input: unknown, init?: RequestInit) => {
      const signal = init?.signal;
      if (signal && !signal.aborted) {
        deadline = new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
      }
      return Response.json({ status: "ok", reading: { value: "saved" }, paceHistory: history });
    },
    { preconnect: fetch.preconnect }
  );
  const result = await fetchCodexReading(fake, undefined, 0);
  await deadline;
  return result;
}

// The prior week was originally due after the clock shown in the chart.
const replacement = {
  kind: "refill",
  durationMinutes: 10080,
  from: 1939046400000,
  to: 1939047000000,
  confirmedAt: 1939047120000,
  previousResetAt: 1939287600000,
  resetAt: 1939651800000,
} as const;
const present = 1939050000000;
const shown = {
  durationMinutes: replacement.durationMinutes,
  label: "Weekly",
  run: null,
  review: null,
  resetAt: replacement.resetAt,
  observedAt: present,
  expiresAt: present + 60000,
  left: 96,
};
const before = replacement.from - 3600000;
const older = {
  durationMinutes: replacement.durationMinutes,
  resetAt: replacement.previousResetAt,
};
const current = { durationMinutes: replacement.durationMinutes, resetAt: replacement.resetAt };
const transition = {
  asOf: present,
  from: before,
  truncated: false,
  events: [replacement],
  balances: [
    { ...older, at: before, usedPercent: 93 },
    { ...older, at: replacement.from, usedPercent: 98 },
    { ...current, at: replacement.to, usedPercent: 0 },
    { ...current, at: present, usedPercent: 4 },
  ],
  rates: [
    { ...older, from: before, to: replacement.from, pointsPerHour: 5 },
    { ...current, from: replacement.to, to: present, pointsPerHour: 4.8 },
  ],
};

test("a verified early refill keeps both weeks apart in the pace and balance plots", async () => {
  const result = await get(transition);
  const history = result.paceHistory;
  render(
    <ConductorOutlook
      pools={[{ name: "Codex", rows: [shown] }]}
      now={present + 1000}
      paceHistory={history}
    />
  );
  const plot = graph().getByRole("group", { name: "Codex weekly pace" });
  expect(plot.querySelectorAll("[data-rate]")).toHaveLength(2);
  const series = codexSeries(shown, history, undefined, present);
  expect(series.rates.map((r) => [r.from, r.to])).toEqual([
    [before, replacement.from],
    [replacement.to, present],
  ]);
  expect(series.current?.value).toBe(4.8);
  expect(series.events.map((e) => [e.title, e.at])).toEqual([
    ["Refill first observed", replacement.to],
    ["Refill confirmed", replacement.confirmedAt],
  ]);
  fireEvent.click(graph().getByRole("button", { name: "Balance" }));
  const lines = graph()
    .getByRole("group", { name: "Codex weekly balance" })
    .querySelectorAll("[data-observations]");
  expect(Array.from(lines, (l) => l.getAttribute("points")?.split(" ").length)).toEqual([2, 2]);
});

test("a refill supports only whole intervals on one side of the gap", async () => {
  const result = await get({
    ...transition,
    balances: [
      ...transition.balances,
      { ...older, at: replacement.from + 1, usedPercent: 98 },
      { ...current, at: replacement.to - 1, usedPercent: 0 },
    ],
    rates: [
      ...transition.rates,
      { ...older, from: before, to: present, pointsPerHour: 9 },
      { ...current, from: replacement.to - 1, to: present, pointsPerHour: 7 },
    ],
  });
  const s = codexSeries(shown, result.paceHistory, undefined, present);
  expect(s.balances.map((b) => b.at)).toEqual([before, replacement.from, replacement.to, present]);
  expect(s.rates.map((r) => r.value)).toEqual([5, 4.8]);
  expect(s.current?.value).toBe(4.8);
});

test("unrelated or unsupported events cannot hide the verified interval or invent a refill cause", async () => {
  const result = await get({
    ...transition,
    events: [
      { kind: "announcement", deadline: null },
      { kind: "new-event" },
      { ...replacement, cause: "unsupported" },
      { kind: "renewal", at: before, durationMinutes: 300 },
    ],
  });
  const s = codexSeries(shown, result.paceHistory, undefined, present);
  expect(s.rates.map((r) => r.value)).toEqual([5, 4.8]);
  expect(s.events.map((e) => e.title)).toEqual(["Refill first observed", "Refill confirmed"]);
  expect(s.events[0]?.detail).toContain("cause is unconfirmed");
  expect(JSON.stringify(s)).not.toContain("unsupported");
  const short = codexSeries(
    { ...shown, durationMinutes: 300 },
    result.paceHistory,
    undefined,
    present
  );
  expect(short.events.map((e) => e.title)).toEqual(["5h renewal scheduled"]);
  expect(short.balances).toHaveLength(0);
});

// Same fictional period change as service-pace-sources.test.ts, without binding information.
test("the service observation sequence restores the earlier point only after corroboration", async () => {
  const from = Date.UTC(2026, 11, 29, 6, 59);
  const to = Date.UTC(2026, 11, 29, 7);
  const confirmedAt = Date.UTC(2026, 11, 29, 7, 1);
  const previousResetAt = Date.UTC(2026, 11, 29, 8);
  const resetAt = Date.UTC(2027, 0, 5, 7);
  const durationMinutes = current.durationMinutes;
  const points = [
    { at: from, durationMinutes, resetAt: previousResetAt, usedPercent: 98 },
    { at: to, durationMinutes, resetAt, usedPercent: 0 },
    { at: confirmedAt, durationMinutes, resetAt, usedPercent: 0 },
  ];
  for (const asOf of [to, confirmedAt]) {
    const verified = asOf === confirmedAt;
    const event = {
      kind: "refill",
      durationMinutes,
      previousResetAt,
      resetAt,
      from,
      to,
      confirmedAt,
    };
    const { paceHistory } = await get({
      from,
      asOf,
      truncated: false,
      balances: points.filter((p) => p.at <= asOf),
      events: verified ? [event] : [],
    });
    const row = { ...shown, observedAt: asOf, expiresAt: asOf + 60000, resetAt, left: 100 };
    const series = codexSeries(row, paceHistory, undefined, asOf);
    expect(series.balances.map((b) => b.at)).toEqual(verified ? [from, to, confirmedAt] : [to]);
    expect(series.events.map((e) => e.at)).toEqual(verified ? [to, confirmedAt] : []);
    expect(series.current).toBeUndefined();
  }
});

test("a malformed refill clock cannot turn into a legacy observation or confirmation", async () => {
  const scheduled = { kind: "renewal", at: before, durationMinutes: current.durationMinutes };
  for (const clock of [{ to: "unknown" }, { from: null }, { confirmedAt: -1 }]) {
    const { paceHistory } = await get({
      ...transition,
      events: [{ ...replacement, ...clock }, scheduled],
    });
    const series = codexSeries(shown, paceHistory, undefined, present);
    expect(series.events.map((e) => e.title)).toEqual(["Weekly renewal scheduled"]);
    expect(series.balances.map((p) => p.at)).toEqual([replacement.to, present]);
    expect(series.rates.map((r) => r.value)).toEqual([4.8]);
    expect(series.current?.value).toBe(4.8);
  }

  // Earlier producers supplied either observation independently. Preserve those markers.
  const legacy = { kind: "refill", durationMinutes: current.durationMinutes };
  const { paceHistory } = await get({
    ...transition,
    events: [
      { ...legacy, to: replacement.to },
      { ...legacy, confirmedAt: replacement.confirmedAt },
    ],
  });
  expect(codexSeries(shown, paceHistory, undefined, present).events.map((e) => e.title)).toEqual([
    "Refill first observed",
    "Refill confirmed",
  ]);
});

test("incomplete, ambiguous or unrelated links cannot reinstate an earlier allowance", async () => {
  for (const events of [
    [],
    [{ ...replacement, previousResetAt: undefined }],
    [{ ...replacement, resetAt: null }],
    [{ ...replacement, resetAt: present + 123 }],
    [{ ...replacement, durationMinutes: 300 }],
    [{ ...replacement, from: before - 1 }],
    [{ ...replacement, from: replacement.to }],
    [{ ...replacement, confirmedAt: replacement.to - 1 }],
    [{ ...replacement, confirmedAt: replacement.to }],
    [{ ...replacement, confirmedAt: present + 1 }],
    [{ ...replacement, confirmedAt: undefined }],
    [replacement, replacement],
    [replacement, { ...replacement, confirmedAt: "unknown", resetAt: replacement.resetAt - 1 }],
    [replacement, { ...replacement, resetAt: replacement.resetAt - 1 }],
    [replacement, { ...replacement, previousResetAt: replacement.previousResetAt - 1 }],
    [
      replacement,
      {
        ...replacement,
        previousResetAt: replacement.resetAt,
        resetAt: replacement.previousResetAt,
      },
    ],
  ]) {
    const { paceHistory } = await get({ ...transition, events });
    const s = codexSeries(shown, paceHistory, undefined, present);
    expect(s.rates.map((r) => r.value)).toEqual([4.8]);
    expect(s.balances.map((b) => b.at)).toEqual([replacement.to, present]);
  }
});

test("two early refills preserve the middle interval only between its observations", async () => {
  const earlier = {
    ...replacement,
    previousResetAt: present + 60000,
    resetAt: replacement.previousResetAt,
    from: before - 600000,
    to: before,
    confirmedAt: before + 60000,
  };
  const first = {
    ...older,
    from: earlier.from - 600000,
    to: earlier.from,
    resetAt: earlier.previousResetAt,
    pointsPerHour: 6,
  };
  const readPeriods = async (link: typeof earlier) => {
    const result = await get({
      ...transition,
      from: first.from,
      events: [replacement, link],
      rates: [
        first,
        { ...older, from: before - 1, to: replacement.from, pointsPerHour: 7 },
        ...transition.rates,
      ],
    });
    return codexSeries(shown, result.paceHistory, undefined, present + 1);
  };
  const s = await readPeriods(earlier);
  expect(s.rates.map((r) => r.value)).toEqual([6, 5, 4.8]);
  expect(s.current?.value).toBe(4.8);
  const broken = await readPeriods({ ...earlier, confirmedAt: replacement.from + 1 });
  expect(broken.rates.map((r) => r.value)).not.toContain(6);
});

test("an unrelated renewal inside a verified gap cannot fill it, even after its scheduled date", async () => {
  const gap = { ...older, resetAt: replacement.to - 1 };
  const completed = { ...older, resetAt: before };
  const start = before - 3600000;
  const { paceHistory } = await get({
    ...transition,
    from: start,
    rates: [
      { ...completed, from: start, to: before - 1, pointsPerHour: 2 },
      ...transition.rates,
      { ...gap, from: replacement.from + 1, to: replacement.to - 2, pointsPerHour: 13 },
    ],
    balances: [
      { ...completed, at: start, usedPercent: 75 },
      ...transition.balances,
      { ...gap, at: replacement.from + 1, usedPercent: 50 },
    ],
  });
  const s = codexSeries(shown, paceHistory, undefined, present);
  expect(s.rates.map((r) => r.value)).toEqual([2, 5, 4.8]);
  expect(s.balances.map((b) => b.at)).toEqual([
    start,
    before,
    replacement.from,
    replacement.to,
    present,
  ]);
  expect(s.current?.value).toBe(4.8);
});
