/**
 * The Review card of the changeset page agrees with its CI card (mt#6146).
 *
 * Run via: bun run test:components
 */
import { jsonResponse } from "../test-utils/query-client";
import { describe, test, expect, afterEach, mock } from "bun:test";
import { render, cleanup, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ChangesetDetail, type ChangesetDetailPayload } from "./ChangesetDetail";

const originalFetch = global.fetch;

afterEach(() => {
  cleanup();
  global.fetch = originalFetch;
});

type Checks = NonNullable<ChangesetDetailPayload["checks"]>;

function checks(over: Partial<Checks> = {}): Checks {
  return {
    allPassed: true,
    total: 1,
    passed: 1,
    failed: 0,
    pending: 0,
    checks: [{ name: "build", status: "completed", conclusion: "success", url: null }],
    ...over,
  };
}

function reviewCard(over: Partial<ChangesetDetailPayload>, state = "open") {
  global.fetch = mock(async () =>
    jsonResponse({ state: "degraded", reason: "not mocked" })
  ) as unknown as typeof fetch;
  const changeset: ChangesetDetailPayload = {
    pr: { number: 1, title: "A change", state, approved: true } as ChangesetDetailPayload["pr"],
    session: null,
    commits: [],
    detail: null,
    checks: checks(),
    checksUnavailableReason: null,
    ...over,
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container } = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ChangesetDetail changeset={changeset} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const card = container.querySelector('section[aria-labelledby="review-heading"]');
  if (!(card instanceof HTMLElement)) throw new Error("no Review card");
  return within(card);
}

describe("ChangesetDetail — the Review card and CI (mt#6146)", () => {
  test("approved with all checks passed is ready to merge", () => {
    expect(reviewCard({}).queryByText("Approved — ready to merge")).not.toBeNull();
  });

  for (const [label, over, expected] of [
    [
      "a failing run",
      {
        checks: checks({
          allPassed: false,
          passed: 0,
          failed: 1,
          checks: [{ name: "build", status: "completed", conclusion: "failure", url: null }],
        }),
      },
      "Approved — CI failing",
    ],
    [
      "an unfinished run",
      { checks: checks({ allPassed: false, total: 2, pending: 1 }) },
      "Approved — CI running",
    ],
    [
      "CI that is not confirmed",
      { checks: checks({ allPassed: false, notConfirmed: "Workflow runs unreadable" }) },
      "Approved — CI not confirmed",
    ],
    ["no reading of CI", { checks: null }, "Approved — CI not confirmed"],
    [
      "no checks at all",
      { checks: checks({ allPassed: false, total: 0, passed: 0, checks: [] }) },
      "Approved — CI not confirmed",
    ],
  ] as const) {
    test(`${label}: not ready to merge`, () => {
      const card = reviewCard(over);

      expect(card.queryByText(expected)).not.toBeNull();
      expect(card.queryByText(/ready to merge/)).toBeNull();
    });
  }

  for (const state of ["draft", "merged", "closed"]) {
    test(`a ${state} pull request is only called approved`, () => {
      expect(reviewCard({}, state).queryByText(/ready to merge/)).toBeNull();
    });
  }
});
