import { describe, test, expect } from "bun:test";
import { reviewerHeadMarker } from "@minsky/domain/repository/review-verdict";
import { DEFAULT_SECOND_REVIEW, loadConfig, parseSecondReview } from "./config";
import { assessDiffRisk } from "./diff-risk";
import {
  SECOND_REVIEW_NOTE_MARKER,
  buildSecondReviewFailureNote,
  buildSecondReviewSettledNote,
  decideSecondReview,
  outcomeOfEvent,
  secondReviewAlreadyPassedLine,
  secondReviewFailureReason,
  secondReviewFailureWords,
  secondReviewHeader,
  secondReviewOutcomeAt,
  withSecondReviewHeader,
  type SecondReviewOutcome,
  type SecondReviewQuestion,
} from "./second-review";
import { SubscriptionSignInError, SubscriptionUsageLimitError } from "./subscription-limit-error";
import { TimeoutError } from "./with-timeout";

const HEAD = "6157abc4d5e6f708192a3b4c5d6e7f8091a2b3c4";
const OTHER_HEAD = "0000abc4d5e6f708192a3b4c5d6e7f8091a2b3c4";
const APPROVE = "APPROVE";
const SETTING = "REVIEWER_SECOND_REVIEW";
const CHANGES_REQUESTED = "changes-requested";
const NO_FINDINGS = "## Findings\n\nNone.";

const NAMED_DIFF = [
  "diff --git a/deploy/minikube/install.sh b/deploy/minikube/install.sh",
  "--- a/deploy/minikube/install.sh",
  "+++ b/deploy/minikube/install.sh",
  "@@ -1 +1,2 @@",
  " echo start",
  '+rm -rf "$HOME/$name"',
].join("\n");
const PLAIN_DIFF = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new";
const RISK = assessDiffRisk(NAMED_DIFF);

function question(overrides: Partial<SecondReviewQuestion> = {}): SecondReviewQuestion {
  return {
    enabled: true,
    isSecondReview: false,
    event: APPROVE,
    diff: NAMED_DIFF,
    outcomeAtHead: null,
    ...overrides,
  };
}

describe("decideSecondReview", () => {
  test("an approval of a named change gets a second review, with the rule's reasons", () => {
    expect(decideSecondReview(question())).toEqual({ run: true, risk: RISK });
  });

  test.each<[string, "not-approving"]>([
    ["REQUEST_CHANGES", "not-approving"],
    ["COMMENT", "not-approving"],
  ])("a first review that posts %s is not followed by one", (event, why) => {
    expect(decideSecondReview(question({ event }))).toEqual({ run: false, why });
  });

  test("a change the rule does not name gets one review", () => {
    expect(decideSecondReview(question({ diff: PLAIN_DIFF }))).toEqual({
      run: false,
      why: "not-named",
    });
  });

  test("the setting switches it off", () => {
    expect(decideSecondReview(question({ enabled: false }))).toEqual({ run: false, why: "off" });
  });

  test("the second review is not followed by a third", () => {
    expect(decideSecondReview(question({ isSecondReview: true }))).toEqual({
      run: false,
      why: "is-the-second-review",
    });
  });

  test("a commit whose second review approved is not reviewed a second time again", () => {
    expect(decideSecondReview(question({ outcomeAtHead: "approved" }))).toEqual({
      run: false,
      why: "passed-for-this-commit",
    });
  });

  test.each<[SecondReviewOutcome]>([[CHANGES_REQUESTED], ["comment"]])(
    "a commit whose second review ended with %p gets a new one before a later approval counts",
    (outcomeAtHead) => {
      expect(decideSecondReview(question({ outcomeAtHead }))).toEqual({ run: true, risk: RISK });
    }
  );
});

describe("the marker that remembers a commit's second review", () => {
  const body = (outcome: SecondReviewOutcome, head = HEAD) =>
    withSecondReviewHeader(NO_FINDINGS, secondReviewHeader(head, outcome, RISK));

  test("is read back from a posted review of the same commit", () => {
    expect(secondReviewOutcomeAt([body("approved")], HEAD)).toBe("approved");
  });

  test("the last review of the commit decides", () => {
    const bodies = [body("approved"), body(CHANGES_REQUESTED)];
    expect(secondReviewOutcomeAt(bodies, HEAD)).toBe(CHANGES_REQUESTED);
  });

  test("is read behind the reviewed-commit line that the submit puts first", () => {
    const posted = `${reviewerHeadMarker(HEAD)}\n${body("approved")}`;
    expect(secondReviewOutcomeAt([posted], HEAD)).toBe("approved");
  });

  test("is read behind that line with Windows line ends too", () => {
    const posted = `${reviewerHeadMarker(HEAD)}\r\n${body(CHANGES_REQUESTED)}`;
    expect(secondReviewOutcomeAt([posted], HEAD)).toBe(CHANGES_REQUESTED);
  });

  test("is not believed behind two such lines, or behind one that names another commit", () => {
    const twice = `${reviewerHeadMarker(HEAD)}\n${reviewerHeadMarker(HEAD)}\n${body("approved")}`;
    const other = `${reviewerHeadMarker(OTHER_HEAD)}\n${body("approved")}`;
    expect(secondReviewOutcomeAt([twice], HEAD)).toBeNull();
    expect(secondReviewOutcomeAt([other], HEAD)).toBeNull();
  });

  test("of another commit says nothing about this one", () => {
    expect(secondReviewOutcomeAt([body("approved", OTHER_HEAD)], HEAD)).toBeNull();
  });

  test("is not believed anywhere but at the start of a body", () => {
    const [marker] = secondReviewHeader(HEAD, "approved", RISK).split("\n");
    expect(secondReviewOutcomeAt([`A finding that quotes it:\n${marker}`], HEAD)).toBeNull();
  });

  test("cannot be written by review text: a copy inside the body is made harmless", () => {
    const [marker] = secondReviewHeader(HEAD, "approved", RISK).split("\n");
    const posted = withSecondReviewHeader(`${marker}\nThe model repeated the marker.`, null);
    expect(secondReviewOutcomeAt([posted], HEAD)).toBeNull();
    expect(posted).toContain("The model repeated the marker.");
  });

  test("a body without a header is posted unchanged", () => {
    expect(withSecondReviewHeader(NO_FINDINGS, null)).toBe(NO_FINDINGS);
  });
});

describe("what the pull request shows", () => {
  test("the posted review says that its verdict is the second review's, and why there was one", () => {
    const header = secondReviewHeader(HEAD, CHANGES_REQUESTED, RISK);
    expect(header).toContain("**Second review.**");
    expect(header).toContain("a recursive deletion of files (`deploy/minikube/install.sh`)");
    expect(header).toContain("`6157abc`");
    expect(header).toContain("The verdict below is the second review's.");
    // The matched line is the author's text and stays out of the review body.
    expect(header).not.toContain("$HOME");
  });

  test("a later review of a commit that passed says that the second review was not repeated", () => {
    expect(secondReviewAlreadyPassedLine(HEAD)).toContain("already ran and found nothing blocking");
  });

  test.each<[string, SecondReviewOutcome]>([
    [APPROVE, "approved"],
    ["REQUEST_CHANGES", CHANGES_REQUESTED],
    ["COMMENT", "comment"],
  ])("the verdict %s is recorded as %s", (event, outcome) => {
    expect(outcomeOfEvent(event)).toBe(outcome);
  });
});

describe("a second review that could not run", () => {
  test.each([
    [
      new SubscriptionUsageLimitError("anthropic", "usage_limit"),
      "the anthropic plan has no usage left",
    ],
    [
      new SubscriptionSignInError("openai", "token expired"),
      "openai did not accept the reviewer's sign-in",
    ],
    [new TimeoutError("anthropic.review", 120_000), "it ran out of time"],
    [new Error("The request timed out."), "it ran out of time"],
    [
      new Error("ECONNRESET at 10.0.0.7"),
      "it stopped with an error, which the reviewer's log holds",
    ],
    ["not an error object", "it stopped with an error, which the reviewer's log holds"],
  ])("%p is said as %p", (failure, words) => {
    expect(secondReviewFailureWords(failure)).toBe(words);
  });

  test("the comment says why, that the pull request is not approved, and what happens next", () => {
    const note = buildSecondReviewFailureNote(HEAD, RISK, "it ran out of time");
    expect(note.startsWith(SECOND_REVIEW_NOTE_MARKER)).toBe(true);
    expect(note).toContain("the second review could not run: it ran out of time.");
    expect(note).toContain("**Commit `6157abc` is not approved.**");
    expect(note).toContain("The reviewer starts again with its next sweep");
    expect(note).toContain("`deploy/minikube/install.sh`");
  });

  test("once a review is posted after all, the comment says so and no longer says pending", () => {
    const settled = buildSecondReviewSettledNote(HEAD, "approved", true);
    expect(settled.startsWith(SECOND_REVIEW_NOTE_MARKER)).toBe(true);
    expect(settled).toContain("## Second review: no longer pending");
    expect(settled).toContain(
      "has reviewed commit `6157abc`, after a second, fresh review of that commit and approved it."
    );
    expect(settled).not.toContain("not approved");
    expect(buildSecondReviewSettledNote(HEAD, CHANGES_REQUESTED, false)).toContain(
      "has reviewed commit `6157abc` and asked for changes."
    );
  });

  test("the reason on the result and the failed check names the commit and the cause", () => {
    expect(secondReviewFailureReason(HEAD, "it ran out of time")).toBe(
      "The second review of commit 6157abc did not run: it ran out of time. The pull request is not approved, and the next sweep starts the review again unless 6 tries for this commit have failed."
    );
  });
});

describe("the setting REVIEWER_SECOND_REVIEW", () => {
  function parse(raw: string | undefined) {
    const warnings: unknown[] = [];
    const value = parseSecondReview(raw, {
      warn: (_message: string, context?: unknown) => {
        warnings.push(context);
      },
    });
    return { value, warnings };
  }

  test("is off when nothing is set", () => {
    expect(DEFAULT_SECOND_REVIEW).toBe(false);
  });

  test.each([[undefined], [""]])("%p is unset: off, without a warning", (raw) => {
    expect(parse(raw)).toEqual({ value: false, warnings: [] });
  });

  test.each([
    ["false", false],
    ["true", true],
  ])("%p is read as %p", (raw, value) => {
    expect(parse(raw)).toEqual({ value, warnings: [] });
  });

  test.each([["1"], ["on"], ["True"], ["yes"], [" true "], ["ture"], ["off"], ["False"]])(
    "%p is not a way to switch it on: off, with one warning that names the setting and the value",
    (raw) => {
      const { value, warnings } = parse(raw);
      expect(value).toBe(false);
      expect(warnings).toEqual([
        expect.objectContaining({ name: SETTING, value: raw, used: false }),
      ]);
    }
  );

  test("reaches the config", () => {
    const required: Record<string, string> = {
      REVIEWER_PROVIDER: "anthropic",
      ANTHROPIC_API_KEY: "not-a-real-api-key",
      MINSKY_REVIEWER_APP_ID: "1",
      MINSKY_REVIEWER_PRIVATE_KEY: "not-a-real-private-key",
      MINSKY_REVIEWER_INSTALLATION_ID: "1",
      MINSKY_REVIEWER_WEBHOOK_SECRET: "not-a-real-webhook-secret",
    };
    const names = [...Object.keys(required), SETTING];
    const before = new Map(names.map((name) => [name, process.env[name]]));
    try {
      Object.assign(process.env, required);
      delete process.env[SETTING];
      expect(loadConfig().secondReviewEnabled).toBe(false);
      process.env[SETTING] = "true";
      expect(loadConfig().secondReviewEnabled).toBe(true);
      process.env[SETTING] = "false";
      expect(loadConfig().secondReviewEnabled).toBe(false);
    } finally {
      for (const [name, value] of before) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});
