/**
 * Tests for the downside check on permission questions.
 *
 * Every example here is made up. None is a stored question.
 */
import { describe, expect, test } from "bun:test";

import { ValidationError } from "@minsky/domain/errors/index";
import {
  DOWNSIDE_METADATA_KEY,
  isEmptyDownside,
  isPermissionQuestion,
  reservedSubjects,
  validatePermissionQuestionNamesDownside,
  withDownsideMetadata,
} from "./asks-downside-check";

const KIND_APPROVE = "authorization.approve" as const;
const KIND_DECIDE = "direction.decide" as const;
const KIND_NOTIFY = "coordination.notify" as const;

const YES_NO = [
  { label: "Yes", value: "approve" },
  { label: "No", value: "deny" },
];

function refusal(params: Parameters<typeof validatePermissionQuestionNamesDownside>[0]): string {
  try {
    validatePermissionQuestionNamesDownside(params);
  } catch (error) {
    expect(error).toBeInstanceOf(ValidationError);
    return (error as Error).message;
  }
  return "";
}

describe("isEmptyDownside: phrases that name nothing", () => {
  const empty = [
    "",
    "   ",
    "none",
    "None.",
    "n/a",
    "No downside",
    "No real downside.",
    "nothing",
    "Nothing goes wrong.",
    "reversible",
    "It is fully reversible.",
    "Can be undone",
    "This can be undone at any time.",
    "Low risk, easily reverted.",
    "Minimal. I can undo it.",
    "None: the two notes are saved in a local file and can be removed again.",
    "No risk; it only adds a line to my own records and I can take it out.",
    "Harmless, nothing changes for you.",
    "Not much, it is safe.",
    "tbd",
    "unknown",
    "see question",
  ];
  for (const phrase of empty) {
    test(`empty: ${JSON.stringify(phrase)}`, () => {
      expect(isEmptyDownside(phrase)).toBe(true);
    });
  }
});

describe("isEmptyDownside: a real downside passes, short or long", () => {
  const real = [
    "The backup is gone for good.",
    "Cannot be undone: the old folders are deleted.",
    "The old key stops working at once and every client is locked out until the new one is entered.",
    "It costs about 4 dollars on the metered plan.",
    "The live database is down for about a minute and running workers lose their connection.",
    "A private repository appears on your GitHub account, and I may not be able to delete it.",
    "Uses one of your two usage resets.",
    "The reviewer is skipped for this change, so a mistake in it reaches main unreviewed.",
    "No risk to stored data, but Docker is down for a minute and running workers lose their database connection.",
    "Nothing is deleted, but the 29 terminals stop and their unsaved scrollback is lost.",
    "Anyone holding the access token could start reviews that use your plan.",
    "You would get an email for every failed run on main.",
  ];
  for (const phrase of real) {
    test(`real: ${JSON.stringify(phrase)}`, () => {
      expect(isEmptyDownside(phrase)).toBe(false);
    });
  }
});

describe("reservedSubjects", () => {
  test("an amount of money is a reserved subject, the word 'costs' alone is not", () => {
    expect(reservedSubjects("It costs about 3 dollars.")).toContain("money or usage");
    expect(reservedSubjects("It costs $2 per run.")).toContain("money or usage");
    expect(reservedSubjects("It learns what work normally costs.")).toEqual([]);
  });

  test("using a usage reset is reserved, writing a note about resets is not", () => {
    expect(reservedSubjects("This uses one reset.")).toContain("money or usage");
    expect(reservedSubjects("May I note down your two resets? It uses no reset.")).toEqual([]);
  });

  test("a link target and a clause that says the subject is untouched do not count", () => {
    expect(
      reservedSubjects("See [the change](https://github.com/example/repo/commit/abc).")
    ).toEqual([]);
    expect(reservedSubjects("Nothing is deleted. No production change is needed.")).toEqual([]);
    expect(reservedSubjects("The test is about public clients.")).toEqual([]);
  });

  test("names each subject the text mentions", () => {
    expect(reservedSubjects("Delete the folder and rotate the access key on GitHub.")).toEqual([
      "deleting for good",
      "keys or credentials",
      "GitHub or something people outside can see",
    ]);
  });
});

describe("isPermissionQuestion", () => {
  test("authorization.approve is one, with or without options", () => {
    expect(isPermissionQuestion({ kind: KIND_APPROVE })).toBe(true);
    expect(isPermissionQuestion({ kind: KIND_APPROVE, options: YES_NO })).toBe(true);
  });

  test("direction.decide with only yes and no is one", () => {
    expect(isPermissionQuestion({ kind: KIND_DECIDE, options: YES_NO })).toBe(true);
    expect(
      isPermissionQuestion({
        kind: KIND_DECIDE,
        options: [
          { label: "Go ahead", value: "yes" },
          { label: "Leave it", value: "no" },
        ],
      })
    ).toBe(true);
  });

  test("direction.decide with a real alternative is not", () => {
    expect(
      isPermissionQuestion({
        kind: KIND_DECIDE,
        options: [
          { label: "Postgres", value: "postgres" },
          { label: "SQLite", value: "sqlite" },
        ],
      })
    ).toBe(false);
    expect(
      isPermissionQuestion({
        kind: KIND_DECIDE,
        options: [...YES_NO, { label: "Only the first half", value: "first-half" }],
      })
    ).toBe(false);
  });

  test("direction.decide without options, and every other kind, is not", () => {
    expect(isPermissionQuestion({ kind: KIND_DECIDE })).toBe(false);
    expect(isPermissionQuestion({ kind: KIND_NOTIFY })).toBe(false);
    expect(isPermissionQuestion({ kind: "quality.review", options: YES_NO })).toBe(false);
  });
});

describe("validatePermissionQuestionNamesDownside", () => {
  test("refuses a permission question with no downside, and says to do it and report", () => {
    const message = refusal({
      kind: KIND_APPROVE,
      title: "Save two notes in my own records?",
      question: "May I save two notes about the plan in my local records? I can undo it.",
      options: YES_NO,
    });
    expect(message).toContain("downsideIfWrong");
    expect(message).toContain("Do the step");
    expect(message).toContain("one line");
    expect(message).toContain("how to undo it");
  });

  test("refuses an empty phrase the same way", () => {
    const message = refusal({
      kind: KIND_APPROVE,
      title: "Save two notes in my own records?",
      question: "May I save two notes about the plan in my local records?",
      options: YES_NO,
      downsideIfWrong: "None, it is reversible.",
    });
    expect(message).toContain("Do the step");
  });

  test("the refusal lists what still needs a question", () => {
    const message = refusal({
      kind: KIND_APPROVE,
      title: "Tidy my scratch notes?",
      question: "May I tidy my scratch notes?",
      options: YES_NO,
    });
    for (const word of ["for good", "live data", "money", "account", "scope", "protection"]) {
      expect(message).toContain(word);
    }
  });

  test("a question about a reserved subject is told first to keep the question and name the downside", () => {
    const subjects = [
      "May I delete the old backup for good?",
      "May I replace the access key of the connector?",
      "May I create a private repository on your GitHub account?",
      "May I run the migration on the live database?",
      "May I start a paid run for about 3 dollars?",
      "May I sign in to the reviewer account?",
      "May I merge without the review?",
    ];
    for (const question of subjects) {
      const message = refusal({
        kind: KIND_APPROVE,
        title: "Permission needed",
        question,
        options: YES_NO,
        downsideIfWrong: "none",
      });
      expect(message).toContain("still needs asking, so keep the question");
      expect(message).not.toContain("If you can name none, do not ask");
      expect(message).toContain("Only if the step itself does none of these");
    }
  });

  test("a step the tools' own permission check refused passes when the field says so", () => {
    expect(() =>
      validatePermissionQuestionNamesDownside({
        kind: KIND_APPROVE,
        title: "Set a one-time reminder?",
        question: "May I set a one-time reminder for Thursday evening?",
        options: YES_NO,
        downsideIfWrong:
          "The permission check of my tools refused the step, so it cannot happen without your yes.",
      })
    ).not.toThrow();
  });

  test("passes with a real downside named", () => {
    expect(() =>
      validatePermissionQuestionNamesDownside({
        kind: KIND_APPROVE,
        title: "Replace the access key?",
        question: "May I replace the access key of the connector?",
        options: YES_NO,
        downsideIfWrong:
          "The old key stops working at once and every client is locked out until the new one is entered.",
      })
    ).not.toThrow();
  });

  test("direction.decide with only yes and no needs the downside too", () => {
    const message = refusal({
      kind: KIND_DECIDE,
      title: "Rename my scratch file?",
      question: "Should I rename my scratch file?",
      options: YES_NO,
    });
    expect(message).toContain("downsideIfWrong");
  });

  test("direction.decide with real alternatives is left alone", () => {
    expect(() =>
      validatePermissionQuestionNamesDownside({
        kind: KIND_DECIDE,
        title: "Which store?",
        question: "Which store should hold the records?",
        options: [
          { label: "Postgres", value: "postgres" },
          { label: "SQLite", value: "sqlite" },
        ],
      })
    ).not.toThrow();
  });

  test("an approval question without options is refused and told which kind fits", () => {
    const message = refusal({
      kind: KIND_APPROVE,
      title: "Allow one-time pairing for the phone",
      question: "May we add one-time pairing for a phone browser?",
      downsideIfWrong: "A paired phone that is lost can answer questions until it is revoked.",
    });
    expect(message).toContain("options");
    expect(message).toContain(KIND_NOTIFY);
    expect(message).toContain(KIND_DECIDE);
  });

  test("incident questions are never refused: no options, no downside", () => {
    expect(() =>
      validatePermissionQuestionNamesDownside({
        kind: KIND_APPROVE,
        title: "The migration is unapplied and reads fail",
        question: "Authorize applying the pending migration?",
        severity: "incident",
      })
    ).not.toThrow();
    expect(() =>
      validatePermissionQuestionNamesDownside({
        kind: KIND_DECIDE,
        title: "Production is down",
        question: "Roll back now?",
        options: YES_NO,
        severity: "incident",
      })
    ).not.toThrow();
  });

  test("other kinds are never touched", () => {
    expect(() =>
      validatePermissionQuestionNamesDownside({
        kind: KIND_NOTIFY,
        title: "The usage checker was restarted",
        question: "Nothing to do.",
      })
    ).not.toThrow();
  });
});

describe("withDownsideMetadata", () => {
  test("stores the trimmed downside under its key and keeps other metadata", () => {
    expect(withDownsideMetadata({ a: 1 }, "  The key stops working.  ")).toEqual({
      a: 1,
      [DOWNSIDE_METADATA_KEY]: "The key stops working.",
    });
  });

  test("returns the metadata unchanged when there is no downside", () => {
    const metadata = { a: 1 };
    expect(withDownsideMetadata(metadata, undefined)).toBe(metadata);
    expect(withDownsideMetadata(undefined, "  ")).toBeUndefined();
  });
});
