import { afterEach, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import { resetExample } from "../lib/conductor-reset.fixtures";
import { CodexResetOutlook } from "./CodexResetOutlook";

afterEach(cleanup);
const now = Date.parse("2026-12-25T12:00:00Z");
const hour = 3_600_000;
// These cases exercise the explicit deadline. Older notices have a separate neutral-label test.
const announcement = { ...resetExample(now), bound: "by" as const };
const region = () => screen.getByRole("region", { name: "Codex reset" });

test("separates extra room before the announcement from the pace actually in use", () => {
  render(<CodexResetOutlook view={announcement} now={now} />);
  expect(region().textContent).toContain("Due by");
  expect(region().textContent).toContain("Awaiting account confirmation");
  expect(region().textContent).toContain("Up to 9% of the Codex week");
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

test("the announcement and recommendation remain visible without an approved work budget", () => {
  render(
    <CodexResetOutlook
      view={{ ...announcement, usablePoints: null, expiresAt: null, applied: null }}
      now={now}
    />
  );
  expect(region().textContent).toContain("Due by");
  // The weekly balance is still known. Only the spare amount for extra work is unknown.
  expect(region().textContent).toContain("No estimate for extra work");
  expect(region().textContent).toContain("In use Unconfirmed");
  expect(region().textContent).toContain("Recommended Faster");
  expect(region().textContent).toContain("Total target · 4 weekly points per hour");
});

test("slower work is distinct from a recommendation to slow down", () => {
  const reduced = { ...announcement, recommended: "reduced" as const };
  const { rerender } = render(<CodexResetOutlook view={reduced} now={now} />);
  expect(region().textContent).toContain("Recommended Slower");
  expect(region().textContent).toContain("In use Normal");
  rerender(<CodexResetOutlook view={{ ...reduced, applied: "reduced" }} now={now} />);
  expect(region().textContent).toContain("In use Slower");
});

const lane = {
  route: "codex",
  state: "available",
  kind: "runs-out",
  until: now + hour,
  resetAt: now + 12 * hour,
  durationMinutes: 10080,
} as const;
test("shows the gap between measured Codex exhaustion and the announced deadline", () => {
  render(<CodexResetOutlook view={announcement} now={now} lane={lane} />);
  // A deadline permits an earlier refill. An exact appointment has different wording.
  expect(region().textContent).toContain("May run out 1h before the reset deadline");
  expect(region().textContent).not.toContain("Runs out 1h before");
});
test("distinguishes the scheduled instant from a deadline", () => {
  render(<CodexResetOutlook view={{ ...announcement, bound: "at" }} now={now} lane={lane} />);
  expect(region().textContent).toContain("May run out 1h before the scheduled reset");
  expect(region().textContent).toContain("Scheduled for");
  expect(region().textContent).not.toContain("deadline");
});
test("sufficient current room through the deadline is distinct from an observed refill", () => {
  render(
    <CodexResetOutlook view={announcement} now={now} lane={{ ...lane, until: now + 4 * hour }} />
  );
  expect(region().textContent).toContain("Should last through the reset deadline");
  expect(region().textContent).toContain("Awaiting account confirmation");
});
test("a normal renewal before the announced reset cannot establish coverage beyond it", () => {
  render(
    <CodexResetOutlook
      view={announcement}
      now={now}
      lane={{ ...lane, kind: "on-pace", resetAt: lane.until }}
    />
  );
  expect(region().textContent).not.toContain("Should last through");
  expect(region().textContent).not.toMatch(/runs out|May run out|Recheck the 5h limit/);
});

test("an uncertain notice keeps its explicit announced time without authorizing extra room", () => {
  render(
    <CodexResetOutlook view={{ ...announcement, status: "uncertain" }} now={now} lane={lane} />
  );
  expect(region().textContent).toContain("Announced deadline");
  expect(region().textContent).toContain("Timing unconfirmed");
  expect(region().textContent).not.toContain("9% of the Codex week");
  expect(region().textContent).not.toContain("Should last through");
});

test("unknown account confirmation cannot advertise positive extra room", () => {
  render(<CodexResetOutlook view={{ ...announcement, confirmation: "unknown" }} now={now} />);
  expect(region().textContent).toContain("No estimate for extra work");
  expect(region().textContent).not.toContain("9% of the Codex week");
});
test("an expired budget keeps the last applied pace separate from expired advice", () => {
  render(<CodexResetOutlook view={{ ...announcement, applied: "reduced" }} now={now + hour} />);
  expect(region().textContent).toContain("Last confirmed pace · Slower");
  expect(region().textContent).not.toContain("Faster");
});
test("usable room rounds down without understating a measured rate", () => {
  render(
    <CodexResetOutlook
      view={{ ...announcement, usablePoints: 0.16, recentPointsPerHour: 0.16 }}
      now={now}
    />
  );
  expect(region().textContent).toContain("Up to 0.1% of the Codex week");
  expect(region().textContent).toContain("Recent use · 0.2");
});

const uncertain = {
  ...announcement,
  status: "uncertain",
  recommended: "normal",
  applied: "reduced",
} as const;
const receipt = { ...uncertain, appliedAt: now - hour / 2, appliedMinutesPerHour: 25 };
test("uncertain timing keeps both paces visible on older responses without inventing receipt details", () => {
  render(<CodexResetOutlook view={uncertain} now={now} lane={lane} />);
  for (const label of ["In use Slower", "Recommended Normal"]) {
    expect(screen.getByText((_, el) => el?.textContent === label).closest("details")).toBeNull();
  }
  expect(region().textContent).not.toMatch(
    /Instruction issued|min\/hour|before the announced reset|May run out|Recheck the 5h limit|9% of/
  );
});
test("shows the actual hourly instruction and issue time independently of the recommendation", () => {
  const { rerender } = render(<CodexResetOutlook view={receipt} now={now} />);
  const issued = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(receipt.appliedAt);
  expect(region().textContent).toContain("25 min/hour for background work");
  expect(region().textContent).toContain("Instruction issued " + issued);
  rerender(<CodexResetOutlook view={receipt} now={receipt.expiresAt} />);
  expect(region().textContent).toContain("Last confirmed pace · Slower");
  expect(region().textContent).not.toMatch(/min\/hour|Recommended Normal/);
});
test("unmatched or future evidence cannot assert a current hourly allowance", () => {
  const { rerender } = render(<CodexResetOutlook view={receipt} now={now} />);
  for (const patch of [
    { applied: null },
    { applied: "normal" as const },
    { appliedAt: null },
    { appliedAt: now + 1 },
  ]) {
    rerender(<CodexResetOutlook view={{ ...receipt, ...patch }} now={now} />);
    expect(region().textContent).not.toContain("min/hour");
  }
  expect(region().textContent).toContain("In use Unconfirmed");
});

test("only instructions between announcement and assessment can supply an hourly allowance", () => {
  const { rerender } = render(<CodexResetOutlook view={receipt} now={now} />);
  for (const appliedAt of [receipt.announcedAt - 1, receipt.asOf + 1]) {
    rerender(<CodexResetOutlook view={{ ...receipt, appliedAt }} now={now + 2} />);
    expect(region().textContent).toContain("In use Unconfirmed");
    expect(region().textContent).not.toMatch(/Instruction issued|min\/hour/);
  }
});
test("observed resets retain their summary when the allowance expires or its deadline passes", () => {
  const observed = { ...receipt, confirmation: "observed", status: "confirmed" } as const;
  const { rerender } = render(<CodexResetOutlook view={observed} now={now} />);
  expect(region().textContent).toContain("25 min/hour");
  for (const expired of [{ expiresAt: now }, { deadline: now }]) {
    rerender(<CodexResetOutlook view={{ ...observed, ...expired }} now={now} />);
    expect(region().textContent).toContain("Reset confirmed on this account");
    expect(region().textContent).toContain("Recommended Normal");
    expect(region().textContent).not.toContain("min/hour");
  }
});

test("keeps the source, deadline and both paces in view without repeating the timing caveat", () => {
  const reason = "Reset timing is unconfirmed.";
  render(<CodexResetOutlook view={{ ...receipt, reason }} now={now} />);
  expect(screen.getByText(/Timing unconfirmed/).closest("details")).toBeNull();
  expect(screen.getByRole("link", { name: "@thsottiaux" }).closest("details")).toBeNull();
  expect(screen.getByText(reason).closest("details")).not.toBeNull();
  expect(screen.getByText(/25 min\/hour/).closest("details")).toBeNull();
});
