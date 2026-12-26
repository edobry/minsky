import { afterEach, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import { resetExample } from "../lib/conductor-reset.fixtures";
import { CodexResetOutlook } from "./CodexResetOutlook";

afterEach(cleanup);
const now = Date.parse("2026-12-25T12:00:00Z");
const hour = 3_600_000;
const announcement = resetExample(now);
const region = () => screen.getByRole("region", { name: "Codex reset" });

test("separates extra room before the announcement from the pace actually in use", () => {
  render(<CodexResetOutlook view={announcement} now={now} />);
  expect(region().textContent).toContain("Due by");
  expect(region().textContent).toContain("Awaiting account confirmation");
  expect(region().textContent).toContain("9% of the Codex week");
  expect(region().textContent).toContain("In use Normal");
  expect(region().textContent).toContain("Recommended Faster");
  expect(region().textContent).toContain(announcement.reason);
  expect(region().querySelector("details")?.open).toBe(false);
  expect(screen.getByRole("link", { name: /@thsottiaux/ }).getAttribute("href")).toBe(
    announcement.sourceUrl
  );
});
test("a recommendation is never evidence that a pace was applied", () => {
  render(<CodexResetOutlook view={{ ...announcement, applied: null }} now={now} />);
  expect(region().textContent).toContain("In use Unconfirmed");
  expect(region().textContent).not.toContain("In use Faster");
});
test("a passed window without local confirmation cannot renew or extend the budget", () => {
  render(<CodexResetOutlook view={announcement} now={now + 2 * hour} />);
  expect(region().textContent).toContain("Reset unconfirmed");
  expect(region().textContent).not.toContain("9% of the Codex week");
  expect(region().textContent).not.toContain("Faster");
});
test("a confirmed refill retires the old budget without a prediction", () => {
  render(
    <CodexResetOutlook
      view={{
        ...announcement,
        confirmation: "observed",
        status: "confirmed",
      }}
      now={now}
    />
  );
  expect(region().textContent).toContain("Reset confirmed");
  expect(region().textContent).not.toContain("9% of the Codex week");
  expect(region().textContent).not.toContain("Expected");
});

test("a public confirmation cannot confirm the account", () => {
  render(<CodexResetOutlook view={{ ...announcement, status: "confirmed" }} now={now} />);
  expect(region().textContent).toContain("Account reset unconfirmed");
  expect(region().textContent).not.toContain("9% of the Codex week");
});
test("expiry removes extra room even before the public deadline", () => {
  render(<CodexResetOutlook view={announcement} now={now + hour} />);
  expect(region().textContent).not.toContain("9% of the Codex week");
  expect(region().textContent).not.toContain("Faster");
});
test("no announcement leaves no panel", () => {
  render(<CodexResetOutlook view={{ ...announcement, status: "none" }} now={now} />);
  expect(screen.queryByRole("region", { name: "Codex reset" })).toBeNull();
});
test("uncertain timing cannot authorize additional work", () => {
  render(
    <CodexResetOutlook view={{ ...announcement, status: "uncertain", deadline: null }} now={now} />
  );
  expect(region().textContent).toContain("No stated deadline");
  expect(region().textContent).not.toContain("9% of the Codex week");
});

test("the hourly target includes ordinary use and can be compared to recent use", () => {
  render(<CodexResetOutlook view={announcement} now={now} />);
  const details = region().querySelector("details")?.textContent;
  expect(details).toContain("Total target · 4 weekly points per hour");
  expect(details).toContain("Recent use · 2 weekly points per hour");
});
test("an account that has refilled shows the confirmed pace alongside the recommendation", () => {
  render(
    <CodexResetOutlook
      view={{
        ...announcement,
        status: "confirmed",
        confirmation: "observed",
        recommended: "normal",
        applied: "elevated",
      }}
      now={now}
    />
  );
  expect(region().textContent).toContain("In use Faster");
  expect(region().textContent).toContain("Recommended Normal");
  expect(region().textContent).not.toContain("9% of the Codex week");
});

test("unattributed hints do not become announcements", () => {
  render(
    <CodexResetOutlook view={{ ...announcement, announcedAt: null, sourceUrl: null }} now={now} />
  );
  expect(screen.queryByRole("region", { name: "Codex reset" })).toBeNull();
});
