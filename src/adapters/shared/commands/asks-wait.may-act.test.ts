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

// The longest sentence the pull request states for this answer.
const LONGEST = 119;
const TIMEOUT_NO_YES = "timeout is no yes";

function expectSentence(sentence: string | undefined, part: string) {
  expect(sentence).toContain(part);
  expect(sentence?.length).toBeLessThanOrEqual(LONGEST);
}

// An edited or agent-closed Ask: never file it again, wait for the operator's own word.
function expectNoRefile(sentence: string | undefined) {
  expect(sentence).not.toContain("new Ask");
  expect(sentence).toContain("confirm");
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

    const sentence = await waitInBackground(ask);

    expectSentence(sentence, "nothing to claim");
    expectNoRefile(sentence);
  });

  test("a background wait that ends on an edited question: do not act", async () => {
    const ask = await fileAsk(true);
    const found = await ask.repo.getById(ask.id);
    if (found) found.question = "Another question.";
    ask.repo.getById = async () => found;

    const sentence = await waitInBackground(ask);

    expectSentence(sentence, "do not act or refile");
    expect(sentence).toContain("by id only to report");
    expectNoRefile(sentence);
  });

  test("a note is context for the owner and never authorizes a declined choice", async () => {
    for (const chosen of ["approve", "deny"]) {
      const { repo, id } = await fileAsk(true, APPROVAL);
      const note = chosen === "approve" ? "Only use the test copy." : "I might approve it later.";
      const response = { responder: "operator", payload: { chosen }, note };
      await repo.respondAndClose(id, { response }, { response });
      const result = await runAsksWait(
        { id, callerActorId: OWNER, waiterId: RECEIPT, claim: true },
        { interface: "mcp" } as CommandExecutionContext,
        { repo }
      );
      expect(result).toMatchObject({
        status: "answered",
        approved: chosen === "approve",
        response,
      });
      expectSentence(
        (result as { mayAct?: string }).mayAct,
        chosen === "approve" ? "note" : "not a plain yes"
      );
    }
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
    expectNoRefile(sentence);
  });

  test("an early claim on an open question: a timeout is no yes", async () => {
    const ask = await fileAsk(true);

    expectSentence(await wait(ask, { waiterId: RECEIPT, claim: true }), TIMEOUT_NO_YES);
  });

  test("an answer that waits for its claim: not yet", async () => {
    const ask = await fileAsk(true);
    await ask.answer();

    expectSentence(await wait(ask, { waiterId: RECEIPT }), "claim: true");
    expectSentence(await wait(ask), "do not act");
  });

  test.each([{ waiterId: RECEIPT }, {}])("no answer yet: a timeout is no yes %p", async (p) => {
    expectSentence(await wait(await fileAsk(true), p), TIMEOUT_NO_YES);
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

  test("an unavailable final read returns unarmed without mayAct alongside a real open control", async () => {
    const openAsk = await fileAsk(true);
    const brokenAsk = await fileAsk(true);
    let brokenSleeps = 0;
    const baseGetById = brokenAsk.repo.getById.bind(brokenAsk.repo);
    brokenAsk.repo.getById = async (id: string) => {
      if (brokenSleeps >= 3) throw new Error("synthetic final read failure");
      return baseGetById(id);
    };

    let brokenTime = 0;
    const brokenResult = await runAsksWait(
      { id: brokenAsk.id, callerActorId: OWNER, waiterId: RECEIPT },
      { interface: "mcp" } as CommandExecutionContext,
      {
        repo: brokenAsk.repo,
        now: () => brokenTime,
        sleep: async (ms) => {
          brokenSleeps += 1;
          brokenTime += ms;
        },
      }
    );

    let openTime = 0;
    const openResult = await runAsksWait(
      { id: openAsk.id, callerActorId: OWNER, waiterId: RECEIPT },
      { interface: "mcp" } as CommandExecutionContext,
      {
        repo: openAsk.repo,
        now: () => openTime,
        sleep: async (ms) => {
          openTime += ms;
        },
      }
    );

    expect(brokenResult).toMatchObject({ id: brokenAsk.id, status: "unarmed", approved: false });
    expect(brokenResult).not.toHaveProperty("mayAct");
    expect(brokenResult).not.toHaveProperty("next");

    expect(openResult).toMatchObject({
      id: openAsk.id,
      status: "pending",
      approved: false,
      waiterId: RECEIPT,
    });
    expectSentence((openResult as { mayAct?: string }).mayAct, TIMEOUT_NO_YES);
  });

  test("an answer landing in the final wait interval yields ready with a claim instruction, then one claim", async () => {
    const ask = await fileAsk(true, APPROVAL);
    let sleeps = 0;
    let time = 0;
    const result = await runAsksWait(
      { id: ask.id, callerActorId: OWNER, waiterId: RECEIPT },
      { interface: "mcp" } as CommandExecutionContext,
      {
        repo: ask.repo,
        now: () => time,
        sleep: async (ms) => {
          sleeps += 1;
          time += ms;
          if (sleeps === 3) await ask.answer({ chosen: "approve" });
        },
      }
    );

    expect(result).toMatchObject({
      id: ask.id,
      status: "ready",
      approved: false,
      waiterId: RECEIPT,
    });
    expect(result).not.toHaveProperty("response");
    expectSentence((result as { mayAct?: string }).mayAct, "claim: true");

    const claimed = await runAsksWait(
      { id: ask.id, callerActorId: OWNER, waiterId: RECEIPT, claim: true },
      { interface: "mcp" } as CommandExecutionContext,
      { repo: ask.repo, now: () => time, sleep: async () => {} }
    );
    expect(claimed).toMatchObject({ id: ask.id, status: "answered", approved: true });
    expectSentence((claimed as { mayAct?: string }).mayAct, "may act on it once");
  });
});
