/**
 * A title for the principal says what the agent needs; it gives no order
 * (mt#6145). The principal, 2026-12-22: notifications read "answer this
 * question", and should read "I need a decision on this", "I need permission
 * to do that", "please do this", "I can't proceed until".
 *
 * The order titles below are real titles of open asks on that day.
 */
import { describe, test, expect } from "bun:test";
import { computeFormLintMatches } from "./form-lint";
import type { FormLintInput } from "./form-lint";

const CHECK = "imperative-title";

function titleMatches(title: string, extra: Partial<FormLintInput> = {}) {
  return computeFormLintMatches({
    kind: "direction.decide",
    title,
    question: "Which of the two should it be?",
    options: [{ label: "One" }, { label: "Two" }],
    ...extra,
  }).filter((m) => m.check === CHECK);
}

describe("imperative-title", () => {
  test.each([
    "Pick the logo",
    "Pick the authorization model for CI applying Pulumi changes to prod",
    "Ratify or reject ADR-040: the transcript scrub gate binds at trust boundaries",
    "Name the operator-facing protection surface: route path and page label",
    "Set the kappa trust-gate threshold for the reviewer benchmark",
    "Use your free holiday reset when your Claude week runs out tonight",
    "Decide whether to shorten the opening of Minsky's public README",
    "Approve removing the dead website link from Minsky's GitHub page",
    "Log in to Railway",
    "**Answer this question**",
  ])("warns on a title that is an order: %s", (title) => {
    expect(titleMatches(title)).toHaveLength(1);
  });

  test.each([
    "Decide the RFC: should an agent have a sense of time?",
    "Decide the RFC. Should an agent have a sense of time?",
    "Decide the RFC - should an agent have a sense of time?",
  ])("warns when a question follows the order: %s", (title) => {
    expect(titleMatches(title)).toHaveLength(1);
  });

  test.each([
    "Calibration text now lands in Postgres — pick the retention posture",
    "Railway deploy settings can't be expressed in Pulumi — pick how we manage them",
  ])("warns on an order in a later clause: %s", (title) => {
    expect(titleMatches(title)).toHaveLength(1);
  });

  test("the warning shows the wording to use", () => {
    const [match] = titleMatches("Pick the logo");
    expect(match?.message).toContain("I need a decision on");
    expect(match?.message).toContain("I need permission to");
    expect(match?.message).toContain("Please");
  });

  test.each([
    "I need a decision on the logo",
    "I need permission to delete the old folders",
    "Please log in to X",
    "I can't go on until the token is rotated",
    "Which logo?",
    "Delete old temporary folders that our tests left on this Mac?",
    "Telegram poller singleton: build it, build part of it, or drop it?",
    "Review of the billing design is waiting on you",
    "Name for the new page",
    "I need a decision: approve or reject the plan",
    "Please choose — pick one of the two",
    "I can't go on until you choose: confirm the region",
    "22 of 135 interceptors fall outside the model",
  ])("passes a statement of need or a question: %s", (title) => {
    expect(titleMatches(title)).toHaveLength(0);
  });

  test("leaves a reviewer's ask alone, unless it is an incident", () => {
    const title = "Review the PR";
    expect(titleMatches(title, { kind: "quality.review" })).toHaveLength(0);
    expect(titleMatches(title, { kind: "quality.review", severity: "incident" })).toHaveLength(1);
  });

  test("stays silent when the caller passes no title", () => {
    const matches = computeFormLintMatches({
      kind: "coordination.notify",
      question: "Pick the logo",
    });
    expect(matches.map((m) => m.check)).not.toContain(CHECK);
  });
});
