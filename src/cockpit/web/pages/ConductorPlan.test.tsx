import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen, within } from "@testing-library/react";
import { ConductorPlan } from "./ConductorPlan";
import type { PlanReading } from "../lib/conductor-plan";
import {
  fixtures,
  unknownFieldsFixture,
  type FixtureName,
} from "../lib/conductor-plan.states.fixtures";

afterEach(cleanup);

const NAMES = Object.keys(fixtures) as FixtureName[];
const NO_CHECK = "The page does not check who is running.";

function show(name: FixtureName) {
  const { now, read } = fixtures[name];
  render(
    <ConductorPlan reading={{ state: "read", read }} loading={false} nowMs={now} timeZone="UTC" />
  );
  return screen.getByRole("region", { name: "The plan" });
}
/** The text of a row, found by its label. */
function row(plan: HTMLElement, label: string): HTMLElement {
  const term = within(plan)
    .getAllByRole("term")
    .find((item) => item.textContent === label);
  const definition = term?.nextElementSibling;
  if (!(definition instanceof HTMLElement)) throw new Error(`no ${label} row`);
  return definition;
}
const verdict = () => screen.getAllByRole("heading", { level: 2 })[0]!.textContent;

describe("the plan view, one reading per state", () => {
  test("on plan with a planned run-out tonight", () => {
    const plan = show("tonight");
    // The forecast names its reset assumption and the target time inside the range.
    expect(verdict()).toBe(
      "On plan. Fable runs out Thursday between 12:10 AM and 12:30 AM if no reset is used."
    );
    expect(
      within(plan).getByText(
        /^The plan sets that for Thu 12:30 AM, inside these times\. With the reset, the week is used up/
      )
    ).toBeDefined();
    expect(row(plan, "You").textContent).toBe("Nothing needs you.");
    expect(row(plan, "Plan").textContent).toContain("Fable first: Fable's week is used up first");
    expect(row(plan, "Pace").textContent).toContain("15% of its week an hour over the last hour");
    expect(row(plan, "Reset").textContent).toContain("Not yet: wait until Fable is 100% used");
    expect(row(plan, "Working").textContent).toContain("North, East, South. Resting: West.");
    expect(within(plan).getByText("Usage read 11:40 PM")).toBeDefined();
    expect(plan.dataset.tone).toBe("calm");
  });

  test("the reset is due now: the one thing to do, with one link", () => {
    const plan = show("resetnow");
    const you = row(plan, "You");
    expect(you.textContent).toContain("Use the reset now.");
    const links = within(you).getAllByRole("link");
    expect(links).toHaveLength(1);
    expect(links[0]?.textContent).toBe("Where to do it");
    // Updating test expectation (mt#6361): the address the read gives, not one the page makes
    // from the ask's id. It was "/ask/ask%23103".
    expect(links[0]?.getAttribute("href")).toBe(
      "https://cockpit.example.test/ask/00000000-0000-4000-8000-000000000103"
    );
    expect(you.dataset.need).toBe("true");
    expect(row(plan, "Reset").textContent).toContain("1 left, valid until Mar 9. Now.");
    // Needing the principal colours the You line, not the verdict.
    expect(plan.dataset.tone).toBe("calm");
  });

  test("the morning after a used reset", () => {
    const plan = show("after");
    // Updating test expectation: a forecast time is now said as the range the read gave, not "about" its middle.
    expect(verdict()).toBe("On plan. The week is used up today between 11:55 AM and 1:00 PM.");
    expect(row(plan, "Reset").textContent).toContain("None left. Used today at 12:24 AM.");
    expect(row(plan, "You").dataset.need).toBeUndefined();
    const picture = within(plan).getByRole("img", { name: /The shared week/ });
    expect(within(picture).getByText("reset used")).toBeDefined();
    expect(within(picture).getByText("week used up")).toBeDefined();
  });

  test("behind plan", () => {
    const plan = show("behind");
    expect(verdict()).toBe(
      "Behind plan. At this pace about 66% of the week is used when it renews; the plan is 85%."
    );
    // Updating test expectation: the day's share and what was used now each carry their unit.
    expect(row(plan, "Pace").textContent).toContain(
      "4% of the week used, of today's share of 15% of the week: limit for today 45%, now 34%."
    );
    expect(row(plan, "Plan").textContent).toContain("15% kept for your own use");
    const picture = within(plan).getByRole("img", { name: /The shared week/ });
    expect(within(picture).getByText("kept for your own use")).toBeDefined();
    expect(plan.dataset.tone).toBe("calm");
  });

  test("paused by the 5-hour window", () => {
    const plan = show("paused");
    expect(verdict()).toBe("Paused until 4:10 PM.");
    expect(row(plan, "You").textContent).toBe("Nothing needs you.");
    expect(row(plan, "Pace").textContent).toContain("between 10:30 PM and 11:30 PM");
  });

  test("an old reading", () => {
    const plan = show("stale");
    expect(verdict()).toBe("Can't tell since 10:05 AM.");
    expect(within(plan).getByText("Usage last read 10:05 AM")).toBeDefined();
    expect(plan.dataset.tone).toBe("cant-tell");
    expect(row(plan, "Pace").textContent).toContain("Unknown since 10:05 AM");
    const levels = within(plan).getByRole("list", { name: "Levels" });
    expect(levels.textContent).toContain("33% used at 10:05 AM · now unknown · renews Tue 2:00 AM");
    expect(levels.textContent).toContain("unknown: the last reading is too old");
  });

  test("no plan", () => {
    const plan = show("noplan");
    expect(verdict()).toBe("No plan set.");
    const you = row(plan, "You");
    // Even without a named question, the row routes the reader to Open questions.
    expect(you.textContent).toContain("Choose a weekly budget for Claude.");
    expect(within(you).getByText("No direct link to this question was provided.")).toBeDefined();
    expect(within(you).getByRole("link", { name: "Open questions" }).getAttribute("href")).toBe(
      "/asks"
    );
    expect(you.dataset.need).toBe("true");
    expect(row(plan, "Working").textContent).toBe(`No plan says who works.${NO_CHECK}`);
  });
});

describe("the plan view in every state", () => {
  test.each(NAMES)(
    "%s: an action appears before the assumptions and routine advice stays inside them",
    (name) => {
      const plan = show(name);
      const terms = within(plan)
        .getAllByRole("term")
        .map((item) => item.textContent);
      expect(terms).toEqual(["You", "Plan", "Pace", "Reset", "Working"]);
      const action = row(plan, "You");
      const details = screen.getByText("Forecast assumptions and history").closest("details");
      expect(details?.open).toBe(false);
      expect(details?.contains(action)).toBe(action.dataset.need !== "true");
      expect(details?.contains(row(plan, "Pace"))).toBe(true);
    }
  );

  test.each(NAMES)(
    "%s: three levels, the plans so far, and no claim to have seen a chat",
    (name) => {
      const plan = show(name);
      const levels = within(within(plan).getByRole("list", { name: "Levels" })).getAllByRole(
        "listitem"
      );
      expect(levels.map((item) => item.firstElementChild?.textContent)).toEqual([
        "Shared week",
        "Fable's week",
        "5-hour window",
      ]);
      expect(within(plan).getByRole("region", { name: "Plans so far" }).textContent).toContain(
        "you, "
      );
      expect(row(plan, "Working").textContent).toContain(NO_CHECK);
      expect(plan.textContent).not.toMatch(/is running now|are running|is working now/);
    }
  );

  test.each(NAMES)("%s: the picture has at most three labels, written on it", (name) => {
    const plan = show(name);
    const picture = within(plan).getByRole("img", { name: /The shared week/ });
    const labels = picture.querySelectorAll("[data-plan-label]");
    expect(labels.length).toBeGreaterThan(0);
    expect(labels.length).toBeLessThanOrEqual(3);
  });
});

describe("unknown is shown as unknown", () => {
  test("a field the read could not fill says unknown with the reason, and no 0", () => {
    const { now, read } = unknownFieldsFixture;
    render(
      <ConductorPlan reading={{ state: "read", read }} loading={false} nowMs={now} timeZone="UTC" />
    );
    const plan = screen.getByRole("region", { name: "The plan" });
    // Updating test expectation: the day's share and what was used now each carry their unit.
    expect(row(plan, "Pace").textContent).toContain(
      "Used of today's share of 15% of the week: unknown: no readings today."
    );
    expect(row(plan, "Pace").textContent).not.toMatch(/\b0 of today/);
    expect(row(plan, "Reset").textContent).toContain("Left: unknown: not recorded.");
  });

  test("a reading that could not be taken is can't tell with its reason, in every part", () => {
    const reading: PlanReading = { state: "cant-tell", reason: "missing-route", detail: null };
    render(<ConductorPlan reading={reading} loading={false} nowMs={0} timeZone="UTC" />);
    const plan = screen.getByRole("region", { name: "The plan" });
    expect(verdict()).toBe("Can't tell.");
    expect(plan.dataset.tone).toBe("cant-tell");
    expect(
      within(plan).getByText(
        "The plan can't be read: this cockpit doesn't offer the plan read yet. The page asks again by itself."
      )
    ).toBeDefined();
    expect(row(plan, "You").textContent).toBe("Can't tell whether anything needs you.");
    for (const label of ["Plan", "Pace", "Reset", "Working"]) {
      expect(row(plan, label).textContent).toBe("Unknown: the plan can't be read.");
    }
    expect(within(plan).queryByRole("img")).toBeNull();
    // Name the missing chart and retain the exact cause for unavailable plan data.
    expect(
      within(plan).getByText("Chart unavailable because the plan can't be read.")
    ).toBeDefined();
    expect(plan.textContent).not.toMatch(/\b0%/);
  });

  test("while the first reading is on its way, the view says so", () => {
    render(<ConductorPlan reading={null} loading nowMs={0} timeZone="UTC" />);
    expect(screen.getByText("Reading the plan…")).toBeDefined();
    expect(screen.queryByRole("heading", { level: 2, name: /.+/ })).toBeNull();
  });
});
