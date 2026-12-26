/**
 * The card of main goals on the first page (mt#6195): a list, an empty list, and the three
 * states in which nobody looked. All data is made up.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { StandingGoalsList } from "@minsky/domain/watch/standing-goals-look";
import { StandingGoalsCard, type StandingGoalsResponse } from "./StandingGoalsCard";
import { startFakeClock, stopFakeClock } from "../test-utils/fake-clock";
import { ProjectProvider } from "../lib/project-context";

const LOOKED_AT = Date.parse("2026-12-22T16:00:00Z");
const originalFetch = globalThis.fetch;
const PROJECT_STORAGE_KEY = "cockpit.project.v1";
const STANDING_GOALS_URL = "/api/standing-goals";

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

const makeClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

function show(body: StandingGoalsResponse, client = makeClient()) {
  const goalRequests: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/projects") {
      return Response.json({ projects: [{ id: "p-1", slug: "harbor", displayName: "Harbor" }] });
    }
    if (!url.startsWith(STANDING_GOALS_URL)) throw new Error(`Unexpected fetch in test: ${url}`);
    goalRequests.push(url);
    return Response.json(body);
  }) as unknown as typeof fetch;
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ProjectProvider>
          <StandingGoalsCard />
        </ProjectProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
  return goalRequests;
}

const fresh = (found: StandingGoalsList | null): StandingGoalsResponse => ({
  list: found,
  now: LOOKED_AT + 60_000,
  staleAfterMs: 90 * 60_000,
});

afterEach(() => {
  cleanup();
  stopFakeClock();
  globalThis.fetch = originalFetch;
  localStorage.removeItem(PROJECT_STORAGE_KEY);
});

describe("StandingGoalsCard", () => {
  test("loads the instance snapshot without a project parameter when Harbor is selected", async () => {
    localStorage.setItem(PROJECT_STORAGE_KEY, "harbor");
    const requests = show(fresh(list()));

    await screen.findByText("Nothing stands still");
    expect(requests).toEqual([STANDING_GOALS_URL]);
  });

  test.each([
    { state: "empty", body: fresh(list()), stateText: /Nothing stands still/ },
    {
      state: "no snapshot",
      body: fresh(null),
      stateText: /Nobody has looked at the main goals yet/,
    },
    {
      state: "failed snapshot",
      body: fresh(list({ state: "could-not-look", reason: "the marked tasks: no database" })),
      stateText: /Could not look at the main goals/,
    },
  ])("shows the project scope cue for $state", async ({ body, stateText }) => {
    localStorage.setItem(PROJECT_STORAGE_KEY, "harbor");
    show(body);

    await screen.findByText(stateText);
    expect(await screen.findByText(/not filtered by the Harbor project selection/)).toBeTruthy();
  });

  test("an empty list says that nothing stands still, and how many goals were looked at", async () => {
    show(fresh(list({ toldWaiting: 1 })));
    expect(await screen.findByText("Nothing stands still")).toBeTruthy();
    expect(screen.getByText(/3 goals · 1 told, waiting for its chat/)).toBeTruthy();
    expect(screen.queryByTestId("instance-scope-cue")).toBeNull();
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

  test("an ambiguous chat shows why the goal message cannot reach its recipient", async () => {
    const text = 'More than one running chat is called "Area supervisor".';
    show(
      fresh(
        list({
          lines: [
            {
              kind: "cannot-reach",
              goalId: "mt#10",
              title: "Move the services",
              chat: "Area supervisor",
              sinceMs: LOOKED_AT - 5 * 3_600_000,
              toldMs: null,
              text,
              steps: [],
              askIds: [],
            },
          ],
        })
      )
    );
    await screen.findByText(text);
    expect(screen.getByText("cannot reach").textContent).toBe("cannot reach");
    expect(screen.queryByText("no chat")).toBeNull();
  });

  const withQuestion = () =>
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
    );

  test("returning Home immediately after an answer removes the saved question and link", async () => {
    startFakeClock();
    const client = makeClient();
    show(withQuestion(), client);
    await screen.findByText("Waits for an answer: ask#7.");
    cleanup();

    show(fresh(list()), client);

    await screen.findByText("Nothing stands still");
    expect(screen.queryByText(/ask#7/)).toBeNull();
  });

  test("a step that waits for an answer links to the question", async () => {
    show(withQuestion());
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
    expect(lines).toHaveLength(2);
    expect(within(lines[0]!).getByText("waits")).toBeTruthy();
    expect(within(lines[1]!).getByText("still")).toBeTruthy();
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
    expect(within(line).getByText("blocked")).toBeTruthy();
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
