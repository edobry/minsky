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

const DELETING = "deleting for good";
const TIDY_TITLE = "Tidy my scratch notes?";
const TIDY_QUESTION = "May I tidy my scratch notes?";
const RENAME_TITLE = "Rename my scratch file?";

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

describe("isEmptyDownside: a serious downside passes however the sentence begins (review round 2)", () => {
  // Made-up sentences. Each names something that goes wrong, in a shape the
  // first version of the check read as a denial: it begins with "no" or
  // "nothing", says "not reversible", or adds how the step could be undone.
  const real = [
    "The change is not reversible and the old rows are lost.",
    "Not reversible: the migration drops the old column with its values.",
    "No one can sign in until the new key is entered.",
    "No backup exists, so the data is lost.",
    "Nothing can restore the rows once the table is emptied.",
    "None of the forty clients can connect until they get the new token.",
    "No way back once the bucket is emptied.",
    "The old key stops working at once and every client is locked out. I can undo it by restoring the old key.",
    "It could be undone only by restoring last night's copy, which loses a day of entries.",
    "This can be undone only by hand, one record at a time.",
    "It isn't reversible once the invoices are sent to customers.",
    "Never reversible: the vendor keeps the phone number after the transfer.",
    "The folder is hardly recoverable after the cleanup runs.",
    "Deploys pause for the whole team while the flag flips. I can revert it afterwards.",
    "The mail goes out to 300 people and cannot be recalled.",
    "No downside for you, the team loses the staging box for a day.",
    "Reversible in theory, but the search index takes six hours to rebuild.",
    "Nothing is lost except the last hour of logs on the old host.",
    "Safe for the stored data; the dashboard shows stale numbers until the next sync.",
    "No review happens before the change reaches main.",
    "Not much: one paid seat is added to the plan, about 20 dollars a month.",
    "I can undo it, though the published package version stays visible to everyone.",
    "Nobody can read the old reports after the rename breaks their links.",
    "No more than a minute of downtime, during which running jobs fail.",
    "Not reversible.",
    "Cannot be undone.",
    "Spends about 2 dollars.",
    "The service restarts.",
  ];
  for (const phrase of real) {
    test(`real: ${JSON.stringify(phrase)}`, () => {
      expect(isEmptyDownside(phrase)).toBe(false);
    });
  }

  // The other kind: every one of these denies a downside or only says the
  // step can be taken back, in words the examples above come close to.
  const empty = [
    "No.",
    "No, none.",
    "None at all.",
    "None that I can see.",
    "Nothing really.",
    "No downside that I can think of.",
    "Not really, it can be reverted.",
    "No risk at all, it is easily reversible.",
    "It only adds a line to my own records and can be removed again.",
    "I can undo it by taking the line out again.",
    "It is reversible and nothing is lost.",
    "Fully reversible; I can restore it at any time.",
    "No data is lost and nothing changes for anyone.",
    "Nothing bad, it is safe.",
    "Trivial.",
    "Zero risk.",
    "Easy to undo.",
    "Harmless and easily reverted.",
    "Could be reverted later.",
    "We can always roll it back.",
    "Not sure.",
    "N/A",
    "It is not irreversible.",
    "No clients are affected.",
    "Should be fine.",
    "It adds a note to my records. I can remove it.",
  ];
  for (const phrase of empty) {
    test(`empty: ${JSON.stringify(phrase)}`, () => {
      expect(isEmptyDownside(phrase)).toBe(true);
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

  test("deletion in other words is still deletion", () => {
    for (const text of [
      "May I remove the old backups from disk?",
      "May I remove the folder for good?",
      "May I wipe the cache volume?",
      "May I purge the old rows?",
      "May I truncate the events table?",
      "May I overwrite the saved copy?",
      "May I force-push the branch?",
      "May I get rid of the old exports?",
      "May I clear out the archive?",
      "May I empty the trash?",
      "May I throw away the old snapshots?",
      "May I destroy the test volume?",
    ]) {
      expect(reservedSubjects(text)).toContain(DELETING);
    }
  });

  test("a question that suggests the deletion keeps its subject", () => {
    expect(reservedSubjects("Why not delete the old backups?")).toContain(DELETING);
    expect(reservedSubjects("Should we not purge the old rows first?")).toContain(DELETING);
  });

  test("opening a pull request and merging an approved one are not the GitHub subject", () => {
    for (const text of [
      "Merge the approved pull request on GitHub?",
      "PR #12 is approved and its checks passed. Merge it into the public repository?",
      "Open a pull request on GitHub for the branch?",
    ]) {
      expect(reservedSubjects(text)).toEqual([]);
    }
  });

  test("GitHub settings, publishing, sending outside and an unapproved merge still are", () => {
    for (const text of [
      "Change the GitHub settings so merged branches stay?",
      "Merge the approved pull request and then publish the package?",
      "Send the summary to the customer?",
      "Merge the pull request on GitHub? It is not approved.",
    ]) {
      expect(reservedSubjects(text).join()).toContain("GitHub");
    }
  });

  test("names each subject the text mentions", () => {
    expect(reservedSubjects("Delete the folder and rotate the access key on GitHub.")).toEqual([
      DELETING,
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

  test("direction.decide with boolean values is one", () => {
    expect(
      isPermissionQuestion({
        kind: KIND_DECIDE,
        options: [
          { label: "Yes", value: true },
          { label: "No", value: false },
        ],
      })
    ).toBe(true);
    expect(
      isPermissionQuestion({
        kind: KIND_DECIDE,
        options: [
          { label: "Do it", value: true },
          { label: "Leave it", value: false },
        ],
      })
    ).toBe(true);
  });

  test("direction.decide with yes and no labels is one, whatever follows the word", () => {
    const shapes = [
      ["Yes, go ahead", "No, leave it"],
      ["Yes - rename it", "No - keep the name"],
      ["Yes.", "No."],
      ["yes please", "no thanks"],
      ["Yep", "Nope"],
      ["Approve", "Decline"],
      ["Go ahead", "Don't"],
      ["OK", "Not now"],
    ];
    for (const [yes, no] of shapes) {
      // `asks.create` copies a missing value from the label, so both shapes occur.
      expect(
        isPermissionQuestion({ kind: KIND_DECIDE, options: [{ label: yes }, { label: no }] })
      ).toBe(true);
      expect(
        isPermissionQuestion({
          kind: KIND_DECIDE,
          options: [
            { label: yes, value: yes },
            { label: no, value: no },
          ],
        })
      ).toBe(true);
    }
  });

  test("two declines, or two alternatives that only begin like yes and no, are not one", () => {
    expect(
      isPermissionQuestion({
        kind: KIND_DECIDE,
        options: [{ label: "No, leave it" }, { label: "Not now" }],
      })
    ).toBe(false);
    expect(
      isPermissionQuestion({
        kind: KIND_DECIDE,
        options: [{ label: "No-downtime path" }, { label: "Rolling restart" }],
      })
    ).toBe(false);
    expect(
      isPermissionQuestion({
        kind: KIND_DECIDE,
        options: [
          { label: "Yes, go ahead" },
          { label: "No, leave it" },
          { label: "Only the first half" },
        ],
      })
    ).toBe(false);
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

  test("two different yes options are a choice", () => {
    const choices = [
      ["Do it now", "Do it after the release"],
      ["Yes, with the small fix", "Yes, with the full rewrite", "No"],
      ["Approve option A", "Approve option B", "Reject both"],
    ];
    for (const labels of choices) {
      const options = labels.map((label) => ({ label, value: label }));
      expect(isPermissionQuestion({ kind: KIND_DECIDE, options })).toBe(false);
    }
    expect(
      isPermissionQuestion({
        kind: KIND_DECIDE,
        options: [
          { label: "Yes, patch it", value: "patch" },
          { label: "Yes, rewrite it", value: "rewrite" },
          { label: "No", value: false },
        ],
      })
    ).toBe(false);
  });

  test("a no that names an alternative is a choice", () => {
    const alternatives = [
      "No, use the other library",
      "No - split it into two pull requests",
      "Don't rename it, add an alias",
      "Not now, do the import first",
      "Cancel the export and print the page instead",
      "Leave it in draft for the team to edit",
      "No, keep both and merge them later",
    ];
    for (const label of alternatives) {
      expect(
        isPermissionQuestion({ kind: KIND_DECIDE, options: [{ label: "Yes" }, { label }] })
      ).toBe(false);
      // A false or "no" value does not turn an alternative into a bare no.
      expect(
        isPermissionQuestion({
          kind: KIND_DECIDE,
          options: [
            { label: "Yes", value: true },
            { label, value: false },
          ],
        })
      ).toBe(false);
    }
  });

  test("one yes beside declines that only say no, not now or cancel is a permission question", () => {
    const declines = [
      ["No", "Not now"],
      ["No, not yet", "Cancel"],
      ["No - keep it as is"],
      ["Leave it as it is"],
      ["Do not delete"],
      ["Don't do it yet"],
      ["No thanks.", "Hold off for now"],
    ];
    for (const labels of declines) {
      const options = [{ label: "Yes, go ahead" }, ...labels.map((label) => ({ label }))];
      expect(isPermissionQuestion({ kind: KIND_DECIDE, options })).toBe(true);
    }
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
      title: TIDY_TITLE,
      question: TIDY_QUESTION,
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

  test("a deletion asked in other words is never told to go ahead", () => {
    for (const question of [
      "May I remove the old backups from disk?",
      "Why not delete the old backups?",
      "May I truncate the events table?",
    ]) {
      const message = refusal({
        kind: KIND_APPROVE,
        title: "Permission needed",
        question,
        options: YES_NO,
        downsideIfWrong: "none",
      });
      expect(message).toContain("still needs asking, so keep the question");
      expect(message).not.toContain("If you can name none, do not ask");
    }
  });

  test("a field that reads as a denial is told to begin with what goes wrong", () => {
    const message = refusal({
      kind: KIND_APPROVE,
      title: TIDY_TITLE,
      question: TIDY_QUESTION,
      options: YES_NO,
      downsideIfWrong: "None, it is reversible.",
    });
    expect(message).toContain("reads as");
    expect(message).toContain("Begin with what goes wrong");
  });

  test("the refusal says the question itself must state the downside", () => {
    const message = refusal({
      kind: KIND_APPROVE,
      title: TIDY_TITLE,
      question: TIDY_QUESTION,
      options: YES_NO,
    });
    expect(message).toContain("in the question too");
  });

  test("direction.decide with yes and no labels needs the downside too", () => {
    const message = refusal({
      kind: KIND_DECIDE,
      title: RENAME_TITLE,
      question: "Should I rename my scratch file?",
      options: [{ label: "Yes, go ahead" }, { label: "No, leave it" }],
    });
    expect(message).toContain("downsideIfWrong");
    expect(
      refusal({
        kind: KIND_DECIDE,
        title: RENAME_TITLE,
        question: "Should I rename my scratch file?",
        options: [
          { label: "Yes", value: true },
          { label: "No", value: false },
        ],
      })
    ).toContain("downsideIfWrong");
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
      title: RENAME_TITLE,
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
