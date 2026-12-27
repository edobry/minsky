import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { ConductorTrial } from "./ConductorTrial";

const CORE = "core";
const WEB = "web";
afterEach(cleanup);

function enter(name: string, value: number) {
  fireEvent.change(screen.getByRole("spinbutton", { name }), { target: { value: String(value) } });
}

test("compares all policies without saving and explains a blocked area lending its slot", () => {
  render(<ConductorTrial order={[CORE, WEB]} />);
  fireEvent.click(screen.getByText("Compare schedules"));
  enter("Worker slots", 1);
  const ranked = within(screen.getByRole("region", { name: "Strict rank" }));
  expect(ranked.getByText("core starts now")).toBeDefined();
  expect(screen.getByRole("region", { name: "Equal time" })).toBeDefined();
  expect(screen.getByRole("region", { name: "Weighted time" })).toBeDefined();
  fireEvent.click(screen.getByText("Edit assumptions"));
  enter("core ready after", 5);
  expect(ranked.getByText("web starts now")).toBeDefined();
  expect(ranked.getByText(/Dependency.*20 min/)).toBeDefined();
  expect(screen.getByText(/Only supervisors start work/)).toBeDefined();
});

test("keeps assumptions attached to the area across rank changes", () => {
  const { rerender } = render(<ConductorTrial order={[CORE, WEB]} />);
  fireEvent.click(screen.getByText("Compare schedules"));
  fireEvent.click(screen.getByText("Edit assumptions"));
  enter("core requests", 1000000);
  expect(
    screen.getByRole("spinbutton", { name: "core requests" }).getAttribute("aria-invalid")
  ).toBe("true");
  enter("core requests", 3);
  enter("core weight", 0);
  expect(screen.getByRole("spinbutton", { name: "core weight" }).getAttribute("aria-invalid")).toBe(
    "true"
  );
  enter("core weight", 3);
  rerender(<ConductorTrial order={[WEB, CORE]} />);
  expect((screen.getByRole("spinbutton", { name: "core weight" }) as HTMLInputElement).value).toBe(
    "3"
  );
  expect((screen.getByRole("spinbutton", { name: "web weight" }) as HTMLInputElement).value).toBe(
    "1"
  );
});
