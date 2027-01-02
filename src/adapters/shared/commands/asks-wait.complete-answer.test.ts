import { describe, expect, test } from "bun:test";
import { blockingWaitDigest } from "@minsky/domain/ask/blocking-wait";
import { BLOCKING_WAIT_KEY, editAskContent } from "@minsky/domain/ask/edit";
import { FakeAskRepository } from "@minsky/domain/ask/repository";
import type { Ask } from "@minsky/domain/ask/types";
import type { CommandExecutionContext } from "../command-registry";
import { formatAskWaitMessage } from "./asks";
import { mayActOnRead, runAsksWait } from "./asks-wait";

const OWNER = "com.anthropic.claude-code:conv:1025b121-c553-4555-9910-70a78be4ed39";
const APPROVAL = "authorization.approve";
const DIRECTION = "direction.decide";
const REDIRECT = "Fix the check instead. Leave the exception unused.";
const YES = { chosen: "approve" };
const DENIAL = { chosen: "deny" };
const EDIT_LIMIT = "do not act or refile";
const EDIT_RECOVERY = "a successful claim or separate explicit operator confirmation";
const READ_BOTH = /payload and (?:the )?note together/i;

async function example(
  kind: typeof APPROVAL | typeof DIRECTION = APPROVAL,
  repo = new FakeAskRepository(),
  withReceipt = true
) {
  const waiterId = crypto.randomUUID();
  const question = {
    kind,
    title: "Example check",
    question: "How should the example proceed?",
    options: (kind === APPROVAL ? ["approve", "deny"] : ["test", "document"]).map((value) => ({
      label: value,
      value,
    })),
  };
  const { id } = await repo.create({
    ...question,
    requestor: OWNER,
    filedByAgentId: OWNER,
    classifierVersion: "v1",
    routingTarget: "operator",
    ...(withReceipt ? { blockingWaitDigest: blockingWaitDigest(waiterId, question) } : {}),
  });
  for (const state of ["classified", "routed", "suspended"] as const) {
    await repo.transition(id, state);
  }
  const answer = async (response: NonNullable<Ask["response"]>) => {
    await repo.respondAndClose(id, { response }, { response });
  };
  const wait = (params: {
    waiterId?: string;
    callerActorId?: string;
    claim?: boolean;
    untilAnswered?: boolean;
  }) =>
    runAsksWait(
      { id, callerActorId: OWNER, ...params },
      { interface: params.untilAnswered ? "cli" : "mcp" } as CommandExecutionContext,
      { repo }
    );
  return { id, repo, waiterId, answer, wait, claim: () => wait({ waiterId, claim: true }) };
}

function expectLimits(result: Awaited<ReturnType<typeof runAsksWait>>) {
  expect(result).toHaveProperty(
    "mayAct",
    expect.stringMatching(/notes? (?:add|grant)s? no (?:extra )?authority/i)
  );
  expect(result).toHaveProperty("mayAct", expect.stringMatching(/stop .*conflict|conflict.*stop/i));
}

function expectChatGuidance(result: Awaited<ReturnType<typeof runAsksWait>>) {
  const fields = Object.keys(result);
  expect(result).toHaveProperty("answerGuidance", expect.stringContaining("response.inChat.part"));
  expect(result).toHaveProperty(
    "answerGuidance",
    expect.stringContaining("response.inChat.message")
  );
  expect(result).toHaveProperty(
    "answerGuidance",
    expect.stringMatching(/recorder's inChat.note is separate/)
  );
  expect(fields.indexOf("answerGuidance")).toBeLessThan(fields.indexOf("response"));
  expect(fields.indexOf("response")).toBeLessThan(fields.indexOf("approved"));
  expectLimits(result);
}

function expectNoAnswer(result: Awaited<ReturnType<typeof runAsksWait>>, status: string) {
  expect(result).toMatchObject({ status, approved: false });
  expect(result).not.toHaveProperty("response");
  expect(result).not.toHaveProperty("answerGuidance");
  expect(JSON.stringify(result)).not.toContain(REDIRECT);
}

describe("keeping the decision and all the operator's words together", () => {
  test("a claimed approval with a change of direction shows the limits before the boolean", async () => {
    const ask = await example();
    const response = { responder: "operator", payload: YES, note: REDIRECT };
    await ask.answer(response);

    const claimed = await ask.claim();
    expect(claimed).toMatchObject({ status: "answered", approved: true, response });
    expectLimits(claimed);
    const fields = Object.keys(claimed);
    expect(fields.indexOf("response")).toBeLessThan(fields.indexOf("approved"));
    expect(fields.indexOf("mayAct")).toBeLessThan(fields.indexOf("approved"));
    expect(claimed).toHaveProperty("mayAct", expect.stringMatching(READ_BOTH));
    expect(claimed).toHaveProperty("mayAct", expect.stringMatching(/conflict|broader/i));
    expect(JSON.stringify(claimed).split(REDIRECT)).toHaveLength(2);
    expectNoAnswer(await ask.claim(), "unarmed");
  });

  test.each([
    {
      kind: APPROVAL,
      payload: DENIAL,
      note: "Only reconsider after testing.",
      limit: /not a plain yes/,
    },
    {
      kind: APPROVAL,
      payload: { ...YES, note: "Use the copy." },
      note: "No writes.",
      limit: /not a plain yes/,
    },
    {
      kind: DIRECTION,
      payload: { chosen: "test" },
      note: REDIRECT,
      limit: /approves nothing/,
    },
    {
      kind: DIRECTION,
      payload: "Use option two.\nKeep the first draft.",
      note: "For the demo only.\n  Keep both.",
      limit: /approves nothing/,
    },
  ] as const)(
    "a qualified answer keeps both fields and its limits %#",
    async ({ kind, payload, note, limit }) => {
      const ask = await example(kind);
      const response = { responder: "operator", payload, note };
      await ask.answer(response);
      const result = await ask.claim();
      expect(result).toMatchObject({ status: "answered", approved: false });
      expect(result).toHaveProperty("response", response);
      expect(result).toHaveProperty("mayAct", expect.stringMatching(READ_BOTH));
      expect(result).toHaveProperty("mayAct", expect.stringMatching(limit));
      expectLimits(result);
    }
  );

  test("an answer without a note gains no invented words", async () => {
    const ask = await example();
    const response = { responder: "operator", payload: YES };
    await ask.answer(response);
    const result = await ask.claim();
    expect(result).toMatchObject({ status: "answered", approved: true, response });
    expect(result).not.toHaveProperty("response.note");
    expectLimits(result);
    expect(result).toHaveProperty("mayAct", expect.stringContaining("may act on it once"));
  });

  test("an ordinary read shows the response ahead of the full record and cannot consume a claim", async () => {
    const ask = await example();
    const response = { responder: "operator", payload: YES, note: REDIRECT };
    await ask.answer(response);
    const read = await ask.wait({});
    expect(read).toMatchObject({ resolved: true, response, ask: { response } });
    expect(read).toHaveProperty("mayAct", expect.stringContaining("do not act"));
    const fields = Object.keys(read);
    expect(fields.indexOf("mayAct")).toBeLessThan(fields.indexOf("ask"));
    expect(fields.indexOf("response")).toBeLessThan(fields.indexOf("ask"));
    expect(await ask.claim()).toMatchObject({ status: "answered", approved: true, response });
  });

  test.each([true, false])(
    "a read gives limits without authorizing work, receipt %s",
    async (receipt) => {
      const ask = await example(DIRECTION, new FakeAskRepository(), receipt);
      await ask.answer({ responder: "operator", payload: { chosen: "test" }, note: REDIRECT });
      const read = await ask.wait({});
      expect(read).toHaveProperty(
        "answerGuidance",
        expect.stringContaining("never grants extra authority")
      );
      expect(read).toHaveProperty(
        "answerGuidance",
        expect.stringContaining("stop the broader action")
      );
      expect(Object.keys(read).indexOf("answerGuidance")).toBeLessThan(
        Object.keys(read).indexOf("response")
      );
      if (receipt) expectLimits(await ask.claim());
      else expect(read).not.toHaveProperty("mayAct");
    }
  );

  test("a receiptless read preserves the same words without suggesting a claim", async () => {
    const ask = await example(APPROVAL, new FakeAskRepository(), false);
    const response = { responder: "operator", payload: DENIAL, note: REDIRECT };
    await ask.answer(response);
    const read = await ask.wait({});
    expect(read).toMatchObject({ resolved: true, response });
    expect(read).not.toHaveProperty("mayAct");
    expect(Object.keys(read).indexOf("response")).toBeLessThan(Object.keys(read).indexOf("ask"));
  });

  test("a wake, a wrong receipt and another chat never receive the answer", async () => {
    const ask = await example();
    const { waiterId } = ask;
    await ask.answer({ responder: "operator", payload: YES, note: REDIRECT });
    expectNoAnswer(await ask.wait({ waiterId }), "ready");
    expectNoAnswer(await ask.wait({ waiterId, untilAnswered: true }), "ready");
    expectNoAnswer(await ask.wait({ waiterId: crypto.randomUUID(), claim: true }), "unarmed");
    expectNoAnswer(await ask.wait({ waiterId, callerActorId: "another", claim: true }), "unarmed");
    expect(await ask.claim()).toMatchObject({ status: "answered", response: { note: REDIRECT } });
  });

  test("an old receipt cannot claim an answer to a different question", async () => {
    const ask = await example();
    await editAskContent(ask.repo, { id: ask.id, question: "Use a different example?" });
    await ask.answer({ responder: "operator", payload: YES, note: REDIRECT });
    expectNoAnswer(await ask.claim(), "unarmed");
    const read = await ask.wait({});
    expect(read).toHaveProperty("mayAct", expect.stringContaining(EDIT_LIMIT));
  });

  test("a renewed receipt still works after the filer corrects the question", async () => {
    const ask = await example();
    const { receipt } = await editAskContent(ask.repo, {
      id: ask.id,
      question: "Apply only to the example?",
      waiterId: ask.waiterId,
    });
    if (!receipt?.renewed) throw new Error("Expected a replacement receipt");
    await ask.answer({ responder: "operator", payload: YES, note: REDIRECT });
    expectNoAnswer(await ask.claim(), "unarmed");
    const read = await ask.wait({});
    expect(read).toHaveProperty("mayAct", expect.stringContaining(EDIT_LIMIT));
    expect(read).toHaveProperty("mayAct", expect.stringContaining("current receipt"));
    if (!("resolved" in read) || !read.resolved) throw new Error("Missing edited read");
    expect(mayActOnRead(read.ask)).toContain("current receipt");
    expect(mayActOnRead(read.ask)).toContain(EDIT_RECOVERY);
    expect(read).toHaveProperty("mayAct", expect.stringContaining(EDIT_RECOVERY));
    expectNoAnswer(await ask.wait({ waiterId: receipt.waiterId }), "ready");
    const result = await ask.wait({ waiterId: receipt.waiterId, claim: true });
    expect(result).toMatchObject({
      status: "answered",
      approved: true,
      response: { note: REDIRECT },
    });
  });

  test("an edit after a replacement can invalidate that replacement too", async () => {
    const ask = await example();
    const { receipt } = await editAskContent(ask.repo, {
      id: ask.id,
      question: "Make a new example?",
      waiterId: ask.waiterId,
    });
    if (!receipt?.renewed) throw new Error("Expected a replacement receipt");
    await editAskContent(ask.repo, { id: ask.id, question: "Change the next example?" });
    await ask.answer({ responder: "operator", payload: YES, note: REDIRECT });
    const read = await ask.wait({});
    if (!("resolved" in read) || !read.resolved) throw new Error("Missing edited read");
    expectNoAnswer(await ask.wait({ waiterId: receipt.waiterId, claim: true }), "unarmed");
    for (const hint of [mayActOnRead(read.ask), "mayAct" in read ? read.mayAct : undefined]) {
      expect(hint).toContain(EDIT_LIMIT);
      // The short hint must preserve both routes even if the replacement is now unusable.
      expect(hint).toContain(EDIT_RECOVERY);
      expect(hint).toContain("Unverified current receipt");
      expect(hint?.length).toBeLessThanOrEqual(119);
      expect(hint).not.toContain("can claim");
    }
  });

  test("an agent's recorded note never becomes an operator direction", async () => {
    const ask = await example();
    await ask.answer({ responder: OWNER, payload: YES, note: REDIRECT });
    expectNoAnswer(await ask.claim(), "unarmed");
    const read = await ask.wait({});
    expect(read).toHaveProperty("mayAct", expect.stringContaining("nothing to claim"));
    if (!("resolved" in read) || !read.resolved) throw new Error("Missing ordinary read");
    expect(read).not.toHaveProperty("answerGuidance");
    const text = formatAskWaitMessage(read);
    expect(text).toContain(REDIRECT);
    expect(text).not.toContain("Note from the operator");
  });

  test("a numbered chat reply retains its own part and keeps the recorder's note separate", async () => {
    const ask = await example(DIRECTION);
    const part = { number: 2, question: "Which example?", text: "Test the second example only." };
    const response = {
      responder: "operator",
      answeredVia: "chat" as const,
      payload: { chosen: "test" },
      note: "Only after the demo.",
      inChat: {
        chat: "example",
        at: "2026-12-29T12:00:00Z",
        lineId: "line-2",
        quote: part.text,
        message: `1. Yes.\n2. ${part.text}`,
        part,
        recordedBy: OWNER,
        note: "Recorded from the second line.",
        title: "Example check",
        question: part.question,
        questionShownBefore: true,
        saidBefore: part.question,
      },
    };
    await ask.answer(response);
    const result = await ask.claim();
    expect(result).toHaveProperty("response", response);
    expect(result).toHaveProperty("mayAct", expect.stringMatching(READ_BOTH));
    expectChatGuidance(result);
  });

  test("a claimed chat approval without a sibling note still points to the typed limits", async () => {
    const ask = await example();
    const message = "Approve for the test project only.";
    const question = "How should the example proceed?";
    const response = {
      responder: "operator",
      answeredVia: "chat" as const,
      payload: YES,
      inChat: {
        chat: "example",
        at: "2026-12-29T12:00:00Z",
        lineId: "one",
        quote: message,
        message,
        recordedBy: OWNER,
        note: "Recorded by the agent.",
        title: "Example check",
        question,
        questionShownBefore: true,
        saidBefore: question,
      },
    };
    await ask.answer(response);
    const result = await ask.claim();
    expect(result).toMatchObject({ status: "answered", approved: true, response });
    expect(result).not.toHaveProperty("response.note");
    expectChatGuidance(result);
    expectNoAnswer(await ask.claim(), "unarmed");
  });

  test("a missing follow-up read must not turn a refusal into an instruction to act", async () => {
    class MissingAfterClaim extends FakeAskRepository {
      override async getById(id: string) {
        const ask = await super.getById(id);
        return ask?.response && !ask.metadata[BLOCKING_WAIT_KEY] ? null : ask;
      }
    }
    const ask = await example(APPROVAL, new MissingAfterClaim());
    const response = { responder: "operator", payload: DENIAL, note: REDIRECT };
    await ask.answer(response);
    const result = await ask.claim();
    expect(result).toMatchObject({ status: "answered", approved: false, response });
    expect(result).toHaveProperty("mayAct", expect.stringMatching(/do not act/i));
    expectLimits(result);
    expectNoAnswer(await ask.claim(), "unarmed");
  });
});

describe("question in the operator note after a successful claim (mt#7031)", () => {
  test("a claimed answer whose note asks a question adds chat-first guidance", async () => {
    const ask = await example();
    await ask.answer({
      responder: "operator",
      payload: YES,
      note: "Are there any downsides? That seems fine, right?",
    });

    const claimed = await ask.claim();
    expect(claimed).toHaveProperty(
      "questionInNote",
      expect.stringMatching(/answer it in the chat before any other work/i)
    );
  });

  test("a claimed answer whose note does not ask a question adds no extra line", async () => {
    const ask = await example();
    await ask.answer({ responder: "operator", payload: YES, note: "ok" });

    const claimed = await ask.claim();
    expect(claimed).not.toHaveProperty("questionInNote");
  });
});
