/**
 * Tests for the decision-group + staleness helpers (mt#2882).
 *
 * Fixtures mirror the 2026-07-16 live-audit queue shapes: five
 * authorization.approve asks sharing one PR anchor (gh#1761), two
 * direction.decide asks sharing a task anchor (mt#2505), and singletons.
 */
import { describe, expect, test } from "bun:test";
import {
  groupAsks,
  askSubject,
  inlineActionsFor,
  answerModeFor,
  defaultAnswerLabels,
  consequenceSnippet,
  isStanding,
  STANDING_AGE_MS,
} from "./ask-groups";
import type { AskItem } from "../widgets/AskDetail";

const AUTH_KIND = "authorization.approve" as const;
const DECIDE_KIND = "direction.decide" as const;

const NOW = new Date("2026-07-17T12:00:00Z").getTime();

function ask(overrides: Partial<AskItem> & Pick<AskItem, "id" | "kind" | "createdAt">): AskItem {
  return {
    state: "routed",
    title: `Ask ${overrides.id}`,
    question: "q",
    requestor: "fixture-agent",
    windowMissedCount: 0,
    metadata: {},
    ...overrides,
  } as AskItem;
}

describe("isStanding", () => {
  test("open >24h is standing; younger is not", () => {
    expect(
      isStanding({ createdAt: new Date(NOW - STANDING_AGE_MS - 1000).toISOString() }, NOW)
    ).toBe(true);
    expect(isStanding({ createdAt: new Date(NOW - 60_000).toISOString() }, NOW)).toBe(false);
  });
});

describe("askSubject", () => {
  test("parent task ref is the anchor; absent means ungroupable", () => {
    expect(askSubject({ parentTaskId: "gh#1761" })).toBe("gh#1761");
    expect(askSubject({ parentTaskId: undefined })).toBeNull();
  });
});

describe("groupAsks", () => {
  const fiveAuth = Array.from({ length: 5 }, (_, i) =>
    ask({
      id: `auth-${i}`,
      kind: AUTH_KIND,
      parentTaskId: "gh#1761",
      createdAt: new Date(NOW - (30 - i) * 24 * 60 * 60 * 1000).toISOString(),
    })
  );
  const twoDecide = [
    ask({
      id: "dec-0",
      kind: DECIDE_KIND,
      parentTaskId: "mt#2505",
      createdAt: "2026-06-17T00:00:00Z",
    }),
    ask({
      id: "dec-1",
      kind: DECIDE_KIND,
      parentTaskId: "mt#2505",
      createdAt: "2026-06-19T00:00:00Z",
    }),
  ];
  const singleton = ask({
    id: "solo",
    kind: "quality.review",
    createdAt: "2026-07-17T11:00:00Z",
  });

  test("live-audit queue collapses 8 asks into 3 decision groups", () => {
    const groups = groupAsks([...fiveAuth, ...twoDecide, singleton], NOW);
    expect(groups.length).toBe(3);
    const auth = groups.find((g) => g.subject === "gh#1761");
    expect(auth?.asks.length).toBe(5);
    const decide = groups.find((g) => g.subject === "mt#2505");
    expect(decide?.asks.length).toBe(2);
  });

  test("group members sort oldest-first; oldestCreatedAt tracks the true oldest", () => {
    const groups = groupAsks([...twoDecide].reverse(), NOW);
    const g = groups[0];
    expect(g?.asks[0]?.id).toBe("dec-0");
    expect(g?.oldestCreatedAt).toBe("2026-06-17T00:00:00Z");
  });

  test("standing counts accumulate per group", () => {
    const groups = groupAsks(fiveAuth, NOW);
    expect(groups[0]?.standingCount).toBe(5);
  });

  test("same kind, different subjects do NOT merge", () => {
    const other = ask({
      id: "auth-other",
      kind: AUTH_KIND,
      parentTaskId: "mt#999",
      createdAt: "2026-07-17T11:00:00Z",
    });
    const groups = groupAsks([...fiveAuth, other], NOW);
    expect(groups.length).toBe(2);
  });

  test("subject-less asks stay singleton groups", () => {
    const a = ask({ id: "a", kind: "quality.review", createdAt: "2026-07-17T10:00:00Z" });
    const b = ask({ id: "b", kind: "quality.review", createdAt: "2026-07-17T11:00:00Z" });
    const groups = groupAsks([a, b], NOW);
    expect(groups.length).toBe(2);
  });
});

describe("consequenceSnippet", () => {
  test("takes the lead sentence when a boundary lands within the cap", () => {
    expect(
      consequenceSnippet("Approves push to prod config. Reversible via rollback within 5m.")
    ).toBe("Approves push to prod config.");
  });

  test("truncates a long single-sentence lead with an ellipsis", () => {
    const long = `Authorize commit in session abc: ${"x".repeat(200)}`;
    const out = consequenceSnippet(long);
    expect(out.length).toBeLessThanOrEqual(141);
    expect(out.endsWith("…")).toBe(true);
  });

  test("skips leading blank lines", () => {
    expect(consequenceSnippet("\n\nDo the thing.")).toBe("Do the thing.");
  });

  // The collapsed row is a truncated single line, so it cannot go through
  // <Prose> the way the expanded question does (mt#3639) — the markers are
  // stripped instead.
  test("strips a bolded lead whose closing marker sits past the sentence cut", () => {
    const out = consequenceSnippet(
      "**Decide what to do with mt#3547. The evidence has firmed since filing.**\n\nDetail."
    );
    expect(out).toBe("Decide what to do with mt#3547.");
    expect(out).not.toContain("*");
  });

  test("unwraps links and code spans", () => {
    expect(
      consequenceSnippet("See [the spec](https://example.com/x) and `--execute` before deciding.")
    ).toBe("See the spec and --execute before deciding.");
  });

  test("unwraps reference-style links, both named and collapsed", () => {
    expect(consequenceSnippet("See [the spec][spec] before deciding.")).toBe(
      "See the spec before deciding."
    );
    expect(consequenceSnippet("See [the spec][] before deciding.")).toBe(
      "See the spec before deciding."
    );
  });

  test("leaves the shortcut form alone — bare brackets are literal in prose", () => {
    // `[unverified-tests]` is a real PR-title tag that shows up in ask bodies;
    // stripping it would silently rewrite the operator's text.
    expect(consequenceSnippet("Merge with the [unverified-tests] tag applied.")).toBe(
      "Merge with the [unverified-tests] tag applied."
    );
  });

  test("drops a leading list or heading marker", () => {
    expect(consequenceSnippet("- Approve the rollout.")).toBe("Approve the rollout.");
    expect(consequenceSnippet("## Approve the rollout.")).toBe("Approve the rollout.");
  });

  test("leaves snake_case identifiers and arithmetic asterisks intact", () => {
    expect(consequenceSnippet("Applies feedback_user_does_not_review to the queue.")).toBe(
      "Applies feedback_user_does_not_review to the queue."
    );
    expect(consequenceSnippet("Raises the budget to 2 * 3 * 4 units.")).toBe(
      "Raises the budget to 2 * 3 * 4 units."
    );
  });
});

describe("inlineActionsFor", () => {
  // Updating test expectations (mt#6158): the trailing "Defer" action is gone
  // from every set, and with it the `action` field that told it from an answer.
  test("explicit options render as lettered answers", () => {
    const actions = inlineActionsFor({
      kind: DECIDE_KIND,
      options: [
        { label: "Ship it", value: "ship" },
        { label: "Hold", value: "hold" },
      ],
    });
    expect(actions).toEqual([
      { label: "Ship it", optionLetter: "A" },
      { label: "Hold", optionLetter: "B" },
    ]);
  });

  test("optionless authorization asks get Approve(A)/Deny(B) — matching the resolve payload contract", () => {
    const actions = inlineActionsFor({ kind: AUTH_KIND, options: undefined });
    expect(actions.map((a) => a.label)).toEqual(["Approve", "Deny"]);
    expect(actions[0]?.optionLetter).toBe("A");
    expect(actions[1]?.optionLetter).toBe("B");
  });

  test("optionless quality.review asks label B as Request changes — AskDetail contract (PR #2027 R1)", () => {
    const actions = inlineActionsFor({ kind: "quality.review", options: undefined });
    expect(actions.map((a) => a.label)).toEqual(["Approve", "Request changes"]);
    expect(actions[1]?.optionLetter).toBe("B");
  });
});

describe("answerModeFor (mt#6344)", () => {
  test("a question without options is answered in words unless its kind has two answers", () => {
    expect(answerModeFor({ kind: DECIDE_KIND })).toBe("words");
    expect(answerModeFor({ kind: "stuck.unblock", options: [] })).toBe("words");
    expect(answerModeFor({ kind: AUTH_KIND })).toBe("default");
    expect(answerModeFor({ kind: "quality.review", options: [] })).toBe("default");
    expect(inlineActionsFor({ kind: DECIDE_KIND })).toEqual([]);
  });

  test("a credential request is answered in its panel, and only Decline is lettered", () => {
    const request = {
      kind: AUTH_KIND,
      metadata: { credentialRequest: { provider: "example-provider" } },
    };
    expect(answerModeFor(request)).toBe("panel");
    expect(inlineActionsFor(request)).toEqual([{ label: "Decline", optionLetter: "B" }]);
  });
});

describe("defaultAnswerLabels (mt#5991)", () => {
  test("a review's B reads as changes requested, every other kind's as denied", () => {
    expect(defaultAnswerLabels("quality.review")).toEqual(["Approved", "Changes requested"]);
    expect(defaultAnswerLabels(AUTH_KIND)).toEqual(["Approved", "Denied"]);
  });
});
