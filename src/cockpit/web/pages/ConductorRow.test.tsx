import { afterEach, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { WorkLane } from "@minsky/shared/work-outlook";
import { ConductorRow } from "./ConductorRow";

afterEach(cleanup);

test.each([
  [10 / 3, "3.33 jobs/h"],
  [5, "5 jobs/h"],
])("a rate of %s reads as %s", (jobsPerHour, text) => {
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
