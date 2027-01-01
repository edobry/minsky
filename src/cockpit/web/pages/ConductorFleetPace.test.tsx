import { afterEach, expect, test } from "bun:test";
import { cleanup, render, screen, within } from "@testing-library/react";
import { ConductorOutlook } from "./ConductorOutlook";
import { ConductorFleetPace } from "./ConductorFleetPace";
import { readFleetPace } from "../lib/conductor-fleet";
import {
  currentFleet,
  fleetExample,
  hour,
  incompleteFleet,
  observation,
  planOnly,
  unknownExemption,
} from "../lib/conductor-fleet.fixtures";
import { checkPaceRead } from "../lib/conductor-plan";
import { fixtures } from "../lib/conductor-plan.states.fixtures";
import { localDateTime } from "../lib/conductor-allowance";

afterEach(cleanup);

function show(fleetPace: unknown, now = observation) {
  const plan = checkPaceRead({ ...fixtures.noplan.read, assembledAt: observation, fleetPace });
  if (plan.state !== "read") throw new Error("A native reading was expected");
  // The opening comparison is distinct from the interactive inspection view.
  return render(<ConductorOutlook executive now={now} pools={[]} plan={plan} />);
}

const chart = () => screen.queryByRole("figure", { name: "Pace across Minsky" });
function figure() {
  const found = chart();
  if (!found) throw new Error("The combined pace comparison is missing");
  return found;
}
const when = (offset: number) => localDateTime.format(observation + offset * hour);

test("zero accepted jobs does not rule out spending quota on work in progress", () => {
  const data = readFleetPace(fleetExample(), observation);
  const active = data?.outlook[0];
  const rate = data?.history[0]?.observedRate;
  if (!data || !active || !rate) throw new Error("Expected an observed interval");
  rate.value = 0;
  rate.lower = 0;
  rate.upper = 0;
  const props = { data, active, now: observation };
  const { rerender } = render(<ConductorFleetPace {...props} />);
  const heading = () => within(figure()).getByRole("heading", { level: 1 }).textContent;
  expect(heading()).toBe("No jobs accepted");
  expect(figure().textContent).toContain("Work in progress can still use capacity");
  rerender(<ConductorFleetPace {...props} native={<h1>2h together</h1>} />);
  expect(heading()).toBe("2h together");
  expect(figure().textContent).toContain("No jobs accepted in the last interval");
  expect(figure().textContent).toContain("2h at the set pace");
  expect(figure().querySelector("[data-constant-use]")).toBeNull();
});

test("recent work can continue past a shortfall at the chosen pace", () => {
  const data = fleetExample();
  const middle = data.outlook[1];
  if (!middle) throw new Error("Expected a second forecast interval");
  // The ceiling drops below 6 (the setting) but still carries 5.5 (measured).
  middle.feasibleCeiling = { ...middle.feasibleCeiling, value: 5.75, lower: 5.75, upper: 5.75 };
  data.firstUncoveredAt = middle.startAt;
  show(data);
  const view = within(figure());
  expect(view.getByRole("heading", { level: 1 }).textContent).toBe("2h at current pace");
  expect(figure().textContent).toContain("5.5 jobs/h");
  expect(figure().textContent).toContain("1h at the set pace");
  expect(figure().textContent).toContain(when(2));
  // Keep the measured cutoff in the caption, including for a screen reader.
  // A tick on the image alone cannot tell us when the shortfall evidence ends.
  const caption = figure().querySelector("figcaption");
  const end = caption?.querySelector(
    'time[datetime="' + new Date(observation + 3 * hour).toISOString() + '"]'
  );
  expect(end?.textContent).toBe(when(3));
  expect(end?.closest('[aria-hidden="true"], [hidden], .sr-only')).toBeNull();
  expect(end?.closest("p")?.textContent).toContain(
    "The forecast ends " + when(3) + " with a shortfall. Later coverage is unknown."
  );
});

test("a later range or missing interval cannot extend a confirmed shortfall", () => {
  for (const cause of ["overlap", "gap"]) {
    const data = fleetExample();
    const [first, second] = data.outlook;
    if (!first || !second) throw new Error("Expected the forecast to cross an hour");
    first.feasibleCeiling = { ...first.feasibleCeiling, value: 4, upper: 4, lower: 4 };
    if (cause === "overlap") {
      second.feasibleCeiling = { ...second.feasibleCeiling, value: 5, upper: 7, lower: 4 };
    } else {
      second.startAt += hour / 2;
    }
    const view = show({ ...data, firstConstraint: null, firstUncoveredAt: null });
    // Only the first hour is contiguous and proved. The last, low interval
    // cannot tell us what happened after the first hour.
    const fills = figure().querySelectorAll('rect[class*="fill-warn-amber"]');
    expect(fills).toHaveLength(1);
    expect(fills[0]?.getAttribute("x")).toBe("25");
    expect(fills[0]?.getAttribute("width")).toBe("25");
    expect(figure().textContent).toContain("4 of 5.5 jobs/h");
    expect(figure().textContent).toContain("Projected shortfall through " + when(1));
    expect(figure().textContent).toContain("Later coverage is unknown");
    view.unmount();
  }
});

test("names the first shortfall and the earlier change that work can absorb", () => {
  show(fleetExample());
  const view = within(figure());
  // The primary duration follows measured use. The chosen comparison stays visible.
  expect(view.getByRole("heading", { level: 1 }).textContent).toBe("2h at current pace");
  expect(figure().textContent).toContain("2h at the set pace");
  expect(figure().textContent).toContain("4 of 5.5 jobs/h");
  const text = figure().textContent;
  expect(text).toContain(when(1));
  expect(text).toContain(when(2));
  expect(text).toContain("Claude reaches its reserve");
  expect(text).toContain("7 jobs/h");
  expect(text).toContain("4 of 6 jobs/h");
  expect(text).toContain("2 jobs/h short");
  expect(text).toContain("Claude and Codex");
  expect(text).toContain("1 job/h exempt");
  expect(view.queryByRole("button")).toBeNull();
  expect(figure().querySelector("details,select,input")).toBeNull();
});

test("one clock compares capacity, ceiling, setting and strictly historical use", () => {
  show(fleetExample());
  const view = within(figure());
  expect(view.getByText("Available").nextElementSibling?.textContent).toBe("8");
  expect(view.getByText("Feasible").nextElementSibling?.textContent).toBe("8");
  expect(view.getByText("Pace set").nextElementSibling?.textContent).toBe("6");
  expect(view.getByText("Observed").nextElementSibling?.textContent).toBe("5.5");
  expect(figure().textContent).toContain("Reference jobs per hour");
  expect(figure().textContent).toContain(when(-1));
  const graph = view.getByRole("img");
  expect(graph.querySelectorAll('[data-rate="observedRate"]')).toHaveLength(1);
  expect(graph.querySelectorAll('[data-rate="feasibleCeiling"]')).toHaveLength(4);
  expect(graph.querySelectorAll('[data-rate="effectivePace"]')).toHaveLength(4);
  expect(graph.querySelectorAll('[data-rate="availableRate"]')).toHaveLength(4);
  const boundary = graph.querySelector("[data-as-of]")?.getAttribute("x1");
  if (!boundary) throw new Error("The chart must mark the end of observed use.");
  const historicalLine = graph.querySelector('[data-rate="observedRate"]');
  const continuation = graph.querySelector("[data-constant-use]");
  const height = historicalLine?.getAttribute("y2");
  if (!historicalLine || !height || !continuation) throw new Error("Missing pace comparison");
  expect(historicalLine.getAttribute("x2")).toBe(boundary);
  expect(continuation.getAttribute("x1")).toBe(boundary);
  expect(continuation.getAttribute("x2")).toBe("75");
  expect(continuation.getAttribute("y1")).toBe(height);
  expect(continuation.getAttribute("stroke-dasharray")).toBeTruthy();
  expect(graph.getAttribute("aria-label")).toContain("if current use continues");
  expect(
    view.getByRole("table", { name: "Pace by interval" }).querySelectorAll("tbody tr")
  ).toHaveLength(4);
});

test("names the known subtotal and a missing conversion without inventing the combined result", () => {
  show(incompleteFleet());
  const view = within(figure());
  expect(figure().textContent).toContain("Codex alone");
  expect(figure().textContent).toContain("3 jobs/h");
  expect(figure().textContent).toContain("Claude has no conversion");
  expect(view.getByText("Available").nextElementSibling?.textContent).toBe("Unknown");
  expect(view.getByText("Feasible").nextElementSibling?.textContent).toBe("Unknown");
  expect(view.getByText("Pace set").nextElementSibling?.textContent).toBe("6");
  expect(figure().querySelector('[data-rate="feasibleCeiling"]')).toBeNull();
  expect(figure().textContent).not.toContain("at the set pace");
});

test("a plan without an applied setting cannot establish duration", () => {
  show(planOnly());
  expect(figure().textContent).toContain("No verified pace setting");
  expect(figure().querySelector('[data-rate="effectivePace"]')).toBeNull();
  expect(figure().querySelector('[data-rate="observedRate"]')).toBeNull();
});

test("unknown exempt work affects feasibility independently of the available rate", () => {
  show(unknownExemption());
  expect(figure().textContent).toContain("Exempt work is unknown");
  expect(within(figure()).getByText("Available").nextElementSibling?.textContent).toBe("8");
  expect(figure().querySelector('[data-rate="feasibleCeiling"]')).toBeNull();
});

test("a missing middle interval prevents a continuous duration claim", () => {
  const data = fleetExample();
  data.outlook.splice(1, 1);
  show({ ...data, firstConstraint: null });
  expect(figure().textContent).toContain("Coverage is unknown");
  expect(figure().textContent).not.toContain("2h at the set pace");
  expect(figure().querySelectorAll('[data-rate="feasibleCeiling"]')).toHaveLength(3);
});

test("a range remains visible and a null event never promises unlimited time", () => {
  const data = currentFleet();
  data.outlook[0].feasibleCeiling.lower = 7;
  data.outlook[0].feasibleCeiling.upper = 9;
  show(data);
  expect(figure().textContent).toContain("7–9");
  expect(figure().querySelector("[data-range]")).not.toBeNull();
  expect(figure().textContent).toContain("Forecast ends");
});

test("zero set means stopped, distinct from no direction or a missing observation", () => {
  const data = currentFleet();
  Object.assign(data.outlook[0].effectivePace, { lower: 0, value: 0, upper: 0 });
  show(data);
  expect(within(figure()).getByText("Pace set").nextElementSibling?.textContent).toBe("0");
  expect(figure().textContent).toContain("Pace is set to zero");
  expect(figure().textContent).not.toContain("No verified pace setting");
});

test("the current estimate expires at its half-open boundary", () => {
  show(currentFleet(), observation + hour);
  expect(chart()).toBeNull();
});

test("an unknown version leaves the native comparison intact", () => {
  show({ ...fleetExample(), version: 2 });
  expect(chart()).toBeNull();
  expect(screen.getByRole("region", { name: "Work outlook" })).toBeDefined();
});

test("places the reading, first change and first shortfall on the same clock as the lines", () => {
  show(fleetExample());
  const ticks = [...figure().querySelectorAll<HTMLTimeElement>("[data-time-axis] time")];
  expect(ticks.map((t) => [Date.parse(t.dateTime), t.style.left])).toEqual(
    [-1, 0, 1, 2, 3].map((offset, i) => [observation + offset * hour, i * 25 + "%"])
  );
  expect(figure().textContent).toContain(when(0));
});

// mt#6931. Moving the clock into the next projection used to drop the entire chart.
test("the second interval keeps its shortfall and the original observation boundary", () => {
  const fleetPace = fleetExample();
  const plan = checkPaceRead({ ...fixtures.noplan.read, assembledAt: observation, fleetPace });
  const view = (now: number) => <ConductorOutlook executive now={now} pools={[]} plan={plan} />;
  const { rerender } = render(view(observation));
  const boundary = () => figure().querySelector("[data-as-of]")?.getAttribute("x1");
  const before = boundary();
  if (!before) throw new Error("The original observation boundary is missing.");
  rerender(view(observation + hour));
  expect(within(figure()).getByText("Feasible").nextElementSibling?.textContent).toBe("7");
  expect(figure().textContent).toContain("1h at the set pace");
  expect(figure().textContent).toContain("Projected");
  expect(figure().textContent).toContain(when(2));
  expect(boundary()).toBe(before);
  const observed = figure().querySelectorAll('[data-rate="observedRate"]');
  expect(observed).toHaveLength(1);
  expect(observed[0]?.getAttribute("x2")).toBe(before);
  rerender(view(observation + 2.5 * hour));
  expect(figure().textContent).toContain("4 of 6 jobs/h");
  expect(figure().textContent).toContain("2 jobs/h short");
  expect(figure().textContent).not.toMatch(/renewed|refilled|confirmed reset/i);
  rerender(view(observation + 3 * hour));
  expect(chart()).toBeNull();
});

test("a clock advance never bridges a missing projection", () => {
  const data = fleetExample();
  data.outlook.splice(1, 1);
  show({ ...data, firstConstraint: null }, observation + 2 * hour);
  expect(chart()).toBeNull();
});
