/**
 * mt#6160: an answer of `asks.wait-for-response` says whether this chat may act on it,
 * and that a timeout is no yes.
 */
import { describe, expect, test } from "bun:test";
import { blockingWaitDigest } from "@minsky/domain/ask/blocking-wait";
import { FakeAskRepository } from "@minsky/domain/ask/repository";
import type { CommandExecutionContext } from "../command-registry";
import { runAsksWait } from "./asks-wait";

const OWNER = "com.anthropic.claude-code:conv:0b6f6c55-4d59-4a0e-9a53-5e1f7ad0c001";
const RECEIPT = "8563653b-eaf7-4355-9df9-7a30d8001c22";
const QUESTION = {
  kind: "direction.decide" as const,
  title: "Which fix first?",
  question: "Choose the fix to build first.",
  options: [
    { label: "Stop check", value: "stop-check" },
    { label: "Alert", value: "alert" },
  ],
};

const APPROVAL = {
  kind: "authorization.approve" as const,
  title: "Delete the old rows?",
  question: "Approve deleting the old rows.",
  options: [
    { label: "Approve", value: "approve" },
    { label: "Deny", value: "deny" },
  ],
};

async function fileAsk(receipt: boolean, question: typeof QUESTION | typeof APPROVAL = QUESTION) {
  const repo = new FakeAskRepository();
  const { id } = await repo.create({
    ...question,
    classifierVersion: "v1",
    requestor: OWNER,
    filedByAgentId: OWNER,
    routingTarget: "operator",
    ...(receipt ? { blockingWaitDigest: blockingWaitDigest(RECEIPT, question) } : {}),
  });
  for (const state of ["classified", "routed", "suspended"] as const) {
    await repo.transition(id, state);
  }
  const answer = async (
    payload: Record<string, unknown> = { chosen: "alert" },
    responder: "operator" | typeof OWNER = "operator"
  ) => {
    const input = { response: { responder, payload } };
    await repo.respondAndClose(id, input, input);
  };
  return { repo, id, answer };
}

async function wait(
  { repo, id }: { repo: FakeAskRepository; id: string },
  params: { waiterId?: string; claim?: boolean } = {}
) {
  let time = 0;
  const result = await runAsksWait(
    { id, callerActorId: OWNER, timeoutSeconds: 1, ...params },
    { interface: "mcp" } as CommandExecutionContext,
    {
      repo,
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      },
    }
  );
  return (result as { mayAct?: string }).mayAct;
}

function expectSentence(sentence: string | undefined, part: string) {
  expect(sentence).toContain(part);
  expect(sentence?.length).toBeLessThanOrEqual(200);
}

async function waitInBackground(ask: { repo: FakeAskRepository; id: string }) {
  const result = await runAsksWait(
    { id: ask.id, waiterId: RECEIPT, untilAnswered: true },
    { interface: "cli" } as CommandExecutionContext,
    { repo: ask.repo, now: () => 0, sleep: async () => {} }
  );
  return (result as { mayAct?: string }).mayAct;
}

describe("may this chat act (mt#6160)", () => {
  test("a background wait that ends on an agent's answer: nothing to claim", async () => {
    const ask = await fileAsk(true);
    await ask.answer({ chosen: "alert" }, OWNER);

    expectSentence(await waitInBackground(ask), "nothing to claim");
  });

  test("a background wait that ends on an edited question: do not act", async () => {
    const ask = await fileAsk(true);
    const found = await ask.repo.getById(ask.id);
    if (found) found.question = "Another question.";
    ask.repo.getById = async () => found;

    expectSentence(await waitInBackground(ask), "do not act");
  });

  test("a claimed, plain approval: yes, once, and never a word against it", async () => {
    const ask = await fileAsk(true, APPROVAL);
    await ask.answer({ chosen: "approve" });

    const sentence = await wait(ask, { waiterId: RECEIPT, claim: true });

    expectSentence(sentence, "may act on it once");
    expect(sentence).not.toContain("do not");
  });

  test.each([
    ["a refusal", { chosen: "deny" }],
    ["a condition", { chosen: "approve", note: "only the oldest ten" }],
  ])("a claimed approval question with %s is no plain yes", async (_name, payload) => {
    const ask = await fileAsk(true, APPROVAL);
    await ask.answer(payload);

    const sentence = await wait(ask, { waiterId: RECEIPT, claim: true });

    expectSentence(sentence, "not a plain yes");
    expect(sentence).not.toContain("may act");
  });

  test("a claimed choice approves nothing beyond its words", async () => {
    const ask = await fileAsk(true);
    await ask.answer();

    const sentence = await wait(ask, { waiterId: RECEIPT, claim: true });

    expectSentence(sentence, "approves nothing beyond its own words");
    expect(sentence).not.toContain("may act");
  });

  test.each([
    ["a bare wait", {}],
    ["a wait with the receipt", { waiterId: RECEIPT }],
    ["a claim", { waiterId: RECEIPT, claim: true }],
  ])("an agent's answer, on %s: nothing to claim", async (_name, params) => {
    const ask = await fileAsk(true);
    await ask.answer({ chosen: "alert" }, OWNER);

    const sentence = await wait(ask, params);

    expectSentence(sentence, "nothing to claim");
    expect(sentence).not.toContain("claim: true");
  });

  test("an early claim on an open question: a timeout is no yes", async () => {
    const ask = await fileAsk(true);

    expectSentence(await wait(ask, { waiterId: RECEIPT, claim: true }), "timeout is no yes");
  });

  test("an answer that waits for its claim: not yet", async () => {
    const ask = await fileAsk(true);
    await ask.answer();

    expectSentence(await wait(ask, { waiterId: RECEIPT }), "claim: true");
    expectSentence(await wait(ask), "do not act");
  });

  test.each([{ waiterId: RECEIPT }, {}])("no answer yet: a timeout is no yes %p", async (p) => {
    expectSentence(await wait(await fileAsk(true), p), "timeout is no yes");
  });

  test("an answer filed without a receipt has no claim to speak of", async () => {
    const ask = await fileAsk(false);
    await ask.answer();

    expect(await wait(ask)).toBeUndefined();
  });

  test("a claim that finds no receipt says nothing: it may have been this chat's own", async () => {
    const ask = await fileAsk(true);
    await ask.answer();
    await wait(ask, { waiterId: RECEIPT, claim: true });

    expect(await wait(ask, { waiterId: RECEIPT, claim: true })).toBeUndefined();
  });
});
