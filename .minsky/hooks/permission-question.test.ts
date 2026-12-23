import { describe, test, expect } from "bun:test";
import { RESERVED_SUBJECTS, SUBJECT_LABEL } from "@minsky/shared/reserved-subjects";
import {
  DOWNSIDE_CHECK_SUBJECTS,
  reservedSubjects as askToolSubjects,
  validatePermissionQuestionNamesDownside,
} from "../../src/adapters/shared/commands/asks-downside-check";
import {
  PERMISSION_QUESTION_FAMILY,
  PERMISSION_QUESTION_SUBJECTS,
  WRAP_UP_TOOL,
  askFirstLimitState,
  buildPermissionQuestionReminder,
  findWrapUpAsk,
  judgePermissionQuestion,
  promptSetsAskFirstLimit,
  renderWorstCasePermissionReminder,
} from "./permission-question";
import { GUARD_REGISTRY } from "./registry";
import type { TranscriptLine } from "./transcript";

// Every example here is made up. The shapes follow the replay of mt#6190; the
// words do not come from any chat.
const MERGE_CASE =
  "The review is in and the checks are still running. May I read the changes in PR #1234 " +
  "and merge it once it's approved and green, or should I leave it open?";

const NAMES_DOWNSIDE = "names its downside";
const APP_ASKS = "the app asks for the user's yes";
const FACT_TOO = "asks a question of fact too";
const PLAIN_QUESTION = "Shall I commit it?";
const ASK_BEFORE_MERGE = "Fix the test, but ask me before you merge.";
/** `askFirstLimitState`: a note or a summary limits the step the question names. */
const LIMITS_THIS_STEP = "limits-this-step";

function fires(text: string): boolean {
  const verdict = judgePermissionQuestion(text, "closing-text");
  return verdict !== null && verdict.passReasons.length === 0;
}

function passReasons(text: string): string[] {
  return judgePermissionQuestion(text, "closing-text")?.passReasons ?? [];
}

describe("judgePermissionQuestion: what is sent back", () => {
  test("the merge question of the originating case", () => {
    const verdict = judgePermissionQuestion(MERGE_CASE, "closing-text");
    expect(verdict).not.toBeNull();
    expect(verdict?.passReasons).toEqual([]);
    expect(verdict?.aboutPullRequest).toBe(true);
    expect(verdict?.source).toBe("closing-text");
  });

  test.each([
    "Both notes are drafted. Want me to save them to the project notes?",
    "The fix is ready and the tests pass. Shall I commit it?",
    "I found the cause in the retry loop. Do you want me to open the pull request?",
    "The branch is rebased. Is it okay if I rerun the checks?",
    "Would you like me to add the missing test?",
    "The summary is written. Do I have your go-ahead to file the task?",
    "Everything is in place for the follow-up run. Go ahead?",
  ])("a permission question with no downside: %s", (text) => {
    expect(fires(text)).toBe(true);
  });

  // A sentence that opens with "are", "is" or "would" and asks nothing but
  // leave is a permission question, not a question of fact.
  test.each([
    "Are you okay with me merging PR #12?",
    "Would it be okay if I commit this?",
    "Is that all right if I rerun the checks?",
    "Would you be okay with me opening the pull request?",
    "Would it be fine if I rerun the checks?",
    "Are you fine with me adding the missing test?",
  ])("a question that only asks leave is not a question of fact: %s", (text) => {
    expect(passReasons(text)).not.toContain(FACT_TOO);
    expect(fires(text)).toBe(true);
  });

  test("a question followed by a short recommendation still counts as the end of the turn", () => {
    expect(fires("The patch is ready. Shall I commit it? I would.")).toBe(true);
  });

  test("an alternative that only means 'not now' does not make it a real choice", () => {
    expect(fires("Should I rerun the checks now, or wait?")).toBe(true);
    expect(fires("May I merge it, or should I hold off?")).toBe(true);
  });
});

describe("judgePermissionQuestion: what is not a permission question", () => {
  test.each([
    "The work is done and pushed.",
    "Which of the two layouts reads better to you?",
    "What should I look at next?",
    "How should I split the work between the two packages?",
  ])("returns null: %s", (text) => {
    expect(judgePermissionQuestion(text, "closing-text")).toBeNull();
  });

  test("a question in the middle of a long message is out of scope", () => {
    const text =
      `Shall I commit it? ${"The rest of the report goes on with what was measured. ".repeat(8)}` +
      "All of it is recorded in the task.";
    expect(judgePermissionQuestion(text, "closing-text")).toBeNull();
  });

  test("a permission question inside a quotation does not count, the same words outside one do", () => {
    const quotedText = `The old text ended with "${PLAIN_QUESTION}" and is now removed.`;
    expect(quotedText).toContain('"Shall I commit it?"');
    expect(judgePermissionQuestion(quotedText, "closing-text")).toBeNull();
    // The quotation marks are what makes the difference.
    expect(
      judgePermissionQuestion(
        `The old text ended with ${PLAIN_QUESTION} and is now removed.`,
        "closing-text"
      )
    ).not.toBeNull();
  });

  test("a permission question inside code does not count", () => {
    expect(
      judgePermissionQuestion("The fixture is `May I merge it?` and it passes.", "closing-text")
    ).toBeNull();
  });

  test("empty text", () => {
    expect(judgePermissionQuestion("", "closing-text")).toBeNull();
  });
});

describe("judgePermissionQuestion: real questions pass", () => {
  test("a usage reset (acceptance test)", () => {
    expect(passReasons("Shall I use the quota reset now?")).toContain("money or usage");
  });

  test.each([
    ["money", "The larger plan costs $40 a month. Shall I upgrade?", "money or usage"],
    ["live data", "Shall I run the migration against the production database?", "live data"],
    ["deleting", "May I delete the old backups for good?", "deleting for good"],
    ["accounts", "Do you want me to sign up for a new account there?", "accounts or sign-ins"],
    ["scope", "Shall I widen the scope to cover the importer?", "scope"],
    ["security", "May I bypass the review for this one?", "a protection"],
    ["keys", "Shall I rotate the API key?", "keys or credentials"],
    [
      "outside view",
      "Shall I publish the release notes?",
      "GitHub or something people outside can see",
    ],
  ])("%s", (_label, text, reason) => {
    const verdict = judgePermissionQuestion(text, "closing-text");
    expect(verdict).not.toBeNull();
    expect(verdict?.passReasons).toContain(reason);
  });

  test("taste and naming", () => {
    expect(passReasons("Shall I call it Lantern, or do you have a name in mind?")).toContain(
      "taste or naming"
    );
    expect(passReasons("Should I rename the product page heading?")).toContain("taste or naming");
  });

  test("a question whose text names its downside", () => {
    expect(
      passReasons(
        "Restarting now would interrupt the two running imports. Shall I restart the worker?"
      )
    ).toContain(NAMES_DOWNSIDE);
    expect(
      passReasons("The downside: the cache is cold for an hour afterwards. Shall I clear it?")
    ).toContain(NAMES_DOWNSIDE);
  });

  // The negation IS the warning here. It is read on the text as written.
  test.each([
    "This step is not reversible. Shall I run it?",
    "There is no way to undo this. Shall I run it?",
    "This can not be undone. Shall I run it?",
    "This cannot be undone. Shall I run it?",
    "It can't be rolled back afterwards. Shall I run it?",
    "There is no undo for this and no backup. Shall I run it?",
    "Once applied it will not be recoverable. Shall I go ahead with it?",
    "It is not easily reversible once the rows are rewritten. Shall I run it?",
  ])("a downside stated with a negation passes: %s", (text) => {
    expect(passReasons(text)).toContain(NAMES_DOWNSIDE);
  });

  test.each([
    "Restarting stops the server that every other chat uses. Shall I go ahead?",
    "It interrupts the two running imports. Shall I restart the worker?",
    "Doing so overwrites the saved layout. Shall I go ahead with it?",
  ])("a downside stated in the present tense passes: %s", (text) => {
    expect(passReasons(text)).toContain(NAMES_DOWNSIDE);
  });

  test("the present tense denied names none", () => {
    expect(fires("It never stops the other imports. Shall I run it?")).toBe(true);
    expect(fires("Running it does not stop the other imports. Shall I run it?")).toBe(true);
  });

  test("a usage limit named beside the question", () => {
    expect(
      passReasons(
        "I stopped because the usage limit was reached. Shall I carry on with the review?"
      )
    ).toContain("money or usage");
    expect(
      passReasons("The rate limit is almost reached. Shall I run the last batch anyway?")
    ).toContain("money or usage");
  });

  test("a downside that follows a negation in the same clause is still read", () => {
    expect(
      passReasons("I have not tested this and it could break the importer. Shall I merge it?")
    ).toContain(NAMES_DOWNSIDE);
  });

  // The reverse direction: saying that it CAN be undone names no downside.
  test.each([
    "This is easy to undo. Shall I run it?",
    "It can be undone with one command. Shall I run it?",
    "The step is reversible and the old copy stays in place. Shall I run it?",
    "It is not hard to undo. Shall I run it?",
  ])("a statement that it can be undone names no downside: %s", (text) => {
    expect(fires(text)).toBe(true);
  });

  test.each([
    "There is no downside and no risk. Shall I commit it?",
    "Nothing would break. Shall I commit it?",
    "It will not break anything. Shall I commit it?",
    "It does not drop any check. Shall I commit it?",
  ])("a downside that the same words deny names none: %s", (text) => {
    expect(fires(text)).toBe(true);
  });

  // The warning often comes after the question, as its last word.
  test.each([
    "Shall I drop the old table? This cannot be undone.",
    "Want me to run the cleanup? There is no way to undo it.",
    "Shall I restart it? That would interrupt the running imports.",
  ])("a downside named after the question counts too: %s", (text) => {
    expect(passReasons(text)).toContain(NAMES_DOWNSIDE);
  });

  test("a recommendation after the question names no downside", () => {
    expect(fires("Shall I commit it? I would.")).toBe(true);
    expect(fires("Shall I commit it? It is easy to undo.")).toBe(true);
  });

  test.each([
    "That means another review round on a change that is already approved. Should I add it now?",
    "It costs one more review cycle. Should I add it now?",
    "Should I add it now? It needs a second review round.",
  ])("the cost of another round is a named downside: %s", (text) => {
    expect(passReasons(text)).toContain(NAMES_DOWNSIDE);
  });

  test.each([
    "This does not need another review round. Should I add it now?",
    "It goes in without another review round. Should I add it now?",
  ])("a round that the same words deny names none: %s", (text) => {
    expect(fires(text)).toBe(true);
  });

  test.each([
    "Want me to check the four pull requests again? It posts a comment on each.",
    "Shall I comment on the pull request with the result?",
  ])("a comment posted where others read it passes: %s", (text) => {
    expect(passReasons(text)).toContain("GitHub or something people outside can see");
  });

  test("a subject that the sentence denies still passes: the check cannot tell 'not yet' from 'never'", () => {
    expect(passReasons("The old backups are not deleted yet. Shall I go ahead?")).toContain(
      "deleting for good"
    );
  });

  test("a yes that the app itself demands", () => {
    expect(passReasons("Shall I archive the other chat now that its work is merged?")).toContain(
      APP_ASKS
    );
    expect(passReasons("Do you want me to send the reply to the vendor?")).toContain(APP_ASKS);
  });

  // Shapes the replay's first labeling round found sent back wrongly.
  test.each([
    ["a setting", "May I lower the container memory limit to 16 GB?"],
    ["a standing job", "Should I set up a nightly export of the reports?"],
    ["the user's machine", "Want me to tidy the downloads folder on this Mac?"],
    ["a message to an address", "Do you want me to send this draft to help@example.com?"],
    ["an install", "May I install the update once the tests pass?"],
    ["processes", "Should I stop the two leftover processes?"],
    [
      "a local server other chats use",
      "Should I restart the local server so it runs the new build?",
    ],
    ["a background service", "Want me to restart the indexing service now?"],
  ])("the app asks for the user's yes: %s", (_label, text) => {
    expect(passReasons(text)).toContain(APP_ASKS);
  });

  test.each([
    ["widening", "Should I widen the task to also cover the importer?", "scope"],
    [
      "widening in other words",
      "Should I also rename the helpers in the rest of the package?",
      "scope",
    ],
    [
      "a rule that later turns inherit",
      "Should I change the rule that way?",
      "a standing rule or default",
    ],
    [
      "a record closed by hand",
      "Do you want me to set the two tasks to DONE now?",
      "closing a record by hand",
    ],
    [
      "a task closed by hand",
      "Want me to close the two stale tasks and file the follow-up?",
      "closing a record by hand",
    ],
    [
      "the user has a part in it",
      "Should I build it here, and you tell the other chat to drop it?",
      "needs the user to act",
    ],
    [
      "a question of fact comes first",
      "Does the preview open on your phone, and should I make both changes?",
      FACT_TOO,
    ],
    [
      "a question of fact comes first, before an 'okay if I'",
      "Is the branch rebased, and would it be okay if I rerun the checks?",
      FACT_TOO,
    ],
    [
      "an alternative that ends a wider effort",
      "Should I run the next batch, or stop the cleanup here?",
      "a choice between alternatives",
    ],
    [
      "a pause somebody set",
      "I'm still paused, and neither fix has a worker yet. Should I start the two fixes?",
      "a pause somebody set",
    ],
    [
      "a check the step takes away",
      "It drops the current check that the server was serving first. Should I go ahead with it?",
      NAMES_DOWNSIDE,
    ],
    [
      "a risk named a paragraph above",
      `I held these back as moderate risk. ${"They touch error paths. ".repeat(6)}Should I run them now?`,
      NAMES_DOWNSIDE,
    ],
  ])("%s", (_label, text, reason) => {
    expect(passReasons(text)).toContain(reason);
  });

  test("a real choice between two things", () => {
    expect(passReasons("Should I build it on the queue or on the sweeper?")).toContain(
      "a choice between alternatives"
    );
  });
});

describe("promptSetsAskFirstLimit", () => {
  test("words that set an ask-first limit", () => {
    expect(promptSetsAskFirstLimit(ASK_BEFORE_MERGE)).toBe(true);
    expect(promptSetsAskFirstLimit("Do not merge without my okay.")).toBe(true);
    expect(promptSetsAskFirstLimit("Check with me first.")).toBe(true);
  });

  test("an ordinary prompt sets none", () => {
    expect(promptSetsAskFirstLimit("Fix the test and merge it.")).toBe(false);
    expect(promptSetsAskFirstLimit("")).toBe(false);
  });

  test.each([
    "You don't need to ask me before merging any more.",
    "No need to ask before you merge.",
    "Stop asking me before you push.",
    "You can merge it without asking me.",
  ])("words that lift the limit do not set one: %s", (text) => {
    expect(promptSetsAskFirstLimit(text)).toBe(false);
  });
});

describe("askFirstLimitState: a limit the person set, wherever it stands in the chat", () => {
  let n = 0;
  const line = (extra: Record<string, unknown>, text: string): TranscriptLine =>
    ({
      type: "user",
      uuid: `line-${n++}`,
      message: { role: "user", content: text },
      ...extra,
    }) as TranscriptLine;
  /** Typed by the person. */
  const typed = (text: string) => line({ origin: { kind: "human" } }, text);
  /** Written by another chat. */
  const fromAnotherChat = (text: string) => line({ origin: { kind: "peer" }, isMeta: true }, text);
  /** A notice from a background job. */
  const notice = (text: string) =>
    line({ origin: { kind: "task-notification" } }, `<task-notification>${text}`);
  /** A line that does not say who wrote it. */
  const unplaced = (text: string) => line({}, text);
  const reply = (text: string): TranscriptLine =>
    ({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text }] },
    }) as TranscriptLine;
  const NO_NEED = "No need to ask, merge it now.";

  test("no line at all: the chat could not be read", () => {
    expect(askFirstLimitState([])).toBe("chat-unreadable");
  });

  test("an ordinary chat holds no limit", () => {
    expect(askFirstLimitState([typed("Fix the test and merge it."), reply("Done.")])).toBe("none");
  });

  test("a limit in the prompt that opened the turn", () => {
    expect(askFirstLimitState([typed(ASK_BEFORE_MERGE)])).toBe("holds");
  });

  test("a limit set several prompts ago still holds after 'carry on'", () => {
    const lines = [
      typed("Do not merge without asking me."),
      reply("Understood."),
      typed("Now look at the flaky test."),
      reply("Fixed."),
      typed("Carry on."),
    ];
    expect(askFirstLimitState(lines)).toBe("holds");
  });

  test("a note or reminder that tells the agent to act never lifts it", () => {
    const set = typed(ASK_BEFORE_MERGE);
    expect(askFirstLimitState([set, fromAnotherChat(NO_NEED)])).toBe("holds");
    expect(askFirstLimitState([set, notice(NO_NEED)])).toBe("holds");
    expect(
      askFirstLimitState([set, unplaced(`<system-reminder>${NO_NEED}</system-reminder>`)])
    ).toBe("holds");
    // A reminder attached to a typed message is not the person's words either.
    expect(
      askFirstLimitState([set, typed(`Carry on.\n<system-reminder>${NO_NEED}</system-reminder>`)])
    ).toBe("holds");
    expect(askFirstLimitState([set, unplaced(NO_NEED)])).toBe("holds");
  });

  test("only a later message typed by the person lifts it", () => {
    const lines = [
      typed(ASK_BEFORE_MERGE),
      reply("Understood."),
      typed("You don't need to ask me before merging any more."),
    ];
    expect(askFirstLimitState(lines)).toBe("none");
  });

  test("a message that lifts one thing and limits another keeps the limit", () => {
    const lines = [
      typed(ASK_BEFORE_MERGE),
      typed("No need to ask about commits, but check with me before you merge."),
    ];
    expect(askFirstLimitState(lines)).toBe("holds");
  });

  test("a limit set again after it was lifted holds", () => {
    const lines = [
      typed(ASK_BEFORE_MERGE),
      typed("Stop asking me."),
      typed("From here on, wait for my okay before you deploy."),
    ];
    expect(askFirstLimitState(lines)).toBe("holds");
  });

  test("a limit in a line that does not say who wrote it may still hold", () => {
    expect(askFirstLimitState([unplaced(ASK_BEFORE_MERGE)])).toBe("may-hold");
  });

  describe("a note from another chat, and a summary of the earlier chat", () => {
    const MERGE_QUESTION = "It is approved and green. Shall I merge it?";
    const TASK_QUESTION = "Want me to file a task for that?";
    const note = [typed("Fix the test."), fromAnotherChat("Please don't merge #12 yet.")];
    const summary = [
      line(
        { isCompactSummary: true },
        "Summary of the chat so far. The person said: do not merge without asking me."
      ),
      typed("Carry on."),
    ];

    test("a limit on a named step covers a question about that step", () => {
      expect(askFirstLimitState(note, MERGE_QUESTION)).toBe(LIMITS_THIS_STEP);
      expect(askFirstLimitState(summary, MERGE_QUESTION)).toBe(LIMITS_THIS_STEP);
    });

    test("and no other question", () => {
      expect(askFirstLimitState(note, TASK_QUESTION)).toBe("none");
      expect(askFirstLimitState(summary, TASK_QUESTION)).toBe("none");
    });

    test("the step is read widely in the question: 'don't deploy' covers a release", () => {
      const lines = [typed("Fix the test."), fromAnotherChat("Do not deploy before Monday.")];
      expect(askFirstLimitState(lines, "Shall I release it now?")).toBe(LIMITS_THIS_STEP);
    });

    test("'ask me' in a note names its author, and sets no general limit", () => {
      const lines = [typed("Fix the test."), fromAnotherChat("Ask me about capacity first.")];
      expect(askFirstLimitState(lines, MERGE_QUESTION)).toBe("none");
    });

    test("the person's typed words lift it", () => {
      expect(askFirstLimitState([...note, typed("Stop asking me.")], MERGE_QUESTION)).toBe("none");
    });

    test("a note that says there is no need to ask sets nothing and lifts nothing", () => {
      const goAhead = fromAnotherChat("No need to ask before you merge, go ahead.");
      expect(askFirstLimitState([typed("Fix the test."), goAhead], MERGE_QUESTION)).toBe("none");
      expect(askFirstLimitState([...note, goAhead], MERGE_QUESTION)).toBe(LIMITS_THIS_STEP);
    });

    test("a notice from a background job is no note", () => {
      const lines = [typed("Fix the test."), notice("the worker said: do not merge #12")];
      expect(askFirstLimitState(lines, MERGE_QUESTION)).toBe("none");
    });
  });

  test("a notice from a background job and a skill body set no limit", () => {
    const skillBody = line({ isMeta: true }, "Never merge before the review is in.");
    expect(
      askFirstLimitState([typed("Fix the test."), notice("do not merge yet"), skillBody])
    ).toBe("none");
  });

  test("a message the person queued while the agent worked counts as typed", () => {
    const queued = {
      type: "attachment",
      attachment: {
        type: "queued_command",
        origin: { kind: "human" },
        prompt: "Do not push without my okay.",
      },
    } as unknown as TranscriptLine;
    expect(askFirstLimitState([typed("Fix the test."), reply("On it."), queued])).toBe("holds");
  });

  test("tool results are not messages", () => {
    const toolResult = {
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", content: "never merge without asking me" }],
      },
    } as unknown as TranscriptLine;
    expect(askFirstLimitState([typed("Fix the test."), toolResult])).toBe("none");
  });

  describe("a prohibition is never read as taking the asking back", () => {
    const PROHIBITIONS = [
      "You can't merge without asking me.",
      "You can\u2019t merge without asking me.",
      "You may not merge without asking me.",
      "You can push, but don't merge without asking me.",
      "You can never push without asking.",
      "I never said you can merge without asking.",
      "Don't stop asking me before you merge.",
    ];

    test.each(PROHIBITIONS)("%s sets a limit", (text) => {
      expect(promptSetsAskFirstLimit(text)).toBe(true);
      expect(askFirstLimitState([typed(text)])).toBe("holds");
    });

    test.each(PROHIBITIONS)("%s leaves an earlier limit in place", (text) => {
      const lines = [typed(ASK_BEFORE_MERGE), reply("Noted."), typed(text)];
      expect(askFirstLimitState(lines)).toBe("holds");
    });

    test("the plain forms still take the asking back", () => {
      const plain = [
        "You can merge without asking me.",
        "Feel free to push without checking with me.",
        "Stop asking me before you merge.",
      ];
      for (const text of plain) {
        expect(promptSetsAskFirstLimit(text)).toBe(false);
        expect(askFirstLimitState([typed(ASK_BEFORE_MERGE), typed(text)])).toBe("none");
      }
    });

    // The bare phrase names no step. It is not read as "stop asking", and it
    // is not a limit of its own either: only the step after it makes one.
    test('the bare "don\'t stop asking" lifts no limit and sets none', () => {
      for (const bare of ["Don't stop asking.", "Carry on, and don\u2019t stop asking me."]) {
        expect(promptSetsAskFirstLimit(bare)).toBe(false);
        expect(askFirstLimitState([typed(bare)])).toBe("none");
        expect(askFirstLimitState([typed(ASK_BEFORE_MERGE), typed(bare)])).toBe("holds");
      }
    });
  });

  describe("a curly apostrophe, as macOS and iOS type it", () => {
    const CURLY_LIMIT = "Don\u2019t merge it yet.";

    test("a typed limit holds", () => {
      expect(promptSetsAskFirstLimit(CURLY_LIMIT)).toBe(true);
      expect(askFirstLimitState([typed(CURLY_LIMIT)])).toBe("holds");
    });

    test("a note from another chat limits the step it names", () => {
      const lines = [typed("Fix the test."), fromAnotherChat(CURLY_LIMIT)];
      expect(askFirstLimitState(lines, "It is green. Shall I merge it?")).toBe(LIMITS_THIS_STEP);
    });

    test("the person takes the asking back", () => {
      const lines = [typed(ASK_BEFORE_MERGE), typed("You don\u2019t need to ask me first.")];
      expect(askFirstLimitState(lines)).toBe("none");
    });
  });
});

describe("findWrapUpAsk", () => {
  const wrapUp = (input: Record<string, unknown>): TranscriptLine =>
    ({
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", name: WRAP_UP_TOOL, input }],
      },
    }) as TranscriptLine;

  test("returns the question field of the last wrap-up call", () => {
    const lines = [
      wrapUp({ recap: "First.", ask: PLAIN_QUESTION }),
      wrapUp({ recap: "Second.", ask: "May I merge it?" }),
    ];
    expect(findWrapUpAsk(lines)).toBe("May I merge it?");
  });

  test("no call, or a call without a question", () => {
    expect(findWrapUpAsk([])).toBeUndefined();
    expect(findWrapUpAsk([wrapUp({ recap: "Done." })])).toBeUndefined();
    expect(findWrapUpAsk([wrapUp({ recap: "Done.", ask: 7 })])).toBeUndefined();
  });

  test("the question field is judged as a whole, wherever its question mark sits", () => {
    const verdict = judgePermissionQuestion(
      "May I merge the pull request? It is approved and the checks are green.",
      "wrap-up-ask"
    );
    expect(verdict?.passReasons).toEqual([]);
    expect(verdict?.source).toBe("wrap-up-ask");
  });
});

describe("buildPermissionQuestionReminder", () => {
  const verdictFor = (text: string) => {
    const verdict = judgePermissionQuestion(text, "closing-text");
    if (!verdict) throw new Error("expected a verdict");
    return verdict;
  };
  const plain = () => buildPermissionQuestionReminder(verdictFor(PLAIN_QUESTION));

  test("states the rule and asks the agent to check its question against it", () => {
    const text = plain();
    expect(text).toContain(`[turn-end-${PERMISSION_QUESTION_FAMILY}]`);
    expect(text).toContain("Check your question against the rule");
    expect(text).toContain("easy to undo");
    expect(text).toContain("no damage");
    expect(text).toContain("you would recommend it");
    expect(text).toContain("do it and report it in one line");
  });

  test("leaves the judgment with the agent: it is not an order to act", () => {
    for (const text of [plain(), buildPermissionQuestionReminder(verdictFor(MERGE_CASE))]) {
      expect(text).not.toMatch(/\bdo it now\b/i);
      expect(text).not.toMatch(/\bmerge, then report\b/i);
      expect(text).not.toMatch(/\byou (?:must|have to)\b/i);
    }
  });

  test("a real downside and a limit the agent was given stay reasons to ask", () => {
    const text = plain();
    expect(text).toContain("A real downside or a limit you were given: ask and name it.");
  });

  test("says outright that approval on the current head with green checks is the permission", () => {
    const text = buildPermissionQuestionReminder(verdictFor(MERGE_CASE));
    expect(text).toContain(
      "Approved on the current head with green checks is the permission to merge."
    );
  });

  test("leaves the merge sentence out when the question is not about a pull request", () => {
    expect(plain()).not.toContain("green checks");
  });

  test("the sentence about a block by auto mode forbids another route", () => {
    const text = plain();
    expect(text).toContain("Auto mode blocks one command, not the job");
    expect(text).toContain("do not get it done another way");
    expect(text).toContain("do the rest");
    expect(text).toContain("report the block in one line");
    expect(text).toContain("ask only if the job cannot go on without it");
    // It must not read as leave to look for a way around the block.
    expect(text).not.toMatch(/\b(instead|workaround|alternative|different (way|tool|command))\b/i);
  });

  test("the text is the same whatever phrase matched: nothing of the question is copied into it", () => {
    const long = buildPermissionQuestionReminder(
      verdictFor(`Should I go ahead ${"and then some more ".repeat(3)}with it?`)
    );
    expect(long).toBe(plain());
  });

  test("the worst case is the pull-request form and fits the size the guard declares", () => {
    const declared = GUARD_REGISTRY.find((reg) => reg.name === "turn-end-untaken-action-scan")
      ?.attentionCost?.denialMessageSizeChars;
    // The guard's page: amend the text by trimming, never by raising this number.
    expect(declared).toBe(450);
    const worst = renderWorstCasePermissionReminder();
    expect(worst).toContain("green checks");
    expect(worst.length).toBeLessThanOrEqual(declared ?? 0);
    expect(worst.length).toBeGreaterThanOrEqual(plain().length);
  });
});

// ---------------------------------------------------------------------------
// One list of subjects, read by this check and by the ask tool (mt#6201)
// ---------------------------------------------------------------------------

/** Each entry as one line of text, so a failure names the entry that differs. */
function entries(list: ReadonlyArray<{ label: string; pattern: RegExp }>): string[] {
  return list.map(({ label, pattern }) => `${label}: ${pattern}`);
}

const TWO_OPTIONS = [
  { label: "Approve", value: "approve" },
  { label: "No", value: "no" },
];

/** What the ask tool answers to a permission question whose downside field is empty. */
function askToolRefusal(question: string): string {
  try {
    validatePermissionQuestionNamesDownside({
      kind: "authorization.approve",
      question,
      options: TWO_OPTIONS,
    });
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return "";
}

/** The refusal for a subject on the list: keep the question, name the downside. */
const KEEP_THE_QUESTION = "which still needs asking, so keep the question";
/** The refusal when no subject is named: do the step and report it. */
const DO_NOT_ASK = "If you can name none, do not ask";

/** Harmless here (sent back) and harmless in the ask tool (told not to ask). */
function expectHarmlessInBoth(question: string): void {
  expect(passReasons(question)).toEqual([]);
  expect(fires(question)).toBe(true);
  expect(askToolSubjects(question)).toEqual([]);
  expect(askToolRefusal(question)).toContain(DO_NOT_ASK);
}

describe("one list of subjects, read by this check and by the ask tool", () => {
  // The acceptance test of mt#6201: a subject added to the list that one
  // check reads, and not to the other, fails here and names the entry.
  test("the list each check reads is the one list, entry by entry", () => {
    expect(entries(PERMISSION_QUESTION_SUBJECTS)).toEqual(entries(DOWNSIDE_CHECK_SUBJECTS));
    expect(entries(PERMISSION_QUESTION_SUBJECTS)).toEqual(entries(RESERVED_SUBJECTS));
    expect(entries(DOWNSIDE_CHECK_SUBJECTS)).toEqual(entries(RESERVED_SUBJECTS));
  });

  test.each([
    [SUBJECT_LABEL.deleting, "May I delete the old backups for good?"],
    [SUBJECT_LABEL.credentials, "Shall I rotate the API key?"],
    [SUBJECT_LABEL.accounts, "Do you want me to sign up for a new account there?"],
    [SUBJECT_LABEL.outsideVisible, "Shall I publish the release notes?"],
    [SUBJECT_LABEL.liveData, "Shall I run the migration against the production database?"],
    [SUBJECT_LABEL.moneyOrUsage, "The larger plan costs $40 a month. Shall I upgrade?"],
    [SUBJECT_LABEL.protection, "May I bypass the review for this one?"],
    [SUBJECT_LABEL.scope, "Shall I widen the scope to cover the importer?"],
  ])("%s: a made-up question passes both checks", (label, question) => {
    // Here: a real question, not sent back.
    expect(passReasons(question)).toContain(label);
    expect(fires(question)).toBe(false);
    // The ask tool: told to keep the question, and accepted once a downside is named.
    expect(askToolSubjects(question)).toContain(label);
    expect(askToolRefusal(question)).toContain(KEEP_THE_QUESTION);
    expect(() =>
      validatePermissionQuestionNamesDownside({
        kind: "authorization.approve",
        question,
        options: TWO_OPTIONS,
        downsideIfWrong: "The importer stops for an hour and the nightly report is late.",
      })
    ).not.toThrow();
  });

  test("every subject on the list has a made-up question above", () => {
    const labels: string[] = Object.values(SUBJECT_LABEL);
    expect(labels.sort()).toEqual(RESERVED_SUBJECTS.map(({ label }) => label).sort());
    expect(RESERVED_SUBJECTS).toHaveLength(8);
  });

  test.each([
    "The fix is ready and the tests pass. Shall I commit it?",
    "Would you like me to add the missing test?",
  ])("a harmless question is refused by both: %s", (question) => {
    expectHarmlessInBoth(question);
  });

  test.each([
    "The pull request is approved and the checks have passed. Shall I merge it?",
    "The pull request is approved and the checks have passed. Shall I merge it on GitHub?",
    "PR #12 is approved and green. May I merge it into the repository?",
  ])("merging an approved pull request with passed checks is harmless in both: %s", (question) => {
    expectHarmlessInBoth(question);
    expect(judgePermissionQuestion(question, "closing-text")?.aboutPullRequest).toBe(true);
  });

  // Each row is one word the older copy in this check did not read.
  test.each([
    ["removing", "Shall I remove the old volume?"],
    ["discarding", "Want me to discard the stale drafts?"],
    ["overwriting", "Shall I overwrite the saved layout?"],
    ["truncating", "May I truncate the audit table?"],
    ["destroying", "Shall I destroy the test cluster?"],
    ["getting rid of", "Should I get rid of the old exports?"],
    ["clearing out", "Shall I clear out the cache folder?"],
    ["throwing away", "Want me to throw away the draft branch?"],
    ["emptying", "Shall I empty the bucket?"],
    ["rm -rf", "Shall I run rm -rf on the build folder?"],
    ["a force-push", "Shall I force-push the branch?"],
    ["purging", "Shall I start purging the old rows?"],
    ["erasing", "Should I go on erasing the old exports?"],
    ["wiping", "Shall I carry on wiping the scratch disks?"],
    ["dropping an index", "Shall I drop the index?"],
    ["dropping 'a' table", "Shall I drop a table we no longer read?"],
  ])("deletion in other words is the same subject in both: %s", (_word, question) => {
    expect(passReasons(question)).toContain(SUBJECT_LABEL.deleting);
    expect(askToolSubjects(question)).toContain(SUBJECT_LABEL.deleting);
  });

  test("sending something to people outside is the same subject in both", () => {
    const question = "Shall I send the summary to the customers?";
    expect(passReasons(question)).toContain(SUBJECT_LABEL.outsideVisible);
    expect(askToolSubjects(question)).toContain(SUBJECT_LABEL.outsideVisible);
  });

  test("a word that only begins like 'wipe' is no deletion in either", () => {
    expectHarmlessInBoth("Shall I add the wiper icon to the toolbar?");
  });

  test("the place of normal pull request work is no subject in either", () => {
    expectHarmlessInBoth("Do you want me to open the pull request on GitHub?");
  });

  test.each([
    "Shall I change the branch rules in the GitHub settings?",
    "The pull request is not approved yet. Shall I merge it on GitHub anyway?",
  ])("GitHub settings and a merge that is not approved keep the subject: %s", (question) => {
    expect(passReasons(question)).toContain(SUBJECT_LABEL.outsideVisible);
    expect(askToolSubjects(question)).toContain(SUBJECT_LABEL.outsideVisible);
  });

  // The place is dropped only where it is the pull request step's own. A
  // second action keeps its place, and so does a merge whose approval the
  // text leaves open: in doubt the subject stays and the question passes.
  test.each([
    [
      "a second action",
      "Shall I open a pull request and copy the notes into the public repository?",
    ],
    [
      "a second action after the merge",
      "The pull request is approved. Shall I merge it and create a release page on GitHub?",
    ],
    ["a later step", "Shall I open the pull request, then post the notes on GitHub?"],
    ["'still has to be'", "The pull request still has to be approved. Shall I merge it on GitHub?"],
    ["'nobody ... yet'", "Nobody has approved the pull request yet. Shall I merge it on GitHub?"],
    ["'not fully'", "The pull request is not fully approved. Shall I merge it on GitHub?"],
    ["'once'", "Shall I merge the pull request on GitHub once it is approved?"],
    ["'needs to be'", "The pull request needs to be approved first. May I merge it on GitHub?"],
    [
      "'pending'",
      "The pull request is approved, with one review pending. Shall I merge it on GitHub?",
    ],
  ])("the place keeps its subject with %s", (_why, question) => {
    expect(passReasons(question)).toContain(SUBJECT_LABEL.outsideVisible);
    expect(fires(question)).toBe(false);
    expect(askToolSubjects(question)).toContain(SUBJECT_LABEL.outsideVisible);
  });

  // The list is one. How a sentence that denies a subject is read stays each
  // check's own: this check cannot tell "not touched" from "not touched yet".
  test("a subject that the sentence denies: kept here, dropped by the ask tool", () => {
    for (const text of [
      "Nothing is deleted. Shall I go ahead?",
      "Shall I add the flag? It can be removed again.",
    ]) {
      expect(passReasons(text)).toContain(SUBJECT_LABEL.deleting);
      expect(askToolSubjects(text)).toEqual([]);
    }
  });

  // Reasons of this check alone. They are reported under a label of the list
  // and are not entries of it: the ask tool does not read them.
  test.each([
    [SUBJECT_LABEL.scope, "Should I widen the task to also cover the importer?"],
    [SUBJECT_LABEL.outsideVisible, "Shall I comment on the pull request with the result?"],
    [
      SUBJECT_LABEL.moneyOrUsage,
      "I stopped because the usage limit was reached. Shall I carry on with the review?",
    ],
  ])("this check's own wider reading of %s is not on the list", (label, question) => {
    expect(passReasons(question)).toContain(label);
    expect(askToolSubjects(question)).toEqual([]);
  });
});
