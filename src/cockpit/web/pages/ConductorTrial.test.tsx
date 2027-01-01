import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { ConductorTrial } from "./ConductorTrial";

const STRICT = "Strict rank";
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
  const ranked = within(screen.getByRole("region", { name: STRICT }));
  expect(ranked.getByText("core starts now")).toBeDefined();
  expect(screen.getByRole("region", { name: "Equal time" })).toBeDefined();
  expect(screen.getByRole("region", { name: "Weighted time" })).toBeDefined();
  fireEvent.click(screen.getByText("Edit assumptions"));
  enter("core ready after", 5);
  expect(ranked.getByText("web starts now")).toBeDefined();
  expect(ranked.getByText(/Dependency.*20 min/)).toBeDefined();
  expect(screen.getByText(/Only supervisors start work/)).toBeDefined();
});

test("separates existing work from new starts throughout a global hold", () => {
  render(<ConductorTrial order={[CORE]} />);
  fireEvent.click(screen.getByText("Compare schedules"));
  fireEvent.click(screen.getByText("Edit assumptions"));
  enter("Hold (min)", 60);
  enter("core running time left", 20);
  const ranked = within(screen.getByRole("region", { name: STRICT }));
  expect(ranked.getByText("Global hold · no start")).toBeDefined();
  expect(ranked.getByText("20 min already running · 0 min from new starts")).toBeDefined();
  const brief = screen.getByLabelText("Copy supervisor brief") as HTMLTextAreaElement;
  expect(brief.value).toContain("20 min already running · 0 min from new starts");
});

test("keeps a pinned model waiting for its own budget and shows the binding limit", () => {
  render(<ConductorTrial order={[CORE, WEB]} />);
  fireEvent.click(screen.getByText("Compare schedules"));
  fireEvent.click(screen.getByText("Edit assumptions"));
  fireEvent.change(screen.getByRole("textbox", { name: "core pinned model" }), {
    target: { value: "Sol" },
  });
  const ranked = within(screen.getByRole("region", { name: STRICT }));
  expect(ranked.getByText("Model reading missing or stale · no start")).toBeDefined();
  fireEvent.click(screen.getByRole("checkbox", { name: "Codex / Sol reading missing or stale" }));
  enter("Codex / Sol five-hour", 2);
  expect(ranked.getByText("Model weekly limit · no start")).toBeDefined();
  expect(ranked.getByText("web starts now")).toBeDefined();
  const brief = screen.getByLabelText("Copy supervisor brief") as HTMLTextAreaElement;
  expect(brief.value).toContain("Codex / Sol · five-hour 2, weekly 0");
  expect(brief.value).toContain("core · Codex / Sol");
  enter("Codex / Sol weekly", 1);
  expect(ranked.getByText("core, web start now")).toBeDefined();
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
