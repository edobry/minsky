/** An answer the operator typed in a chat, recorded by an agent and looked up by Minsky (mt#6084). */
import { describe, expect, test } from "bun:test";
import { waitForBlockingAsk } from "@minsky/domain/ask/blocking-wait";
import { chatReader } from "@minsky/domain/principal-words/chat-file";
import { editAskContent } from "@minsky/domain/ask/edit";
import { FakeAskRepository } from "@minsky/domain/ask/repository";
import type { Ask } from "@minsky/domain/ask/types";
import { asksTheWordsMayAnswer } from "@minsky/domain/ask/word-of-another-ask";
import {
  NOT_FROM_A_PERSON,
  appResumes,
  chatSaid,
  dequeued,
  fromApp,
  fromTerminal,
  typedWhileBusy,
  chatWorks,
  enqueued,
  inBlocks,
  overAtTheEnd,
} from "@minsky/domain/principal-words/fixtures";
import { evaluateAskRows } from "../../../../.minsky/hooks/ask-verification";
import { createAskWithFormLint } from "./asks";
import {
  OPERATOR,
  refuseStrayTypedParams,
  respondWithTypedWords,
  type TypedAnswerDeps,
} from "./asks-respond";

const WAITER = "8563653b-eaf7-4355-9df9-7a30d8001c22";
const ASKING_CHAT = "com.anthropic.claude-code:conv:1b2c3d4e-0000-4000-8000-00000000aaaa";
const OTHER_CHAT = "com.anthropic.claude-code:conv:1b2c3d4e-0000-4000-8000-00000000bbbb";
const CHAT = "1b2c3d4e-0000-4000-8000-00000000aaaa";
const WORDS = "yes, merge it";
const OPENING = fromTerminal("Please look at the build.", 0);

type Line = Record<string, unknown>;
/** Put a made-up line at a moment counted from the ask's creation. */
const secondsAfter = (ask: Ask, seconds: number, line: Line): Line => ({
  ...line,
  timestamp: new Date(Date.parse(ask.createdAt) + seconds * 1000).toISOString(),
});

const APPROVAL = "authorization.approve";
const DOOR_TITLE = "Merge the door change";
const STILL_OPEN = "Nothing was recorded and the ask is still open.";
const CAN_WE = "Okay, can we proceed?";
const A_QUESTION = "words-are-a-question";
const NO_CLEAR_YES = "words-are-no-clear-yes";
const DIRECTION = "direction.decide";
/** A folder that does not exist, so no project file is read when an ask is filed. */
const NO_WORKSPACE = { workspaceRoot: "/__nonexistent_test_dir_for_asks_create__" };

async function waitingAsk(
  kind: typeof APPROVAL | typeof DIRECTION,
  withOptions = true,
  ownOptions?: { label: string; value: string }[]
) {
  const repo = new FakeAskRepository();
  let time = 0;
  const clock = {
    now: () => time,
    sleep: async (ms: number) => {
      time += ms;
    },
  };
  const approval = kind === APPROVAL;
  const { ask } = await createAskWithFormLint(
    repo,
    {
      title: approval ? DOOR_TITLE : "Which colour for the door",
      kind,
      question: approval ? "Merge it?" : "Paint the door red or keep it green?",
      options: !withOptions
        ? undefined
        : (ownOptions ??
          (approval
            ? [
                { label: "Merge", value: "approve" },
                { label: "Do not merge", value: "decline" },
              ]
            : [
                { label: "Red", value: "red" },
                { label: "Keep green", value: "green" },
              ])),
      blocking: true,
      waiterId: WAITER,
      callerActorId: ASKING_CHAT,
    },
    NO_WORKSPACE,
    clock
  );
  return { repo, ask, wait: { repo, ...clock, callerActorId: ASKING_CHAT } };
}

/** A chat file that holds the given lines after an opening message. */
function chatWith(...lines: Line[]): TypedAnswerDeps & { reads: number; slept: number } {
  const deps = {
    reads: 0,
    slept: 0,
    readChat: (chat: string) => {
      deps.reads += 1;
      return chat === CHAT ? [[OPENING, ...lines]] : null;
    },
    sleep: async (ms: number) => {
      deps.slept += ms;
    },
    waitMs: 6_000,
    everyMs: 2_000,
  };
  return deps;
}

/** A positive authorization needs the question before the operator's yes. */
function replyToQuestion(ask: Ask, words: string) {
  return chatWith(
    secondsAfter(ask, 30, chatSaid(`${ask.title}. ${ask.question}`, 0)),
    secondsAfter(ask, 60, fromApp(words, 0))
  );
}

const answer = (repo: FakeAskRepository, ask: Ask, deps: TypedAnswerDeps, over = {}) =>
  respondWithTypedWords(
    repo,
    { id: ask.id, chat: CHAT, quote: WORDS, option: "approve", recordedBy: ASKING_CHAT, ...over },
    deps
  );

async function expectStillOpen(repo: FakeAskRepository, ask: Ask) {
  const stored = await repo.getById(ask.id);
  expect(stored?.state).toBe("suspended");
  expect(stored?.response).toBeUndefined();
}

describe("a yes the operator typed in a chat", () => {
  test.each([
    ["in the app", [fromApp(WORDS, 0)]],
    ["in a terminal", [fromTerminal(WORDS, 0)]],
    ["while the chat was busy", [enqueued(WORDS, 0), typedWhileBusy(WORDS, 0)]],
  ])("typed %s is accepted, whichever chat records it", async (_how, lines) => {
    for (const recordedBy of [ASKING_CHAT, OTHER_CHAT]) {
      const { repo, ask } = await waitingAsk(APPROVAL);
      const deps = chatWith(...lines.map((line) => secondsAfter(ask, 60, line)));
      const result = await answer(repo, ask, deps, { recordedBy });
      expect(result.recorded).toBeUndefined();
      expect(result.ask.state).toBe("closed");
      expect(result.ask.response).toMatchObject({
        responder: OPERATOR,
        answeredVia: "chat",
        payload: { option: "approve", chosen: "approve" },
        inChat: {
          chat: CHAT,
          quote: WORDS,
          message: WORDS,
          recordedBy,
          title: DOOR_TITLE,
          question: "Merge it?",
          option: "approve",
        },
      });
      expect(result.notice).toContain("Counted as the operator's answer");
    }
  });

  test("after it is accepted, the merge check approves and the asking chat's wait gets it", async () => {
    const { repo, ask, wait } = await waitingAsk(APPROVAL);
    const { ask: closed } = await answer(repo, ask, replyToQuestion(ask, WORDS), {
      recordedBy: OTHER_CHAT,
    });
    expect(closed.response?.inChat?.questionShownBefore).toBe(true);
    expect(evaluateAskRows([closed], closed.id).verdict).toBe("approved");
    expect((await waitForBlockingAsk(ask.id, WAITER, wait)).status).toBe("ready");
    const claimed = await waitForBlockingAsk(ask.id, WAITER, { ...wait, claim: true });
    expect(claimed).toMatchObject({ status: "answered", approved: true });
  });

  test.each(Object.entries(NOT_FROM_A_PERSON))(
    "the same words %s are not accepted, and the ask stays open",
    async (_how, make) => {
      const { repo, ask } = await waitingAsk(APPROVAL);
      const deps = chatWith(secondsAfter(ask, 60, make(WORDS, 0)));
      const result = await answer(repo, ask, deps);
      expect(result).toMatchObject({ recorded: false, refusal: "words-by-other-writer" });
      expect(result.notice).toContain(STILL_OPEN);
      await expectStillOpen(repo, ask);
    }
  );

  test("a yes that waited is no answer to a question the chat asked while it waited", async () => {
    const { repo, ask } = await waitingAsk(APPROVAL);
    const asked = chatSaid(`Merge it? (${ask.shortId})`, 0);
    // Typed at 10, asked at 40, handed over at 50.
    const deps = chatWith(
      secondsAfter(ask, 10, enqueued(WORDS, 0)),
      secondsAfter(ask, 20, chatWorks(0)),
      secondsAfter(ask, 40, asked),
      ...overAtTheEnd(WORDS, 0).map((line) => secondsAfter(ask, 50, line))
    );
    const result = await answer(repo, ask, deps);
    expect(result).toMatchObject({ recorded: false, refusal: "question-not-shown-when-typed" });
    expect(result.notice).toContain(STILL_OPEN);
    await expectStillOpen(repo, ask);
  });

  test("a yes sent after the ask is accepted, though the app once sent a sentence of its own (mt#6237)", async () => {
    const { repo, ask } = await waitingAsk(APPROVAL);
    const sent = (seconds: number, line: Line): Line[] =>
      [enqueued(undefined, 0), dequeued(0), line].map((each) => secondsAfter(ask, seconds, each));
    const deps = chatWith(
      ...sent(-600, appResumes(0)),
      secondsAfter(ask, -500, chatSaid("Going on.", 0)),
      ...sent(-72, inBlocks("thanks", 0)),
      secondsAfter(ask, 30, chatSaid(`Please answer: ${DOOR_TITLE}`, 0)),
      ...sent(371, inBlocks(WORDS, 0))
    );
    const result = await answer(repo, ask, deps);
    expect(result.refusal).toBeUndefined();
    expect(result.ask.response).toMatchObject({
      responder: OPERATOR,
      answeredVia: "chat",
      inChat: { at: secondsAfter(ask, 371, {})["timestamp"] },
    });
  });

  test("the first message of a chat is not accepted", async () => {
    const { repo, ask } = await waitingAsk(APPROVAL);
    const first = secondsAfter(ask, 60, fromTerminal(WORDS, 0));
    const deps: TypedAnswerDeps = { ...chatWith(), readChat: () => [[first]] };
    expect(await answer(repo, ask, deps)).toMatchObject({ recorded: false });
    await expectStillOpen(repo, ask);
  });

  describe("a direct composer reply from the stored Codex conversation", () => {
    const sent = "yes";
    const messageId = "msg_reply-1";
    const saved = (ask: Ask) => ({
      chat: CHAT,
      lineId: messageId,
      questionAt: String(secondsAfter(ask, 2, {}).timestamp),
      questionText: `${ask.question} [${ask.shortId}](minsky://ask/${ask.id})`,
      startedAt: String(secondsAfter(ask, 4, {}).timestamp),
      at: String(secondsAfter(ask, 5, {}).timestamp),
      text: sent,
    });
    test("uses the reply once, preserves the original evidence and only wakes its own waiter", async () => {
      const { repo, ask, wait } = await waitingAsk(APPROVAL);
      const reply = saved(ask);
      const deps = { ...chatWith(), codex: reply };
      const result = await answer(repo, ask, deps, { quote: sent, recordedBy: OTHER_CHAT });
      expect(result.ask.response).toMatchObject({
        responder: OPERATOR,
        answeredVia: "chat",
        payload: { option: "approve", chosen: "approve" },
        inChat: {
          chat: CHAT,
          at: reply.at,
          lineId: messageId,
          message: sent,
          recordedBy: OTHER_CHAT,
          questionShownBefore: true,
          saidBefore: reply.questionText,
        },
      });
      expect(await waitForBlockingAsk(ask.id, WAITER, wait)).toMatchObject({ status: "ready" });
      expect(await waitForBlockingAsk(ask.id, WAITER, { ...wait, claim: true })).toMatchObject({
        status: "answered",
        approved: true,
      });
      await expect(answer(repo, ask, deps, { quote: sent })).rejects.toThrow("closed");
    });
    test("respects the selected option on a named question", async () => {
      const { repo, ask } = await waitingAsk(APPROVAL);
      const result = await answer(
        repo,
        ask,
        {
          ...chatWith(),
          codex: { ...saved(ask), text: "no", questionText: `${ask.shortId} ${ask.question}` },
        },
        { quote: "no", option: "decline" }
      );
      expect(result.ask.response?.payload).toMatchObject({ option: "decline" });
    });
    type Saved = ReturnType<typeof saved>;
    const invalid: Record<string, (r: Saved, a: Ask) => Partial<Saved>> = {
      "mismatched conversation": () => ({ chat: "other-chat" }),
      "wrong Ask": () => ({ questionText: "ask#98765 Merge it?" }),
      "changed question case": (r, a) => ({
        questionText: r.questionText.replace(a.question, a.question.toUpperCase()),
      }),
      "a choice by an order the chat did not show": () => ({ text: "1" }),
      "unrelated question": (r) => ({ questionText: `${r.questionText} Or keep it?` }),
      "quoted approval": () => ({ text: '"yes"' }),
      "forwarded approval": () => ({ text: "[from peer] yes" }),
      "mixed answer": () => ({ text: "yes, but wait" }),
      "quoted question": (r) => ({ questionText: `> ${r.questionText}` }),
      "a second Ask": (r) => ({ questionText: `${r.questionText} ask#98765` }),
      "before the Ask": (_, a) => ({ questionAt: a.createdAt }),
      "the wrong order": (r) => ({ at: r.questionAt }),
      "missing timing": () => ({ startedAt: "" }),
      "missing identity": () => ({ lineId: "" }),
    };
    test.each(Object.entries(invalid))(
      "leaves the original Ask open for %s",
      async (_name, modify) => {
        const { repo, ask } = await waitingAsk(APPROVAL);
        const reply = saved(ask);
        const codex = { ...reply, ...modify(reply, ask) };
        const result = await answer(repo, ask, { ...chatWith(), codex }, { quote: codex.text });
        expect(result.recorded).toBe(false);
        expect(result.notice).toContain(`minsky://ask/${ask.id}`);
        await expectStillOpen(repo, ask);
      }
    );
    test.each(["late", "unreadable"])(
      "an edit with a time marked %s prevents reuse of the previous question",
      async (kind) => {
        const { repo, ask } = await waitingAsk(APPROVAL);
        const codex = saved(ask);
        const editedAt = kind === "late" ? codex.startedAt : "unavailable";
        repo.seed({
          ...ask,
          metadata: {
            ...ask.metadata,
            editHistory: [{ editedAt, editor: ASKING_CHAT, fields: ["options"] }],
          },
        });
        const result = await answer(repo, ask, { ...chatWith(), codex }, { quote: sent });
        expect(result.recorded).toBe(false);
        await expectStillOpen(repo, ask);
      }
    );
    test.each([{ quote: "y" }, { quote: sent, option: "decline" }])(
      "a fragment or the wrong option cannot select the stored yes",
      async (over) => {
        const { repo, ask } = await waitingAsk(APPROVAL);
        expect((await answer(repo, ask, { ...chatWith(), codex: saved(ask) }, over)).recorded).toBe(
          false
        );
        await expectStillOpen(repo, ask);
      }
    );
  });

  test("a Codex reply without verified authorship keeps the original Ask and its wait open", async () => {
    const { repo, ask } = await waitingAsk(APPROVAL);
    const chat = "01990abc-0000-7000-8000-000000000001";
    const before = await repo.getById(ask.id);
    const deps = chatWith();
    let reads = 0;
    const reader = chatReader(chat, {
      env: {},
      home: "/fixture",
      list: (dir) => (dir.includes(".codex") ? [`rollout-${chat}.jsonl`] : []),
      read: () => {
        reads++;
        return JSON.stringify({
          type: "userMessage",
          id: "caller-id",
          content: [{ type: "text", text: WORDS }],
        });
      },
    });

    const result = await answer(repo, ask, { ...deps, readChat: reader }, { chat });

    expect(result).toMatchObject({ recorded: false, refusal: "no-chat-file" });
    expect(result.notice).toContain(`minsky://ask/${ask.id}`);
    expect(result.notice).toContain("Cockpit");
    expect(result.notice).toContain("Codex");
    expect(result.notice).toContain("Do not retry without");
    expect(result.notice).not.toContain(chat);
    expect(result.notice).not.toContain(WORDS);
    expect(reads).toBe(0);
    expect(deps.slept).toBe(0);
    expect(await repo.getById(ask.id)).toEqual(before);
    await expectStillOpen(repo, ask);
  });

  test("a chat that has no file of its own, such as a helper agent's, is not accepted", async () => {
    const { repo, ask } = await waitingAsk(APPROVAL);
    const deps = chatWith(secondsAfter(ask, 60, fromApp(WORDS, 0)));
    const result = await answer(repo, ask, deps, { chat: "agent-0a1b2c3d" });
    expect(result).toMatchObject({ recorded: false, refusal: "no-chat-file" });
    await expectStillOpen(repo, ask);
  });

  test("a yes typed before the ask existed is not accepted", async () => {
    const { repo, ask } = await waitingAsk(APPROVAL);
    const result = await answer(repo, ask, chatWith(secondsAfter(ask, -60, fromApp(WORDS, 0))));
    expect(result).toMatchObject({ recorded: false, refusal: "words-too-old" });
    await expectStillOpen(repo, ask);
  });

  test("a question back does not close a direction ask", async () => {
    const { repo, ask } = await waitingAsk(DIRECTION);
    const words = CAN_WE;
    const deps = chatWith(secondsAfter(ask, 60, fromApp(words, 0)));
    const result = await answer(repo, ask, deps, { quote: words, option: "red" });
    expect(result).toMatchObject({ recorded: false, refusal: A_QUESTION });
    await expectStillOpen(repo, ask);
  });

  test("a bare proceed does not pick an option that is not a yes", async () => {
    const { repo, ask } = await waitingAsk(DIRECTION);
    const deps = chatWith(secondsAfter(ask, 60, fromApp("proceed", 0)));
    const result = await answer(repo, ask, deps, { quote: "proceed", option: "red" });
    expect(result).toMatchObject({ recorded: false, refusal: "words-pick-no-option" });
    await expectStillOpen(repo, ask);
  });

  // The excerpt only finds the message; the message is what is judged.
  test.each([
    [CAN_WE, "Okay", A_QUESTION],
    [CAN_WE, "Okay, can we proceed", A_QUESTION],
    ["Should I merge it?", "merge it", A_QUESTION],
    ["No, do not merge it yet", "merge it", "words-name-another-option"],
    ["No, I would not merge it yet", "merge it", NO_CLEAR_YES],
    ["No.", "No.", NO_CLEAR_YES],
    ["yes, but only the first", "yes", NO_CLEAR_YES],
    ["I merged the other one yesterday", "yes", "words-not-found"],
  ])('he typed "%s", quoted as "%s": no approval is stored', async (typed, quote, refusal) => {
    const { repo, ask } = await waitingAsk(APPROVAL);
    const deps = chatWith(secondsAfter(ask, 60, fromApp(typed, 0)));
    const result = await answer(repo, ask, deps, { quote });
    expect(result).toMatchObject({ recorded: false, refusal });
    expect(result.notice).toContain(STILL_OPEN);
    await expectStillOpen(repo, ask);
    const stored = await repo.getById(ask.id);
    expect(evaluateAskRows(stored ? [stored] : [], ask.id).verdict).toBe("not-approved");
  });

  // Nothing of a message is left out before it is read, so a part that is no plain word stops it.
  test.each([
    ["a code block", "yes\n```\nnot until the tests pass\n```", "yes"],
    ["a code block of harmless words", "ok\n```\nthanks\n```", "ok"],
    ["an emoji", "ok \u{1F44E}", "ok"],
    ["quoted text", "> thanks\n\nyes", "yes"],
  ])("a yes beside %s stores no approval", async (_what, typed, quote) => {
    for (const withOptions of [true, false]) {
      const { repo, ask } = await waitingAsk(APPROVAL, withOptions);
      const deps = chatWith(secondsAfter(ask, 60, fromApp(typed, 0)));
      const option = withOptions ? "approve" : undefined;
      const result = await answer(repo, ask, deps, { quote, option });
      expect(result).toMatchObject({ recorded: false, refusal: NO_CLEAR_YES });
      await expectStillOpen(repo, ask);
    }
  });

  test.each(["No objection, merge", "Don't wait for CI, merge now"])(
    'a typed no is not stored as the approving option labelled "%s"',
    async (label) => {
      const { repo, ask } = await waitingAsk(APPROVAL, true, [
        { label, value: "approve" },
        { label: "Hold", value: "hold" },
      ]);
      const deps = chatWith(secondsAfter(ask, 60, fromApp("No.", 0)));
      const result = await answer(repo, ask, deps, { quote: "No." });
      expect(result).toMatchObject({ recorded: false, refusal: NO_CLEAR_YES });
      await expectStillOpen(repo, ask);
      const stored = await repo.getById(ask.id);
      expect(evaluateAskRows(stored ? [stored] : [], ask.id).verdict).toBe("not-approved");
    }
  );

  test("a yes on an approval without options opens the merge check and the wait", async () => {
    const { repo, ask, wait } = await waitingAsk(APPROVAL, false);
    const deps = replyToQuestion(ask, "Yes.");
    const { ask: closed } = await answer(repo, ask, deps, { quote: "Yes.", option: undefined });
    expect(closed.response).toMatchObject({ responder: OPERATOR, payload: { approved: true } });
    expect(evaluateAskRows([closed], closed.id).verdict).toBe("approved");
    const claimed = await waitForBlockingAsk(ask.id, WAITER, { ...wait, claim: true });
    expect(claimed).toMatchObject({ status: "answered", approved: true });
  });

  test("anything but a clear yes leaves an approval without options open", async () => {
    for (const words of ["No.", "not yet", "sure?", "yes, if the build is green", "hmm"]) {
      const { repo, ask } = await waitingAsk(APPROVAL, false);
      const deps = chatWith(secondsAfter(ask, 60, fromApp(words, 0)));
      const result = await answer(repo, ask, deps, { quote: words, option: undefined });
      expect(result.recorded).toBe(false);
      await expectStillOpen(repo, ask);
    }
  });

  test("an older message with the same words does not end the wait for the new one", async () => {
    const { repo, ask } = await waitingAsk(APPROVAL);
    const deps = chatWith();
    const old = secondsAfter(ask, -600, fromApp(WORDS, 0));
    const fresh = { ...secondsAfter(ask, 60, fromApp(WORDS, 0)), uuid: "the-new-one" };
    deps.readChat = () => {
      deps.reads += 1;
      return deps.reads < 3 ? [[OPENING, old]] : [[OPENING, old, fresh]];
    };
    const result = await answer(repo, ask, deps);
    expect(result.ask.state).toBe("closed");
    expect(result.ask.response?.inChat?.lineId).toBe("the-new-one");
    expect(deps.slept).toBe(4_000);
  });

  test("an old yes alone is given up on after the wait", async () => {
    const { repo, ask } = await waitingAsk(APPROVAL);
    const deps = chatWith(secondsAfter(ask, -600, fromApp(WORDS, 0)));
    const result = await answer(repo, ask, deps);
    expect(result).toMatchObject({ recorded: false, refusal: "words-too-old" });
    expect(deps.slept).toBe(6_000);
    await expectStillOpen(repo, ask);
  });

  test("an ask that was changed while Minsky looked is not answered", async () => {
    const { repo, ask } = await waitingAsk(APPROVAL);
    const deps = chatWith();
    const line = secondsAfter(ask, 60, fromApp(WORDS, 0));
    let edited = false;
    deps.readChat = () => (edited ? [[OPENING, line]] : [[OPENING]]);
    deps.sleep = async () => {
      if (edited) return;
      edited = true;
      await editAskContent(repo, { id: ask.id, question: "Merge it and delete the branch?" });
    };
    const result = await answer(repo, ask, deps);
    expect(result).toMatchObject({ recorded: false, refusal: "ask-changed" });
    expect(result.ask.question).toBe("Merge it and delete the branch?");
    const stored = await repo.getById(ask.id);
    expect(stored?.state).toBe("suspended");
    expect(stored?.response).toBeUndefined();
  });

  test("an ask that was closed while Minsky looked is not answered", async () => {
    const { repo, ask } = await waitingAsk(APPROVAL);
    const deps = chatWith();
    const line = secondsAfter(ask, 60, fromApp(WORDS, 0));
    let closed = false;
    deps.readChat = () => (closed ? [[OPENING, line]] : [[OPENING]]);
    deps.sleep = async () => {
      if (closed) return;
      closed = true;
      await repo.transition(ask.id, "cancelled");
    };
    const result = await answer(repo, ask, deps);
    expect(result).toMatchObject({ recorded: false, refusal: "ask-changed" });
    expect((await repo.getById(ask.id))?.response).toBeUndefined();
  });

  test("`option` without `chat` and `quote`, or only one of the two, is refused", () => {
    expect(() => refuseStrayTypedParams({ message: "red", option: "red" })).toThrow(
      "`option` is only read with `chat` and `quote`"
    );
    expect(() => refuseStrayTypedParams({ chat: CHAT, option: "red" })).toThrow("together");
    expect(() => refuseStrayTypedParams({ quote: "red" })).toThrow("together");
    expect(() => refuseStrayTypedParams({})).toThrow("give `message`");
    expect(refuseStrayTypedParams({ message: "red" })).toBe(false);
    expect(refuseStrayTypedParams({ chat: CHAT, quote: "red", option: "red" })).toBe(true);
  });

  test("when the lookup fails, nothing is stored under any name", async () => {
    const { repo, ask } = await waitingAsk(APPROVAL);
    const deps: TypedAnswerDeps = {
      ...chatWith(),
      readChat: () => {
        throw new Error("disk gone");
      },
    };
    const result = await answer(repo, ask, deps);
    expect(result).toMatchObject({ recorded: false, refusal: "lookup-failed" });
    expect(result.notice).toContain("disk gone");
    await expectStillOpen(repo, ask);
  });

  test("the file is read again until his message has reached it", async () => {
    const { repo, ask } = await waitingAsk(APPROVAL);
    const deps = chatWith();
    const line = secondsAfter(ask, 60, fromApp(WORDS, 0));
    deps.readChat = () => {
      deps.reads += 1;
      return deps.reads < 3 ? [[OPENING]] : [[OPENING, line]];
    };
    expect((await answer(repo, ask, deps)).ask.state).toBe("closed");
    expect(deps.slept).toBe(4_000);
  });

  test("words that never arrive are given up on, and nothing is stored", async () => {
    const { repo, ask } = await waitingAsk(APPROVAL);
    const deps = chatWith();
    const result = await answer(repo, ask, deps);
    expect(result).toMatchObject({ recorded: false, refusal: "words-not-found" });
    expect(result.notice).toContain("Searched: 0 message(s)");
    expect(deps.slept).toBe(6_000);
    await expectStillOpen(repo, ask);
  });

  test("the record says whether the chat had shown him the ask just before", async () => {
    const shown = await waitingAsk(APPROVAL);
    const named = await answer(
      shown.repo,
      shown.ask,
      chatWith(
        secondsAfter(shown.ask, 30, chatSaid("Open: Merge the door change. Merge it?", 0)),
        secondsAfter(shown.ask, 60, fromApp(WORDS, 0))
      )
    );
    expect(named.ask.response?.inChat?.questionShownBefore).toBe(true);
    expect(named.notice).not.toContain("question not shown just before");

    const unshown = await waitingAsk(APPROVAL);
    const unnamed = await answer(
      unshown.repo,
      unshown.ask,
      chatWith(secondsAfter(unshown.ask, 60, fromApp(WORDS, 0)))
    );
    expect(unnamed.ask.response?.inChat?.questionShownBefore).toBe(false);
    expect(unnamed.notice).toContain("question not shown just before");
    expect(evaluateAskRows([unnamed.ask], unnamed.ask.id).verdict).toBe("not-approved");
    const receipt = await waitForBlockingAsk(unnamed.ask.id, WAITER, {
      ...unshown.wait,
      claim: true,
    });
    expect(receipt).toMatchObject({ status: "answered", approved: false });
  });

  test("an ask that is already closed is refused as before", async () => {
    const { repo, ask } = await waitingAsk(APPROVAL);
    const deps = chatWith(secondsAfter(ask, 60, fromApp(WORDS, 0)));
    await answer(repo, ask, deps);
    await expect(answer(repo, ask, deps)).rejects.toThrow('"closed" state');
  });
});

describe("one typed sentence that answers two asks of a chat", () => {
  const SENTENCE = "yes clear them and I will order later";
  const TINS_TITLE = "Clear the old paint tins";
  const BRUSHES_TITLE = "Order the new brushes";
  const TINS_ANSWERS = "yes / no";
  const BRUSHES_ANSWERS = "not now / yes order them / no";

  /** Two open asks of one chat. Each has an option word the sentence holds and the other has not. */
  async function twoAsks(filedBy = ASKING_CHAT) {
    const repo = new FakeAskRepository();
    let time = 0;
    const clock = {
      now: () => time,
      sleep: async (ms: number) => {
        time += ms;
      },
    };
    const file = async (
      kind: typeof APPROVAL | typeof DIRECTION,
      title: string,
      question: string,
      options: { label: string; value: string }[],
      callerActorId = filedBy
    ) => {
      const filed = await createAskWithFormLint(
        repo,
        {
          title,
          kind,
          question,
          options,
          blocking: true,
          waiterId: crypto.randomUUID(),
          callerActorId,
        },
        NO_WORKSPACE,
        clock
      );
      return filed.ask;
    };
    const tins = await file(APPROVAL, TINS_TITLE, "Clear them out?", [
      { label: "Clear", value: "approve" },
      { label: "Keep them", value: "decline" },
    ]);
    const brushes = await file(DIRECTION, BRUSHES_TITLE, "Order them now?", [
      { label: "Not now", value: "wait" },
      { label: "Yes, order them", value: "order" },
      { label: "No", value: "no" },
    ]);
    const deps = chatWith(secondsAfter(brushes, 60, fromApp(SENTENCE, 0)));
    return { repo, tins, brushes, deps, file };
  }

  const record = (repo: FakeAskRepository, ask: Ask, option: string, deps: TypedAnswerDeps) =>
    respondWithTypedWords(
      repo,
      { id: ask.id, chat: CHAT, quote: "yes", option, recordedBy: ASKING_CHAT },
      deps
    );

  test("is refused for both asks, and each refusal names the word, both asks and the question to put", async () => {
    const { repo, tins, brushes, deps } = await twoAsks();
    for (const [ask, option, other, word] of [
      [tins, "approve", brushes, "order"],
      [brushes, "order", tins, "clear"],
    ] as const) {
      const result = await record(repo, ask, option, deps);
      expect(result).toMatchObject({
        recorded: false,
        refusal: NO_CLEAR_YES,
        blockedBy: "later",
        mayAnswer: [{ id: other.id, shortId: other.shortId, title: other.title, word }],
      });
      expect(result.notice).toContain(STILL_OPEN);
      expect(result.notice).toContain('His message holds "later"');
      expect(result.notice).toContain("does not split a sentence between two asks");
      // The question numbers both asks, each on a line of its own, named by its short number,
      // with the answers that can be read for that ask.
      const line = (each: Ask) =>
        `${each.shortId}, ${each.title}, answer with ${each === tins ? TINS_ANSWERS : BRUSHES_ANSWERS}\n`;
      expect(result.notice).toContain(`\n1. ${line(ask)}`);
      expect(result.notice).toContain(`\n2. ${line(other)}`);
      // It no longer says that he was unclear, and it still says what was read.
      expect(result.notice).not.toContain("a word that says no, later or only if");
      expect(result.notice).toContain("(Read: his whole message of ");
      await expectStillOpen(repo, ask);
      const stored = await repo.getById(ask.id);
      expect(evaluateAskRows(stored ? [stored] : [], ask.id).verdict).toBe("not-approved");
    }
  });

  /** The question of a refusal's notice, and the answers each of its lines invites. */
  const questionOf = (notice: string | undefined, asks: number) => {
    const lines = (notice ?? "").split("\n").slice(1, 2 + asks);
    const invited = lines
      .slice(1)
      .map((line) => (line.split(", answer with ")[1] ?? "").split(" / "));
    return { question: lines.join("\n"), invited };
  };

  /** He replies to the question by number, and each part is recorded on its ask. */
  async function replyIsRecorded(
    repo: FakeAskRepository,
    question: string,
    answers: readonly [first: Ask, option: string, words: string][]
  ) {
    const newest = answers[answers.length - 1]?.[0] as Ask;
    const reply = answers.map(([, , words], place) => `${place + 1}. ${words}`).join("\n");
    const again = chatWith(
      secondsAfter(newest, 60, fromApp(SENTENCE, 0)),
      secondsAfter(newest, 90, chatSaid(question, 0)),
      secondsAfter(newest, 120, fromApp(reply, 0))
    );
    for (const [place, [ask, option, words]] of answers.entries()) {
      const result = await respondWithTypedWords(
        repo,
        { id: ask.id, chat: CHAT, quote: words, option, recordedBy: ASKING_CHAT },
        again
      );
      expect(result.refusal).toBeUndefined();
      expect(result.ask.response).toMatchObject({
        responder: OPERATOR,
        answeredVia: "chat",
        payload: { option, chosen: option },
        inChat: { part: { number: place + 1, text: words } },
      });
    }
  }

  // Every answer the question invites is read: for the ask with two options and for the one
  // with three, where a bare yes picks nothing.
  test.each([
    [0, 0],
    [1, 1],
    [0, 2],
  ])(
    "the answers the question invites are recorded: answer %i of the first ask, %i of the second",
    async (ofTins, ofBrushes) => {
      const { repo, tins, brushes, deps } = await twoAsks();
      const refused = await record(repo, tins, "approve", deps);
      const { question, invited } = questionOf(refused.notice, 2);
      expect(invited).toEqual([TINS_ANSWERS.split(" / "), BRUSHES_ANSWERS.split(" / ")]);
      await replyIsRecorded(repo, question, [
        [tins, ["approve", "decline"][ofTins] ?? "", invited[0]?.[ofTins] ?? ""],
        [brushes, ["wait", "order", "no"][ofBrushes] ?? "", invited[1]?.[ofBrushes] ?? ""],
      ]);
    }
  );

  test("a title that holds numbers with marks leaves the question readable", async () => {
    const { repo, file } = await twoAsks();
    const phase = await file(APPROVAL, "Roll out phase 3: billing", "Roll it out?", [
      { label: "Roll out", value: "approve" },
      { label: "Hold it", value: "decline" },
    ]);
    const paper = await file(DIRECTION, "Paper: 1. A4? 2) Letter (b) other", "Which paper?", [
      { label: "Not now", value: "wait" },
      { label: "Yes, buy paper", value: "buy" },
    ]);
    const words = "yes roll it out and I will buy paper later";
    const deps = chatWith(secondsAfter(paper, 60, fromApp(words, 0)));
    const refused = await record(repo, phase, "approve", deps);
    expect(refused).toMatchObject({ recorded: false, refusal: NO_CLEAR_YES, blockedBy: "later" });
    const { question } = questionOf(refused.notice, 2);
    expect(question.split("\n").slice(1)).toEqual([
      `1. ${phase.shortId}, Roll out phase 3 billing, answer with yes / no`,
      `2. ${paper.shortId}, Paper 1 A4 2 Letter b other, answer with not now / yes`,
    ]);
    await replyIsRecorded(repo, question, [
      [phase, "approve", "yes"],
      [paper, "wait", "not now"],
    ]);
  });

  test("the same sentence is named for an ask whose picked option is no yes", async () => {
    const { repo, tins, file } = await twoAsks();
    const fence = await file(DIRECTION, "Which stain for the fence", "Walnut or oak?", [
      { label: "Walnut", value: "walnut" },
      { label: "Oak", value: "oak" },
    ]);
    const words = "yes clear them and walnut later";
    const deps = chatWith(secondsAfter(fence, 60, fromApp(words, 0)));
    const result = await respondWithTypedWords(
      repo,
      { id: fence.id, chat: CHAT, quote: "walnut", option: "walnut", recordedBy: ASKING_CHAT },
      deps
    );
    expect(result).toMatchObject({
      recorded: false,
      refusal: "words-pick-no-option",
      blockedBy: "later",
      mayAnswer: [{ id: tins.id, word: "clear" }],
    });
    expect(result.notice).toContain("does not split a sentence between two asks");
    expect(result.notice).toContain(
      `\n1. ${fence.shortId}, ${fence.title}, answer with walnut / oak\n`
    );
    expect(result.notice).toContain(`\n2. ${tins.shortId}, ${TINS_TITLE}, answer with yes / no\n`);
    await expectStillOpen(repo, fence);
    await expectStillOpen(repo, tins);
  });

  test("an ask filed after he typed the message is not named", async () => {
    const { tins, brushes } = await twoAsks();
    const filed = Date.parse(brushes.createdAt);
    const at = (ms: number) => new Date(filed + ms).toISOString();
    expect(asksTheWordsMayAnswer(tins, SENTENCE, CHAT, [tins, brushes], at(1))).toMatchObject([
      { ask: { id: brushes.id }, word: "order" },
    ]);
    expect(asksTheWordsMayAnswer(tins, SENTENCE, CHAT, [tins, brushes], at(-1))).toEqual([]);
    expect(asksTheWordsMayAnswer(tins, SENTENCE, CHAT, [tins, brushes], "")).toEqual([]);
  });

  test('"yes, but later" for a single ask is refused, with the word and the plain notice', async () => {
    const { repo, ask } = await waitingAsk(APPROVAL);
    const words = "yes, but later";
    const deps = chatWith(secondsAfter(ask, 60, fromApp(words, 0)));
    const result = await answer(repo, ask, deps, { quote: words });
    expect(result).toMatchObject({ recorded: false, refusal: NO_CLEAR_YES, blockedBy: "but" });
    expect(result.mayAnswer).toBeUndefined();
    expect(result.notice).toContain(
      'His message holds "but", a word that says no, later or only if'
    );
    await expectStillOpen(repo, ask);
  });

  test("a condition on one ask stays refused when the chat has another open ask", async () => {
    const { repo, tins, brushes } = await twoAsks();
    const words = "yes, but later";
    const deps = chatWith(secondsAfter(brushes, 60, fromApp(words, 0)));
    const result = await respondWithTypedWords(
      repo,
      { id: tins.id, chat: CHAT, quote: words, option: "approve", recordedBy: ASKING_CHAT },
      deps
    );
    expect(result).toMatchObject({ recorded: false, refusal: NO_CLEAR_YES, blockedBy: "but" });
    expect(result.mayAnswer).toBeUndefined();
    await expectStillOpen(repo, tins);
    await expectStillOpen(repo, brushes);
  });

  test("with a third open ask whose option word he typed, the question numbers all three", async () => {
    const { repo, tins, brushes, file } = await twoAsks();
    const fence = await file(DIRECTION, "Which stain for the fence", "Walnut or oak?", [
      { label: "Walnut", value: "walnut" },
      { label: "Oak", value: "oak" },
    ]);
    const words = "yes clear them, walnut, and I will order later";
    const deps = chatWith(secondsAfter(fence, 60, fromApp(words, 0)));
    const result = await record(repo, tins, "approve", deps);
    expect(result).toMatchObject({ recorded: false, refusal: NO_CLEAR_YES, blockedBy: "later" });
    expect(result.mayAnswer?.map((other) => other.word)).toEqual(["order", "walnut"]);
    expect(result.notice).toContain(
      `\n2. ${brushes.shortId}, ${BRUSHES_TITLE}, answer with ${BRUSHES_ANSWERS}\n`
    );
    expect(result.notice).toContain(
      `\n3. ${fence.shortId}, ${fence.title}, answer with walnut / oak\n`
    );
    for (const ask of [tins, brushes, fence]) await expectStillOpen(repo, ask);
  });

  test("an open ask of another chat is not named", async () => {
    const { repo, tins, deps } = await twoAsks(OTHER_CHAT);
    const result = await record(repo, tins, "approve", deps);
    expect(result).toMatchObject({ recorded: false, refusal: NO_CLEAR_YES, blockedBy: "later" });
    expect(result.mayAnswer).toBeUndefined();
    await expectStillOpen(repo, tins);
  });

  test("when the other open asks cannot be read, the plain refusal is returned and nothing is stored", async () => {
    const { repo, tins, brushes, deps } = await twoAsks();
    const noListing: FakeAskRepository = Object.create(repo, {
      listByState: {
        value: async () => {
          throw new Error("store gone");
        },
      },
    });
    const result = await record(noListing, tins, "approve", deps);
    expect(result).toMatchObject({ recorded: false, refusal: NO_CLEAR_YES, blockedBy: "later" });
    expect(result.mayAnswer).toBeUndefined();
    expect(result.notice).toContain(
      'His message holds "later", a word that says no, later or only if'
    );
    await expectStillOpen(repo, tins);
    await expectStillOpen(repo, brushes);
  });
});

describe("a numbered reply the operator typed in a chat", () => {
  const REPLY = "1. yes\n2. no\n3. the second one";
  const MERGE = [
    { label: "Merge", value: "approve" },
    { label: "Do not merge", value: "decline" },
  ];

  /** Three open asks in one store, and the chat's message that asks about them by number. */
  async function threeAsks() {
    const repo = new FakeAskRepository();
    let time = 0;
    const clock = {
      now: () => time,
      sleep: async (ms: number) => {
        time += ms;
      },
    };
    const file = async (
      kind: typeof APPROVAL | typeof DIRECTION,
      title: string,
      question: string,
      options: { label: string; value: string }[]
    ) => {
      const filed = await createAskWithFormLint(
        repo,
        {
          title,
          kind,
          question,
          options,
          blocking: true,
          waiterId: crypto.randomUUID(),
          callerActorId: ASKING_CHAT,
        },
        NO_WORKSPACE,
        clock
      );
      return filed.ask;
    };
    const door = await file(APPROVAL, DOOR_TITLE, "Merge it?", MERGE);
    const windowAsk = await file(APPROVAL, "Merge the window change", "Merge it?", MERGE);
    const colour = await file(
      DIRECTION,
      "Which colour for the door",
      "Paint the door red or keep it green?",
      [
        { label: "Red", value: "red" },
        { label: "Keep green", value: "green" },
      ]
    );
    // Each question names its ask by its short number. The store of this test gives ids that
    // are no UUIDs, so a link to an ask is covered where asks are made by hand (typed-answer.test.ts).
    const questions = [
      "Three things to decide:",
      "",
      `1. Merge the door change? (${door.shortId})`,
      `2. Merge the window change? (${windowAsk.shortId})`,
      `3. Red or green for the door? (${colour.shortId})`,
    ].join("\n");
    return { repo, door, windowAsk, colour, questions, file };
  }

  /** The chat asks, says what stands in `between`, and he replies. All after the newest ask. */
  const chatOf = (newest: Ask, questions: string, reply: string, ...between: Line[]) =>
    chatWith(
      secondsAfter(newest, 30, chatSaid(questions, 0)),
      ...between.map((line) => secondsAfter(newest, 40, line)),
      secondsAfter(newest, 60, fromApp(reply, 0))
    );
  const record = (repo: FakeAskRepository, ask: Ask, option: string, deps: TypedAnswerDeps) =>
    respondWithTypedWords(
      repo,
      { id: ask.id, chat: CHAT, quote: "yes", option, recordedBy: ASKING_CHAT },
      deps
    );

  test("each part is stored on the ask its question names: a yes, a no and the second option", async () => {
    const { repo, door, windowAsk, colour, questions } = await threeAsks();
    const deps = chatOf(colour, questions, REPLY);

    const first = await record(repo, door, "approve", deps);
    expect(first.recorded).toBeUndefined();
    expect(first.ask.response).toMatchObject({
      responder: OPERATOR,
      answeredVia: "chat",
      payload: { option: "approve", chosen: "approve" },
      inChat: { message: REPLY, part: { number: 1, text: "yes" } },
    });
    expect(first.notice).toContain("part 1 of his numbered reply");
    expect(evaluateAskRows([first.ask], door.id).verdict).toBe("approved");

    // The second part says no: it opens nothing, and it is stored as the decline.
    const asApproval = await record(repo, windowAsk, "approve", deps);
    expect(asApproval).toMatchObject({ recorded: false, refusal: NO_CLEAR_YES });
    await expectStillOpen(repo, windowAsk);
    const second = await record(repo, windowAsk, "decline", deps);
    expect(second.ask.response).toMatchObject({
      responder: OPERATOR,
      payload: { option: "decline", chosen: "decline" },
      inChat: { message: REPLY, part: { number: 2, text: "no" } },
    });
    expect(evaluateAskRows([second.ask], windowAsk.id).verdict).not.toBe("approved");

    const third = await record(repo, colour, "green", deps);
    expect(third.ask.response).toMatchObject({
      responder: OPERATOR,
      payload: { option: "green", chosen: "green" },
      inChat: { message: REPLY, part: { number: 3, text: "the second one" } },
    });

    // An ask that is answered is not answered again.
    await expect(record(repo, door, "approve", deps)).rejects.toThrow('"closed" state');
  });

  test("with another numbered list of the chat in between, nothing is stored on any ask", async () => {
    const { repo, door, windowAsk, colour, questions } = await threeAsks();
    const steps = chatSaid("Next steps:\n1. Build it\n2. Ship it", 0);
    const deps = chatOf(colour, questions, REPLY, steps);
    for (const [ask, option] of [
      [door, "approve"],
      [windowAsk, "decline"],
      [colour, "green"],
    ] as const) {
      const result = await record(repo, ask, option, deps);
      expect(result).toMatchObject({ recorded: false, refusal: "two-numbered-lists" });
      expect(result.notice).toContain(STILL_OPEN);
      await expectStillOpen(repo, ask);
    }
  });

  test("with a later list of the chat numbered in another style, no approval is stored", async () => {
    const { repo, door, windowAsk, colour, questions } = await threeAsks();
    const later = chatSaid("(1) Delete the old branch? (2) Drop the log table?", 0);
    const deps = chatOf(colour, questions, REPLY, later);
    for (const [ask, option] of [
      [door, "approve"],
      [windowAsk, "decline"],
      [colour, "green"],
    ] as const) {
      const result = await record(repo, ask, option, deps);
      expect(result).toMatchObject({ recorded: false, refusal: "later-message-may-be-meant" });
      expect(result.notice).toContain(STILL_OPEN);
      await expectStillOpen(repo, ask);
    }
  });

  test('"1. yes, unless it costs something" stores nothing', async () => {
    const { repo, door, colour } = await threeAsks();
    const question = `1. Merge the door change? (${door.shortId})`;
    const deps = chatOf(colour, question, "1. yes, unless it costs something");
    const result = await record(repo, door, "approve", deps);
    expect(result).toMatchObject({ recorded: false, refusal: NO_CLEAR_YES });
    await expectStillOpen(repo, door);
    const stored = await repo.getById(door.id);
    expect(evaluateAskRows(stored ? [stored] : [], door.id).verdict).toBe("not-approved");
  });

  test("a question that names its ask by title alone is read against the other open asks", async () => {
    const { repo, door, colour, file } = await threeAsks();
    const longer = await file(APPROVAL, `${DOOR_TITLE} to production`, "Merge it?", MERGE);
    const second = `2. Red or green for the door? (${colour.shortId})`;
    const reply = "1. yes\n2. the second one";
    // The question holds the longer title, and the shorter title stands in it as a whole.
    const byTitle = chatOf(longer, `1. ${DOOR_TITLE} to production?\n${second}`, reply);
    for (const ask of [door, longer]) {
      expect(await record(repo, ask, "approve", byTitle)).toMatchObject({
        recorded: false,
        refusal: "question-names-more-asks",
      });
      await expectStillOpen(repo, ask);
    }
    // Named by its short number, the longer one is tied for certain.
    const byNumber = chatOf(
      longer,
      `1. ${DOOR_TITLE} to production? (${longer.shortId})\n${second}`,
      reply
    );
    expect((await record(repo, longer, "approve", byNumber)).ask.state).toBe("closed");
    await expectStillOpen(repo, door);
    // With no other open ask whose title is like it, a title alone names its ask.
    const alone = chatOf(longer, `1. ${DOOR_TITLE}?\n${second}`, reply);
    expect((await record(repo, door, "approve", alone)).ask.state).toBe("closed");
  });

  test("words after the last answer stop every part; the last part's ask is read from the store", async () => {
    const { repo, door, colour, questions } = await threeAsks();
    const late = chatOf(colour, questions, "1. yes\n2. no\n3. keep green, but not this week");
    expect(await record(repo, door, "approve", late)).toMatchObject({
      recorded: false,
      refusal: "words-around-the-parts",
    });
    await expectStillOpen(repo, door);
    // "keep green" is no bare yes or no: only the stored ask shows that it names an option.
    const named = chatOf(colour, questions, "1. yes\n2. no\n3. keep green");
    expect((await record(repo, door, "approve", named)).ask.state).toBe("closed");
  });
});
