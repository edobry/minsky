import type { ReactElement } from "react";
import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render as renderBare, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { ConductorOutlook } from "./ConductorOutlook";
import { ConductorPage } from "./ConductorPage";
import { renderPage } from "./conductor-page.fixtures";
import { fetchCodexReading, type ReadingResult } from "../lib/conductor-claude";
import { assessmentOf } from "../lib/conductor-reading.fixtures";
import { fixtures } from "../lib/conductor-plan.states.fixtures";
import { resetExample } from "../lib/conductor-reset.fixtures";

// The provider name links to the detail view, so every render needs a router.
const render = (ui: ReactElement) => renderBare(ui, { wrapper: MemoryRouter });
afterEach(cleanup);

const now = Date.parse("2026-12-31T17:40:00Z");
const midnightPacific = Date.parse("2027-01-01T08:00:00Z");
const renewal = Date.parse("2027-01-06T01:56:05Z");
const sourceUrl = "https://x.com/thsottiaux/status/2138488687654748540";
const resetDay = {
  date: "2026-12-31",
  endsAt: midnightPacific,
  announcedAt: Date.parse("2026-12-31T04:13:28Z"),
  sourceUrl,
};
// The sentence of the first version is now an icon with two words. Eugene, Dec 31: the 0%
// already says that the reset is not on the account, and the page has too much text.
const due = /^Reset (today|Dec 31)$/;
const dueLink = () => within(codex()).getByRole("link", { name: /^Reset (today|Dec 31)\. / });

/** The page's own client reads this body, so its validation is part of every case. */
const respond = (body: object) => () =>
  fetchCodexReading((async () => Response.json(body)) as unknown as typeof fetch);
const balance = (left: number, at = now) => ({
  status: "ok",
  reading: {
    ...JSON.parse(assessmentOf("openai", [{ left, resetAt: renewal }], at)),
    assessedAt: at,
  },
});

const overview = "/conductor";
const detail = "/conductor?view=details";
function show(load: () => Promise<ReadingResult>, at = now, view = overview) {
  const others = { loadClaude: null, loadAntigravity: null, loadGrok: null };
  renderPage(
    <MemoryRouter initialEntries={[view]}>
      <ConductorPage {...others} now={() => at} loadCodex={load} />
    </MemoryRouter>
  );
}
const codex = () => screen.getByRole("row", { name: "Codex" });

const minute = 60_000;
const hour = 60 * minute;

describe("a Codex reset announced for a day", () => {
  test.each([overview, detail])("is a two-word mark that links to the post at %s", async (view) => {
    show(respond({ ...balance(0), resetDay }), now, view);
    await waitFor(() => expect(dueLink().textContent).toMatch(due));
    expect(dueLink().getAttribute("href")).toBe(sourceUrl);
    expect(dueLink().getAttribute("aria-label")).toContain("Dec 31, Pacific time, with no hour");
    expect(dueLink().querySelector("svg")).not.toBeNull();
    expect(codex().textContent).not.toMatch(/announced|unconfirmed|no hour/i);
    expect(codex().textContent).toContain("0%");
  });

  test("adds the announced hour in the viewer's time and changes nothing else", async () => {
    const at = Date.parse("2027-01-01T01:00:00Z");
    const local = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
    show(respond({ ...balance(0), resetDay }));
    await waitFor(() => expect(dueLink().textContent).toMatch(due));
    const before = codex().textContent?.replace(dueLink().textContent ?? "", "");
    cleanup();
    show(respond({ ...balance(0), resetDay: { ...resetDay, at } }));
    const link = () => within(codex()).getByRole("link", { name: /^Reset / });
    await waitFor(() => expect(link().textContent).toEndWith(` ${local.format(at)}`));
    expect(link().getAttribute("href")).toBe(sourceUrl);
    expect(link().getAttribute("aria-label")).not.toContain("no hour");
    expect(codex().textContent?.replace(link().textContent ?? "", "")).toBe(before);
  });

  test("stays visible when the balance cannot be read", async () => {
    show(respond({ status: "unavailable", reason: "no-reading", resetDay }));
    await waitFor(() => expect(dueLink().textContent).toMatch(due));
  });

  test("ends with the Pacific day", async () => {
    show(respond({ ...balance(40, midnightPacific), resetDay }), midnightPacific);
    await waitFor(() => expect(codex().textContent).toContain("40%"));
    expect(within(codex()).queryByRole("link", { name: /^Reset/ })).toBeNull();
  });

  test.each([
    ["a link elsewhere", { sourceUrl: "https://example.com/status/1" }],
    ["an impossible date", { date: "2026-12-32" }],
    ["no publication time", { announcedAt: null }],
  ])("%s is ignored and the balance stays", async (_name, change) => {
    show(respond({ ...balance(40), resetDay: { ...resetDay, ...change } }));
    await waitFor(() => expect(codex().textContent).toContain("40%"));
    expect(within(codex()).queryByRole("link", { name: /^Reset/ })).toBeNull();
  });

  test("leaves a timed announcement as it was", async () => {
    const timed = { ...balance(40), resetOutlook: resetExample(now) };
    show(respond(timed), now, detail);
    await waitFor(() => expect(codex().textContent).toMatch(/Due by|Scheduled for|Announced/));
    const before = codex().textContent ?? "";
    cleanup();
    show(respond({ ...timed, resetDay }), now, detail);
    await waitFor(() => expect(dueLink().textContent).toMatch(due));
    expect(codex().textContent?.replace(dueLink().textContent ?? "", "")).toBe(before);
  });
});

describe("a Codex reset that arrived", () => {
  const bar = () => within(codex()).getByRole("meter", { name: /week/i }).firstElementChild;

  test.each([overview, detail])("replaces the due mark and fills the bar at %s", async (view) => {
    const refilledAt = now - 5 * minute;
    show(respond({ ...balance(100), resetDay, refilledAt }), now, view);
    await waitFor(() => expect(codex().textContent).toContain("Reset 5 min ago"));
    expect(within(codex()).queryByRole("link", { name: /^Reset/ })).toBeNull();
    expect(bar()?.className).toContain("motion-safe:animate-refill");
  });

  test("stands beside a newer announcement", async () => {
    const next = { ...resetDay, announcedAt: now - minute };
    show(respond({ ...balance(100), resetDay: next, refilledAt: now - 5 * minute }));
    await waitFor(() => expect(codex().textContent).toContain("Reset 5 min ago"));
    expect(dueLink().textContent).toMatch(due);
  });

  test("shows its age in hours later in the day", async () => {
    show(respond({ ...balance(90), refilledAt: now - 3 * hour - 20 * minute }));
    await waitFor(() => expect(codex().textContent).toContain("Reset 3 h ago"));
  });

  test("an ordinary balance has no mark and a still bar", async () => {
    show(respond(balance(40)));
    await waitFor(() => expect(codex().textContent).toContain("40%"));
    expect(codex().textContent).not.toMatch(/Reset (today|\d)/);
    expect(bar()?.className).not.toContain("animate-refill");
  });

  test.each([
    ["a future time", now + hour],
    ["a word", "today"],
  ])("%s is ignored", async (_name, refilledAt) => {
    show(respond({ ...balance(40), refilledAt }));
    await waitFor(() => expect(codex().textContent).toContain("40%"));
    expect(codex().textContent).not.toMatch(/Reset \d/);
  });
});

describe("a used Claude reset", () => {
  const { now: readAt, read } = fixtures.after;
  const usedAt = read.events.find((e) => e.type === "reset-use")?.at ?? 0;
  const level = read.levels.find((l) => l.level === "shared-week");
  const weekEnds = level?.state === "read" ? level.renewsAt : null;
  const row = {
    label: "Weekly",
    scope: "all",
    durationMinutes: 10080,
    observedAt: readAt,
    expiresAt: readAt + hour,
    resetAt: weekEnds,
    left: 68,
    run: null,
    review: null,
  };
  const claude = (now: number) => {
    const plan = { state: "read" as const, read };
    render(
      <ConductorOutlook executive pools={[{ name: "Claude", rows: [row] }]} plan={plan} now={now} />
    );
    return screen.getByRole("row", { name: "Claude" }).textContent;
  };

  test("gets the same mark for a day", () => {
    expect(usedAt).toBeGreaterThan(0);
    expect(claude(readAt)).toContain(`Reset ${Math.floor((readAt - usedAt) / hour)} h ago`);
    cleanup();
    expect(claude(usedAt + 25 * hour)).not.toMatch(/Reset \d/);
  });
});
