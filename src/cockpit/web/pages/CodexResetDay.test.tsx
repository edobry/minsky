import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { ConductorPage } from "./ConductorPage";
import { renderPage } from "./conductor-page.fixtures";
import { fetchCodexReading, type ReadingResult } from "../lib/conductor-claude";
import { assessmentOf } from "../lib/conductor-reading.fixtures";
import { resetExample } from "../lib/conductor-reset.fixtures";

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
const words = "Reset announced for Dec 31, Pacific time. No hour given.";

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

describe("a Codex reset announced for a day", () => {
  test.each([overview, detail])("shows in the exhausted Codex row at %s", async (view) => {
    show(respond({ ...balance(0), resetDay }), now, view);
    await waitFor(() => expect(codex().textContent).toContain(words));
    expect(codex().textContent).toContain("Unconfirmed on this account");
    expect(codex().textContent).toContain("0%");
    const link = within(codex()).getByRole("link", { name: "@thsottiaux" });
    expect(link.getAttribute("href")).toBe(sourceUrl);
  });

  test("stays visible when the balance cannot be read", async () => {
    show(respond({ status: "unavailable", reason: "no-reading", resetDay }));
    await waitFor(() => expect(codex().textContent).toContain(words));
  });

  test("ends with the Pacific day", async () => {
    show(respond({ ...balance(40, midnightPacific), resetDay }), midnightPacific);
    await waitFor(() => expect(codex().textContent).toContain("40%"));
    expect(codex().textContent).not.toContain("Reset announced");
  });

  test.each([
    ["a link elsewhere", { sourceUrl: "https://example.com/status/1" }],
    ["an impossible date", { date: "2026-12-32" }],
    ["no publication time", { announcedAt: null }],
  ])("%s is ignored and the balance stays", async (_name, change) => {
    show(respond({ ...balance(40), resetDay: { ...resetDay, ...change } }));
    await waitFor(() => expect(codex().textContent).toContain("40%"));
    expect(codex().textContent).not.toContain("Reset announced");
  });

  test("leaves a timed announcement as it was", async () => {
    const timed = { ...balance(40), resetOutlook: resetExample(now) };
    show(respond(timed));
    await waitFor(() => expect(codex().textContent).toMatch(/Due by|Scheduled for|Announced/));
    const before = codex().textContent ?? "";
    cleanup();
    show(respond({ ...timed, resetDay }));
    await waitFor(() => expect(codex().textContent).toContain(words));
    // The day is one added sentence. Everything the row said before is still there.
    const added = `${words} Unconfirmed on this account. @thsottiaux`;
    expect(codex().textContent?.replace(added, "")).toBe(before);
  });
});
