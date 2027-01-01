import { afterAll, afterEach, test, expect } from "bun:test";
import { cleanup, render, screen, within, fireEvent } from "@testing-library/react";
import { fetchCodexReading } from "../lib/conductor-claude";
import { fixtures } from "../lib/conductor-plan.states.fixtures";
import { ConductorOutlook } from "./ConductorOutlook";
import { resetExample } from "../lib/conductor-reset.fixtures";

afterEach(cleanup);
// Happy DOM's AsyncTaskManager queues a 1 ms completion task before the last
// abort event. Drain that turn after all assertions without waiting for other
// files' browser tasks or creating a new timer on the shared window.
afterAll(() => Bun.sleep(1));
const { now, read } = fixtures.behind;
const at = (h: number) => now + h * 3600000;
const weekly = { durationMinutes: 10080, resetAt: at(23) } as const;
const row = {
  ...weekly,
  label: "Weekly",
  observedAt: now,
  expiresAt: at(1),
  left: 60,
  run: null,
  review: null,
};
const sample = {
  asOf: now,
  from: at(-10),
  truncated: false,
  rates: [
    { ...weekly, from: at(-4), to: at(-3), pointsPerHour: 1 },
    { ...weekly, from: at(-1), to: now, pointsPerHour: 3 },
  ],
  balances: [
    { ...weekly, at: at(-4), usedPercent: 36 },
    { ...weekly, at: at(-3), usedPercent: 37 },
    { ...weekly, at: at(-1), usedPercent: 37, breakBefore: true },
    { ...weekly, at: now, usedPercent: 40 },
  ],
  targets: [{ at: at(-2), until: at(2), pointsPerHour: 2 }],
  recommendations: [{ at: at(-1), until: at(2), pace: "normal" }],
  instructions: [
    {
      at: at(-1),
      until: at(2),
      pace: "reduced",
      minutesPerHour: 25,
      reasonCode: "untrusted private note",
    },
  ],
  events: [
    {
      kind: "announcement",
      firstSeenAt: at(-7),
      deadline: at(-5),
      bound: "by",
      status: "expired",
      sourceUrl: "https://x.com/thsottiaux/status/12345",
    },
    { kind: "refill", durationMinutes: 10080, from: at(-5), to: at(-4.9), confirmedAt: at(-4.7) },
    { kind: "renewal", durationMinutes: 10080, at: at(-5) },
  ],
};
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
async function page(history: unknown, clock = now) {
  const reading = await get(history);
  expect(reading.status).toBe("ok");
  return (
    <ConductorOutlook
      pools={[{ name: "Codex", rows: [row] }]}
      now={clock}
      paceHistory={reading.paceHistory}
      resetOutlook={resetExample(now)}
    />
  );
}
const graph = () => within(screen.getByRole("region", { name: "Pace and decisions" }));
function openEvent(name: RegExp) {
  const item = graph().getByRole("button", { name });
  fireEvent.click(item);
  return graph().getByRole("region", { name: "Event details" });
}
test("actual pace, target and coincident advice and instruction remain independent through a poll", async () => {
  const { rerender } = render(await page(sample));
  expect(graph().getByText(/points of the Codex week per hour/i)).toBeDefined();
  expect(graph().getByText(/3 pts\/h/)).toBeDefined();
  const plot = graph().getByRole("group", { name: "Codex weekly pace" });
  expect(plot.querySelectorAll("[data-rate]")).toHaveLength(2);
  expect(plot.querySelectorAll("[data-target]")).toHaveLength(1);
  expect(openEvent(/Recommendation · Normal/).textContent).not.toContain("Slower");
  const held = graph().getByRole("button", { name: /Instruction · Slower/ });
  held.focus();
  fireEvent.click(held);
  expect(graph().getByRole("region", { name: "Event details" }).textContent).toContain(
    "25 min/hour"
  );
  expect(screen.queryByText(/untrusted private note/)).toBeNull();
  await rerender(await page(sample, now + 1000));
  expect(document.activeElement).toBe(held);
  expect(held.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(graph().getByRole("button", { name: "Balance" }));
  expect(
    graph()
      .getByRole("group", { name: "Codex weekly balance" })
      .querySelectorAll("[data-observations]")
  ).toHaveLength(2);
});
test("distinguishes detection, deadline, scheduled renewal, actual observation and confirmation", async () => {
  render(await page(sample));
  expect(openEvent(/Announcement first seen/).textContent).toContain("Publication time unknown");
  expect(openEvent(/Announced deadline passed/).textContent).toContain("by");
  expect(openEvent(/Weekly renewal scheduled/).textContent).toContain("Scheduled");
  expect(openEvent(/Refill first observed/).textContent).toContain("Exact time unknown");
  expect(openEvent(/Refill confirmed/).textContent).not.toMatch(/bonus|early|scheduled/i);
  expect(
    openEvent(/Announced reset ·/)
      .querySelector("a")
      ?.getAttribute("href")
  ).toBe(resetExample(now).sourceUrl);
  expect(openEvent(/Week renews/).textContent).toContain("renewal");
});
test("malformed or cross-period history cannot lose the current reading or imply evidence", async () => {
  for (const bad of [
    undefined,
    { ...sample, asOf: at(1) },
    { ...sample, from: at(1) },
    { ...sample, rates: [{ ...sample.rates[0], pointsPerHour: -1 }] },
  ]) {
    const { unmount } = render(await page(bad));
    expect(screen.getByRole("meter", { name: "Codex · Weekly" })).toBeDefined();
    expect(document.querySelector("[data-rate]")).toBeNull();
    unmount();
  }
  render(
    await page({
      ...sample,
      rates: sample.rates.map((r) => ({ ...r, resetAt: at(31) })),
      balances: [],
    })
  );
  expect(document.querySelector("[data-rate]")).toBeNull();
});
test("Claude budget choices, recorded reasons and plans appear without inventing a prior reason", () => {
  if (read.plan.state !== "active" || read.course.state !== "stated")
    throw new Error("Expected active plan");
  const level = read.levels.find((l) => l.level === "shared-week");
  if (level?.state !== "read") throw new Error("Expected Claude");
  const plan = {
    ...read.plan,
    chosenAt: at(-2),
    recordedAt: at(-2),
    why: "Preserve the review allowance.",
  };
  const older = {
    ...plan,
    chosenAt: at(-4),
    recordedAt: at(-4),
    name: "Earlier plan",
    state: "replaced" as const,
  };
  const fixture = {
    ...read,
    plan,
    recentPlans: [older],
    course: { ...read.course, resetPlannedAt: { known: true as const, value: at(3) } },
  };
  render(
    <ConductorOutlook
      now={now}
      pools={[
        {
          name: "Claude",
          rows: [{ ...row, resetAt: level.renewsAt, left: 100 - level.usedPercent }],
        },
      ]}
      plan={{ state: "read", read: fixture }}
    />
  );
  expect(openEvent(/Budget · Even days/).textContent).toContain(plan.why);
  expect(openEvent(/Budget · Earlier plan/).textContent).not.toContain(plan.why);
  expect(openEvent(/Reset planned/).textContent).toContain("Claude");
  expect(graph().getByText(/0.3 pts\/h/)).toBeDefined();
});

test("the renewal and announcement in the overview open the matching event, without a second source report", async () => {
  const { rerender } = render(await page(sample));
  const figure = screen.getByRole("figure", { name: "Capacity across providers" });
  const codex = within(figure).getByRole("row", { name: "Codex" });
  expect(within(codex).getByRole("region", { name: "Codex reset" })).toBeDefined();
  expect(within(codex).getByRole("link", { name: /@thsottiaux/ })).toBeDefined();
  const renewal = within(codex).getByRole("button", { name: /Inspect Codex weekly renewal/ });
  fireEvent.click(renewal);
  const detail = graph().getByRole("region", { name: "Event details" });
  expect(detail.textContent).toContain("Week renews");
  fireEvent.click(within(codex).getByRole("button", { name: /Inspect Codex announcement/ }));
  expect(detail.textContent).toContain("Announced reset");
  expect(detail.querySelector("a")?.getAttribute("href")).toBe(resetExample(now).sourceUrl);
  rerender(await page(sample, now + 1000));
  expect(detail.textContent).toContain("Announced reset");
  expect(screen.getAllByRole("link", { name: /@thsottiaux/ })).toHaveLength(1);
});
test("coincident decisions remain independently reachable from their grouped marker", async () => {
  render(await page(sample));
  const marks = graph().getAllByRole("button", { name: /^Explore/ });
  const selected = graph().getByRole("region", { name: "Event details" });
  const found = new Set<string>();
  for (const mark of marks) {
    const count = Number(mark.getAttribute("aria-label")?.split(" ")[1]);
    for (let i = 0; i < count; i++) {
      fireEvent.click(mark);
      found.add(selected.querySelector("strong")?.textContent ?? "");
    }
  }
  expect(found.has("Recommendation · Normal")).toBe(true);
  expect(found.has("Instruction · Slower")).toBe(true);
  expect(found.has("Week renews")).toBe(true);
});

test("an expired reset reading keeps the dated post without advertising future capacity", () => {
  const notice = { ...resetExample(now), expiresAt: now + 1000 };
  const show = (time: number) => (
    <ConductorOutlook pools={[{ name: "Codex", rows: [row] }]} now={time} resetOutlook={notice} />
  );
  const { rerender } = render(show(now));
  expect(openEvent(/Announced reset/).textContent).toContain("Announced reset");
  rerender(show(now + 1000));
  expect(graph().queryByRole("button", { name: /Announced reset/ })).toBeNull();
  expect(screen.queryByRole("button", { name: /Inspect Codex announcement/ })).toBeNull();
  expect(
    openEvent(/Reset announced/)
      .querySelector("a")
      ?.getAttribute("href")
  ).toBe(notice.sourceUrl);
});

test("same-time instructions for different allowances are independently selectable after polling", async () => {
  const base = sample.instructions[0]!;
  const entries = [base, { ...base, minutesPerHour: 15 }, { ...base, until: at(3) }];
  const show = (instructions: typeof entries) => page({ ...sample, instructions });
  const { rerender } = render(await show(entries));
  const matches = () => graph().getAllByRole("button", { name: /Instruction · Slower/ });
  expect(matches()).toHaveLength(3);
  const detail = graph().getByRole("region", { name: "Event details" });
  const labels = new Set<string>();
  for (const button of matches()) {
    fireEvent.click(button);
    labels.add(detail.textContent!.split("Actual usage")[0]!);
  }
  expect(labels.size).toBe(3);
  const held = matches()[1]!;
  held.focus();
  fireEvent.click(held);
  expect(detail.textContent).toContain("15 min/hour");
  rerender(await show([...entries].reverse()));
  expect(held.getAttribute("aria-pressed")).toBe("true");
  expect(document.activeElement).toBe(held);
  expect(detail.textContent).toContain("15 min/hour");
});

test("the projected line starts at the observation even as Now moves", () => {
  const timings = {
    codex: {
      route: "codex" as const,
      assessedAt: now,
      windows: [{ ...weekly, observedAt: now, kind: "runs-out" as const, runsOutAt: at(2) }],
    },
  };
  const show = (time: number) => (
    <ConductorOutlook
      pools={[{ name: "Codex", rows: [row] }]}
      now={time}
      timings={timings}
      paceHistory={{ asOf: now, from: sample.from, truncated: false, balances: sample.balances }}
    />
  );
  const { rerender } = render(show(now));
  fireEvent.click(graph().getByRole("button", { name: "Balance" }));
  const start = () => {
    const path = graph()
      .getByRole("group", { name: "Codex weekly balance" })
      .querySelector("path[stroke-dasharray]");
    return Number(path?.getAttribute("d")?.split(" ")[0]?.slice(1));
  };
  expect(start()).toBe(50);
  rerender(show(now + 60_000));
  expect(start()).toBeCloseTo(50 - 50 / (24 * 60), 5);
});

test("the pace and target stay beside their own window without a combined estimate", async () => {
  const short = { ...row, durationMinutes: 300, resetAt: at(2), label: "Five hours" };
  const rate = { durationMinutes: 300, resetAt: at(2), from: at(-0.5), to: now, pointsPerHour: 8 };
  const show = async (weeklyRate: boolean) => {
    const reading = await get({ ...sample, rates: weeklyRate ? [...sample.rates, rate] : [rate] });
    return (
      <ConductorOutlook
        now={now}
        pools={[{ name: "Codex", rows: [short, row] }]}
        paceHistory={reading.paceHistory}
        resetOutlook={resetExample(now)}
      />
    );
  };
  const { rerender } = render(await show(true));
  const cell = (name: RegExp) => screen.getByRole("meter", { name }).closest("td")!.textContent;
  expect(cell(/Codex · Weekly/)).toContain("3 pts/h");
  expect(cell(/Codex · Weekly/)).toContain("Target 4 pts/h");
  expect(cell(/Codex · 5 hours/)).toContain("8 pts/h");
  expect(cell(/Codex · 5 hours/)).not.toContain("Target");
  rerender(await show(false));
  expect(cell(/Codex · Weekly/)).not.toContain("3 pts/h");
  expect(cell(/Codex · 5 hours/)).toContain("8 pts/h");
});
