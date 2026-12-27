// The merge guard sends agents to §6.3 of /merge-coordination for the `Smoke:` line, so that
// section has to describe what the guard reads (mt#6067).

import { describe, expect, test } from "bun:test";
import mergeCoordination from "../skills/merge-coordination/skill";
import { evaluateSmokeStatus, parseSmokeStatus } from "./require-review-before-merge";

type ReviewEntry = Parameters<typeof evaluateSmokeStatus>[0][number];

const REVIEWER = "minsky-reviewer[bot]";
const review = (user_login: string, body: string) => ({ user_login, body }) as ReviewEntry;
const verdict = (...reviews: ReviewEntry[]) => evaluateSmokeStatus(reviews, "1", REVIEWER);

describe("the Smoke line in reviews", () => {
  test("a review by the reviewer needs none, a review by anyone else does", () => {
    expect(verdict(review(REVIEWER, "Fine."))).toEqual({ deny: false });
    expect(verdict(review(REVIEWER, "Fine."), review("someone", "Fine."))).toMatchObject({
      deny: true,
      reason: expect.stringContaining("/merge-coordination §6.3"),
    });
  });

  test("a failed smoke test in any review blocks the merge", () => {
    const failed = review(REVIEWER, "Smoke: fail");
    expect(verdict(failed, review("someone", "Smoke: pass")).deny).toBe(true);
  });

  test("/merge-coordination §6.3 gives the lines that the guard reads", () => {
    const section = mergeCoordination.content.split("### 6.3 Smoke test")[1]?.split("\n### ")[0];
    const lines = [...(section ?? "").matchAll(/`(Smoke: [^`]+)`/g)].map((m) => m[1] ?? "");
    expect(lines.map(parseSmokeStatus).sort()).toEqual(["fail", "pass", "skipped"]);
    expect(section).not.toContain("no guard checks this");

    const passed = lines.find((line) => parseSmokeStatus(line) === "pass") ?? "";
    expect(verdict(review("someone", "Fine."), review("someone", passed)).deny).toBe(false);
  });
});
