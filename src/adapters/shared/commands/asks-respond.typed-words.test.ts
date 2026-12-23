/** An answer the operator typed in a chat, recorded by an agent and looked up by Minsky (mt#6084). */
import { describe, expect, test } from "bun:test";
import { waitForBlockingAsk } from "@minsky/domain/ask/blocking-wait";
import { FakeAskRepository } from "@minsky/domain/ask/repository";
import type { Ask } from "@minsky/domain/ask/types";
import {
  NOT_FROM_A_PERSON,
  chatSaid,
  fromApp,
  fromTerminal,
  typedWhileBusy,
} from "@minsky/domain/principal-words/fixtures";
import { evaluateAskRows } from "../../../../.minsky/hooks/ask-verification";
import { createAskWithFormLint } from "./asks";
import { OPERATOR, respondWithTypedWords, type TypedAnswerDeps } from "./asks-respond";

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
const DIRECTION = "direction.decide";

async function waitingAsk(kind: typeof APPROVAL | typeof DIRECTION) {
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
      title: approval ? "Merge the door change" : "Which colour for the door",
      kind,
      question: approval ? "Merge it?" : "Paint the door red or keep it green?",
      options: approval
        ? [
            { label: "Merge", value: "approve" },
            { label: "Do not merge", value: "decline" },
          ]
        : [
            { label: "Red", value: "red" },
            { label: "Keep green", value: "green" },
          ],
      blocking: true,
      waiterId: WAITER,
      callerActorId: ASKING_CHAT,
    },
    { workspaceRoot: "/__nonexistent_test_dir_for_asks_create__" },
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
    ["in the app", fromApp(WORDS, 0)],
    ["in a terminal", fromTerminal(WORDS, 0)],
    ["while the chat was busy", typedWhileBusy(WORDS, 0)],
  ])("typed %s is accepted, whichever chat records it", async (_how, line) => {
    for (const recordedBy of [ASKING_CHAT, OTHER_CHAT]) {
      const { repo, ask } = await waitingAsk(APPROVAL);
      const deps = chatWith(secondsAfter(ask, 60, line));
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
          title: "Merge the door change",
          question: "Merge it?",
          option: "approve",
        },
      });
      expect(result.notice).toContain("Counted as the operator's answer");
    }
  });

  test("after it is accepted, the merge check approves and the asking chat's wait gets it", async () => {
    const { repo, ask, wait } = await waitingAsk(APPROVAL);
    const { ask: closed } = await answer(
      repo,
      ask,
      chatWith(secondsAfter(ask, 60, fromApp(WORDS, 0))),
      { recordedBy: OTHER_CHAT }
    );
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
      expect(result.notice).toContain("Nothing was recorded and the ask is still open.");
      await expectStillOpen(repo, ask);
    }
  );

  test("the first message of a chat is not accepted", async () => {
    const { repo, ask } = await waitingAsk(APPROVAL);
    const first = secondsAfter(ask, 60, fromTerminal(WORDS, 0));
    const deps: TypedAnswerDeps = { ...chatWith(), readChat: () => [[first]] };
    expect(await answer(repo, ask, deps)).toMatchObject({ recorded: false });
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
    const words = "Okay, can we proceed?";
    const deps = chatWith(secondsAfter(ask, 60, fromApp(words, 0)));
    const result = await answer(repo, ask, deps, { quote: words, option: "red" });
    expect(result).toMatchObject({ recorded: false, refusal: "words-are-a-question" });
    expect(deps.reads).toBe(0);
    await expectStillOpen(repo, ask);
  });

  test("a bare proceed does not pick an option that is not a yes", async () => {
    const { repo, ask } = await waitingAsk(DIRECTION);
    const deps = chatWith(secondsAfter(ask, 60, fromApp("proceed", 0)));
    const result = await answer(repo, ask, deps, { quote: "proceed", option: "red" });
    expect(result).toMatchObject({ recorded: false, refusal: "words-pick-no-option" });
    await expectStillOpen(repo, ask);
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
  });

  test("an ask that is already closed is refused as before", async () => {
    const { repo, ask } = await waitingAsk(APPROVAL);
    const deps = chatWith(secondsAfter(ask, 60, fromApp(WORDS, 0)));
    await answer(repo, ask, deps);
    await expect(answer(repo, ask, deps)).rejects.toThrow('"closed" state');
  });
});
