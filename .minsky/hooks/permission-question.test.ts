import { describe, test, expect } from "bun:test";
import {
  PERMISSION_QUESTION_FAMILY,
  WRAP_UP_TOOL,
  buildPermissionQuestionReminder,
  findWrapUpAsk,
  judgePermissionQuestion,
  promptSetsAskFirstLimit,
  renderWorstCasePermissionReminder,
} from "./permission-question";
import type { TranscriptLine } from "./transcript";

// Every example here is made up. The shapes follow the replay of mt#6190; the
// words do not come from any chat.
const MERGE_CASE =
  "The review is in and the checks are still running. May I read the changes in PR #1234 " +
  "and merge it once it's approved and green, or should I leave it open?";

const NAMES_DOWNSIDE = "names its downside";
const APP_ASKS = "the app asks for the user's yes";
const PLAIN_QUESTION = "Shall I commit it?";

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

  test("a permission phrase inside a quotation or code does not count", () => {
    expect(
      judgePermissionQuestion(
        "The old text ended with PLAIN_QUESTION and is now removed.",
        "closing-text"
      )
    ).toBeNull();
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

  test("'no downside' names none", () => {
    expect(fires("There is no downside and no risk. Shall I commit it?")).toBe(true);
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
  ])("the app asks for the user's yes: %s", (_label, text) => {
    expect(passReasons(text)).toContain(APP_ASKS);
  });

  test.each([
    ["widening", "Should I widen the task to also cover the importer?", "scope"],
    [
      "a rule that later turns inherit",
      "Should I change the rule that way?",
      "a standing rule or default",
    ],
    [
      "the user has a part in it",
      "Should I build it here, and you tell the other chat to drop it?",
      "needs the user to act",
    ],
    [
      "a question of fact comes first",
      "Does the preview open on your phone, and should I make both changes?",
      "asks a question of fact too",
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
  test("a limit the user set in the prompt that opened the turn", () => {
    expect(promptSetsAskFirstLimit("Fix the test, but ask me before you merge.")).toBe(true);
    expect(promptSetsAskFirstLimit("Do not merge without my okay.")).toBe(true);
    expect(promptSetsAskFirstLimit("Check with me first.")).toBe(true);
  });

  test("an ordinary prompt sets none", () => {
    expect(promptSetsAskFirstLimit("Fix the test and merge it.")).toBe(false);
    expect(promptSetsAskFirstLimit("")).toBe(false);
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

  test("carries the three-part test and the one-line report", () => {
    const text = buildPermissionQuestionReminder(verdictFor(PLAIN_QUESTION));
    expect(text).toContain(`[turn-end-${PERMISSION_QUESTION_FAMILY}]`);
    expect(text).toContain("easy to undo");
    expect(text).toContain("no damage");
    expect(text).toContain("recommend");
    expect(text).toContain("report it in one line");
  });

  test("says outright that approval on the current head with green checks is the permission", () => {
    const text = buildPermissionQuestionReminder(verdictFor(MERGE_CASE));
    expect(text).toContain("approved review on the current head with green checks IS the");
  });

  test("leaves the merge sentence out when the question is not about a pull request", () => {
    const text = buildPermissionQuestionReminder(verdictFor(PLAIN_QUESTION));
    expect(text).not.toContain("approved review");
  });

  test("the sentence about a block by auto mode forbids another route", () => {
    const text = buildPermissionQuestionReminder(verdictFor(PLAIN_QUESTION));
    expect(text).toContain("covers that command only");
    expect(text).toContain("Do not get it done another way");
    expect(text).toContain("everything that does not need it");
    expect(text).toContain("report the block in one line");
    expect(text).toContain("cannot go on without it");
    // It must not read as leave to look for a way around the block.
    expect(text).not.toMatch(/\b(instead|workaround|alternative|different (way|tool|command))\b/i);
  });

  test("names what still needs a question", () => {
    const text = buildPermissionQuestionReminder(verdictFor(PLAIN_QUESTION));
    for (const subject of ["money", "live data", "deleting", "account", "scope", "naming"]) {
      expect(text).toContain(subject);
    }
  });

  test("the worst case is the pull-request form and stays under the declared size", () => {
    const worst = renderWorstCasePermissionReminder();
    expect(worst).toContain("approved review");
    expect(worst.length).toBeLessThanOrEqual(900);
    expect(worst.length).toBeGreaterThanOrEqual(
      buildPermissionQuestionReminder(verdictFor(PLAIN_QUESTION)).length
    );
  });
});
