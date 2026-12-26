import { afterEach, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import { resetExample } from "../lib/conductor-reset.fixtures";
import { CodexResetOutlook } from "./CodexResetOutlook";

afterEach(cleanup);
const now = Date.parse("2026-12-25T12:00:00Z");
const hour = 3_600_000;
const forecast = resetExample(now);
const region = () => screen.getByRole("region", { name: "Codex reset" });

test("separates extra room before the forecast from the pace actually in use", () => {
  render(<CodexResetOutlook view={forecast} now={now} />);
  expect(region().textContent).toContain("Due by");
  expect(region().textContent).toContain("Expected public confirmation");
  expect(region().textContent).toContain("9% of the Codex week");
  expect(region().textContent).toContain("In use Normal");
  expect(region().textContent).toContain("Recommended Faster");
  expect(region().textContent).toContain(forecast.reason);
  expect(region().querySelector("details")?.open).toBe(false);
  expect(region().querySelector("details")?.textContent).toContain("7 past announcements");
});
test("a recommendation is never evidence that a pace was applied", () => {
  render(<CodexResetOutlook view={{ ...forecast, applied: null }} now={now} />);
  expect(region().textContent).toContain("In use Unconfirmed");
  expect(region().textContent).not.toContain("In use Faster");
});
test("a passed window without local confirmation cannot renew or extend the budget", () => {
  render(<CodexResetOutlook view={forecast} now={now + 2 * hour} />);
  expect(region().textContent).toContain("Reset unconfirmed");
  expect(region().textContent).not.toContain("9% of the Codex week");
  expect(region().textContent).not.toContain("Faster");
});
test("a confirmed refill retires the old budget and exposes measured gains", () => {
  render(
    <CodexResetOutlook
      view={{
        ...forecast,
        confirmation: "observed",
        status: "confirmed",
        gains: { extraPointsLow: 2, extraPointsHigh: 4 },
      }}
      now={now}
    />
  );
  expect(region().textContent).toContain("Reset confirmed");
  expect(region().textContent).not.toContain("9% of the Codex week");
  expect(region().textContent).toContain("2–4 weekly points");
});

test("a public confirmation cannot confirm the account", () => {
  render(<CodexResetOutlook view={{ ...forecast, status: "confirmed" }} now={now} />);
  expect(region().textContent).toContain("Account reset unconfirmed");
  expect(region().textContent).not.toContain("9% of the Codex week");
});
test("expiry removes extra room even before the public deadline", () => {
  render(<CodexResetOutlook view={forecast} now={now + hour} />);
  expect(region().textContent).not.toContain("9% of the Codex week");
  expect(region().textContent).not.toContain("Faster");
});
test("no announcement leaves no panel", () => {
  render(<CodexResetOutlook view={{ ...forecast, status: "none" }} now={now} />);
  expect(screen.queryByRole("region", { name: "Codex reset" })).toBeNull();
});
test("uncertain timing cannot authorize additional work", () => {
  render(
    <CodexResetOutlook
      view={{ ...forecast, status: "uncertain", forecast: null, deadline: null }}
      now={now}
    />
  );
  expect(region().textContent).toContain("Timing uncertain");
  expect(region().textContent).not.toContain("9% of the Codex week");
});
