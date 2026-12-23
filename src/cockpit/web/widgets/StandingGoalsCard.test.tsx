/**
 * The card of main goals on the first page (mt#6195): a list, an empty list, and the three
 * states in which nobody looked. All data is made up.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { StandingGoalsList } from "@minsky/domain/watch/standing-goals-look";
import { StandingGoalsCard, type StandingGoalsResponse } from "./StandingGoalsCard";

const LOOKED_AT = Date.parse("2026-12-22T16:00:00Z");
const originalFetch = globalThis.fetch;

function list(overrides: Partial<StandingGoalsList> = {}): StandingGoalsList {
  return {
    lookedAtMs: LOOKED_AT,
    state: "looked",
    goals: 3,
    toldWaiting: 0,
    messages: "on",
    lines: [],
    notes: [],
    ...overrides,
  };
}

function show(body: StandingGoalsResponse) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (!String(input).includes("/api/standing-goals"))
      throw new Error(`Unexpected fetch in test: ${String(input)}`);
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as typeof fetch;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <StandingGoalsCard />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

const fresh = (found: StandingGoalsList | null): StandingGoalsResponse => ({
  list: found,
  now: LOOKED_AT + 60_000,
  staleAfterMs: 90 * 60_000,
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

describe("StandingGoalsCard", () => {
  test("an empty list says that nothing stands still, and how many goals were looked at", async () => {
    show(fresh(list({ toldWaiting: 1 })));
    expect(await screen.findByText("Nothing stands still")).toBeTruthy();
    expect(screen.getByText(/3 goals · 1 told, waiting for its chat/)).toBeTruthy();
  });

  test("a goal that stands still is one line with its steps, linked to the task", async () => {
    show(
      fresh(
        list({
          lines: [
            {
              kind: "stands-still",
              goalId: "mt#10",
              title: "Move the services",
              chat: "Area supervisor",
              sinceMs: LOOKED_AT - 5 * 3_600_000,
              toldMs: LOOKED_AT - 2 * 3_600_000,
              text: "Stands still since 11:00 (5 h). Its chat was told at 14:00, and nothing followed.",
              steps: [{ id: "mt#11", title: "Move the database" }],
              askIds: [],
            },
          ],
        })
      )
    );
    const line = await screen.findByTestId("standing-goal-mt#10");
    expect(line.textContent).toContain("Its chat was told at 14:00");
    expect(line.textContent).toContain("Area supervisor");
    const links = [...line.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(links).toEqual(["/tasks/mt%2310", "/tasks/mt%2311"]);
    expect(screen.queryByText("Nothing stands still")).toBeNull();
  });

  test("a step that waits for an answer links to the question", async () => {
    show(
      fresh(
        list({
          lines: [
            {
              kind: "waits-for-answer",
              goalId: "mt#10",
              title: "Move the services",
              chat: "Area supervisor",
              sinceMs: null,
              toldMs: null,
              text: "Waits for an answer: ask#7.",
              steps: [],
              askIds: ["ask#7"],
            },
          ],
        })
      )
    );
    const line = await screen.findByTestId("standing-goal-mt#10");
    expect(line.querySelector('a[href="/ask/ask%237"]')).not.toBeNull();
  });

  test("a goal with an open question that also stands still shows both lines", async () => {
    const common = {
      goalId: "mt#10",
      title: "Move the services",
      chat: "Area supervisor",
      steps: [],
    };
    show(
      fresh(
        list({
          lines: [
            {
              ...common,
              kind: "waits-for-answer",
              sinceMs: null,
              toldMs: null,
              text: "Waits for an answer: ask#7 on mt#12.",
              askIds: ["ask#7"],
            },
            {
              ...common,
              kind: "stands-still",
              sinceMs: LOOKED_AT - 5 * 3_600_000,
              toldMs: LOOKED_AT - 2 * 3_600_000,
              text: "Stands still since 11:00 (5 h). Its chat was told at 14:00. Since then it asked ask#7. No step was started.",
              askIds: [],
            },
          ],
        })
      )
    );
    const lines = await screen.findAllByTestId("standing-goal-mt#10");
    expect(lines.map((line) => line.querySelector("span")?.textContent)).toEqual([
      "waits",
      "still",
    ]);
    expect(lines[0]?.querySelector('a[href="/ask/ask%237"]')).not.toBeNull();
    expect(lines[1]?.textContent).toContain("Since then it asked ask#7");
  });

  test("a goal whose task was set BLOCKED is shown with the reason", async () => {
    show(
      fresh(
        list({
          lines: [
            {
              kind: "blocked",
              goalId: "mt#10",
              title: "Move the services",
              chat: "Area supervisor",
              sinceMs: LOOKED_AT - 5 * 3_600_000,
              toldMs: null,
              text: 'Blocked: mt#11 since 12:00: "the supplier has not answered".',
              steps: [],
              askIds: [],
            },
          ],
        })
      )
    );
    const line = await screen.findByTestId("standing-goal-mt#10");
    expect(line.querySelector("span")?.textContent).toBe("blocked");
    expect(line.textContent).toContain("the supplier has not answered");
  });

  test("a Cockpit that has not looked yet does not show an empty list", async () => {
    show(fresh(null));
    expect(await screen.findByText(/Nobody has looked at the main goals yet/)).toBeTruthy();
    expect(screen.queryByText("Nothing stands still")).toBeNull();
  });

  test("a failed look shows its reason and no empty list", async () => {
    show(fresh(list({ state: "could-not-look", reason: "the marked tasks: no database" })));
    expect(
      await screen.findByText(/Could not look at the main goals: the marked tasks/)
    ).toBeTruthy();
    expect(screen.queryByText("Nothing stands still")).toBeNull();
  });

  test("an old look says that nobody has looked since", async () => {
    show({ list: list(), now: LOOKED_AT + 4 * 3_600_000, staleAfterMs: 90 * 60_000 });
    await waitFor(() => expect(screen.getByText(/Nobody has looked since/)).toBeTruthy());
  });

  test("switched-off messages and the notes of the last day are shown", async () => {
    show(
      fresh(
        list({
          messages: "off",
          notes: [
            { kind: "did-not-look", atMs: LOOKED_AT, text: "Nobody looked from 02:00 to 07:00." },
          ],
        })
      )
    );
    expect(await screen.findByText(/Messages to chats are switched off/)).toBeTruthy();
    expect(screen.getByTestId("standing-goals-notes").textContent).toContain("Nobody looked from");
  });
});
