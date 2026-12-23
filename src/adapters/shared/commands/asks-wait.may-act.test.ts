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

async function fileAsk(receipt: boolean) {
  const repo = new FakeAskRepository();
  const { id } = await repo.create({
    ...QUESTION,
    classifierVersion: "v1",
    requestor: OWNER,
    filedByAgentId: OWNER,
    routingTarget: "operator",
    ...(receipt ? { blockingWaitDigest: blockingWaitDigest(RECEIPT, QUESTION) } : {}),
  });
  for (const state of ["classified", "routed", "suspended"] as const) {
    await repo.transition(id, state);
  }
  const answer = async () => {
    const input = { response: { responder: "operator", payload: { chosen: "alert" } } };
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

describe("may this chat act (mt#6160)", () => {
  test("a claimed answer of its own: yes, once, and never a word against it", async () => {
    const ask = await fileAsk(true);
    await ask.answer();

    const sentence = await wait(ask, { waiterId: RECEIPT, claim: true });

    expectSentence(sentence, "may act on it once");
    expect(sentence).not.toContain("do not act");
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
