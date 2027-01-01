import { afterEach, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { WorkLane } from "@minsky/shared/work-outlook";
import { readFleetPace } from "../lib/conductor-fleet";
import { incompleteFleet, observation } from "../lib/conductor-fleet.fixtures";
import { ConductorExecutive } from "./ConductorExecutive";
import { ConductorRow } from "./ConductorRow";

afterEach(cleanup);

// Keep a small positive contribution distinct from a measured zero, as in the chart subtotal.
const examples: [number, string][] = [
  [0, "0 jobs/h"],
  [0.004, "<0.01 jobs/h"],
  [0.008, "<0.01 jobs/h"],
  [0.01, "0.01 jobs/h"],
  [0.5, "0.5 jobs/h"],
  [0.996, "1 job/h"],
  [1, "1 job/h"],
  [1.004, "1 job/h"],
  [1.01, "1.01 jobs/h"],
  [10 / 3, "3.33 jobs/h"],
  [5, "5 jobs/h"],
];

test.each(examples)("a rate of %s reads as %s", (jobsPerHour, text) => {
  const lane: WorkLane = {
    route: "claude",
    state: "unknown",
    until: null,
    kind: "unknown",
    durationMinutes: null,
    resetAt: null,
  };
  render(
    <MemoryRouter>
      <table>
        <tbody>
          <ConductorRow
            item={{ entry: { route: "claude", rows: [] }, lane, name: "Claude", label: "Claude" }}
            now={0}
            read={null}
            jobsPerHour={jobsPerHour}
            outside={false}
          />
        </tbody>
      </table>
    </MemoryRouter>
  );
  expect(screen.getByText(text)).toBeDefined();
});

test.each(examples)("the sole priced provider and its subtotal agree at %s", (value, label) => {
  const data = incompleteFleet();
  const interval = data.outlook[0];
  const codex = interval?.sources.find((s) => s.route === "codex");
  if (!interval || !codex?.availableRate) throw new Error("Missing test rate");
  const rate = { ...codex.availableRate, value, lower: value, upper: value };
  interval.coverage.knownSubtotal = rate;
  codex.availableRate = rate;
  codex.residualRate = rate;

  const items = (["claude", "codex"] as const).map((route) => {
    const name = route === "claude" ? "Claude" : "Codex";
    const lane: WorkLane = {
      route,
      state: "unknown",
      until: null,
      kind: "unknown",
      durationMinutes: null,
      resetAt: null,
    };
    return { entry: { route, rows: [] }, lane, name, label: name };
  });
  render(
    <MemoryRouter>
      <ConductorExecutive
        items={items}
        now={observation}
        read={null}
        fleet={readFleetPace(data, observation)}
      />
    </MemoryRouter>
  );
  expect(screen.getByRole("figure").textContent).toContain(`Codex alone · ${label}.`);
  expect(screen.getByRole("row", { name: "Codex" }).textContent).toContain(label);
  expect(screen.getByRole("row", { name: "Claude" }).textContent).not.toMatch(/jobs?\/h/);
});
