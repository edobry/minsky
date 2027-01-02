/**
 * What filing an ask tells the chat about waiting for the answer (mt#5980).
 *
 * A Claude chat gets a command to run in the background, because Claude Code starts a new
 * turn when that command ends. Every other caller keeps its turn open, as before.
 */
import { describe, expect, test } from "bun:test";
import { editAskContent } from "@minsky/domain/ask/edit";
import { FakeAskRepository } from "@minsky/domain/ask/repository";
import { waitForBlockingAsk, waitUntilAnswered } from "@minsky/domain/ask/blocking-wait";
import { askWaitForResponse } from "@minsky/domain/ask/wait-for-response";
import { createAskWithFormLint } from "./asks";

const CLAUDE_CHAT = "com.anthropic.claude-code:conv:0b6f6c55-4d59-4a0e-9a53-5e1f7ad0c001";
const CODEX_CHAT = "com.openai.codex:proc:fixture";
const RECEIPT = "8563653b-eaf7-4355-9df9-7a30d8001c22";
const KEEP_TURN = "Keep this turn active";
// `work-completion.mdc`, "Blocking operator Asks": what to do when the wait stops.
const WHEN_THE_WAIT_STOPS =
  "It wakes you when the wait is over: read its output. Stopped by a time limit: start it again. " +
  "Failed: start it once more. If it fails again or cannot run here, keep calling " +
  "asks_wait-for-response with this id and waiterId. Never recreate the Ask.";
// Updating test expectation (mt#6323): the hint began "If the answer gates all remaining work,
// start" and ended the turn. The rule now has a chat that will act on the answer start the
// wait whatever else it is doing, so the hint says that and names both ways to go on.
const WHEN_IT_WILL_ACT = "If you will act on the answer, start";
const THEN = "whatever else you are doing, then go on with other work or end your turn.";
const question = {
  title: "Which fix first?",
  kind: "direction.decide" as const,
  question: "Choose the fix to build first.",
  options: [
    { label: "Stop check", value: "stop-check" },
    { label: "Alert", value: "alert" },
  ],
};

async function file(
  params: Partial<Parameters<typeof createAskWithFormLint>[1]>,
  repo = new FakeAskRepository()
) {
  let time = 0;
  return createAskWithFormLint(
    repo,
    { ...question, ...params },
    { workspaceRoot: "/__nonexistent_test_dir_for_asks_create__" },
    {
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      },
    }
  );
}

describe("conversation waiting evidence", () => {
  test("only a foreground wait by the filing conversation adopts a later wait", async () => {
    const repo = new FakeAskRepository();
    const { ask } = await file(
      {
        callerActorId: CLAUDE_CHAT,
        waiterId: RECEIPT,
        metadata: { example: "kept" },
      },
      repo
    );
    let time = 0;
    const deps = {
      repo,
      callerActorId: CLAUDE_CHAT,
      now: () => time,
      sleep: async (ms: number) => {
        time += ms;
      },
    };
    const stored = async () => (await repo.getById(ask.id))?.metadata;
    expect((await stored())?.conversationWaitAdopted).toBeUndefined();

    await askWaitForResponse({ id: ask.id, intervalSeconds: 1, timeoutSeconds: 1 }, deps);
    await waitForBlockingAsk(ask.id, RECEIPT, { ...deps, claim: true });
    await waitForBlockingAsk(ask.id, RECEIPT, { ...deps, callerActorId: `${CLAUDE_CHAT}x` });
    await waitForBlockingAsk(ask.id, "other-receipt", deps);
    expect((await stored())?.conversationWaitAdopted).toBeUndefined();

    const wait = await waitForBlockingAsk(ask.id, RECEIPT, deps);
    expect(wait.status).toBe("pending");
    expect(await stored()).toMatchObject({
      conversationWaitAtCreate: false,
      conversationWaitAdopted: true,
      example: "kept",
      blockingWaitDigest: ask.metadata.blockingWaitDigest,
    });
    expect((await waitForBlockingAsk(ask.id, RECEIPT, deps)).status).toBe("pending");
    expect(await repo.mergeMetadataKey(ask.id, "conversationWaitAdopted", false)).toBe(false);
    expect((await stored())?.conversationWaitAdopted).toBe(true);
  });

  test("a background wait does not turn a filed Ask into a blocker", async () => {
    const repo = new FakeAskRepository();
    const { ask } = await file({ callerActorId: CLAUDE_CHAT, waiterId: RECEIPT }, repo);
    const result = await waitUntilAnswered(ask.id, RECEIPT, {
      repo,
      sleep: async () => {
        await repo.transition(ask.id, "cancelled");
      },
    });
    expect(result.status).toBe("cancelled");
    expect((await repo.getById(ask.id))?.metadata.conversationWaitAdopted).toBeUndefined();
  });

  test("stale, mismatched and ended receipts cannot attach wait evidence", async () => {
    const repo = new FakeAskRepository();
    const { ask } = await file({ callerActorId: CLAUDE_CHAT, waiterId: RECEIPT }, repo);
    const digest = String(ask.metadata.blockingWaitDigest);
    await repo.recordConversationWait(ask, "stale");
    await repo.recordConversationWait({ ...ask, filedByAgentId: "a different filer" }, digest);
    expect((await repo.getById(ask.id))?.metadata.conversationWaitAdopted).toBeUndefined();
    await repo.transition(ask.id, "cancelled");
    await repo.recordConversationWait(ask, digest);
    expect((await repo.getById(ask.id))?.metadata.conversationWaitAdopted).toBeUndefined();
  });

  test("a stale metadata edit keeps the verified wait and a replacement receipt ends it", async () => {
    const repo = new FakeAskRepository();
    const { ask } = await file({ callerActorId: CLAUDE_CHAT, waiterId: RECEIPT }, repo);
    const digest = String(ask.metadata.blockingWaitDigest);
    await repo.recordConversationWait(ask, digest);
    await repo.updateContent(ask.id, { metadata: { example: "kept" } });
    const changed = await repo.getById(ask.id);
    expect(changed?.metadata.conversationWaitAdopted).toBe(true);
    const replacement = await repo.updateContentAndReceipt(
      ask.id,
      {
        title: "A different question",
        metadata: {
          conversationWaitAdopted: true,
          conversationWaitAtCreate: true,
          example: "kept",
        },
      },
      { expected: digest, next: "replacement", scope: ask }
    );
    expect(replacement?.metadata.conversationWaitAdopted).toBeUndefined();
    // A new receipt describes a different question. The original choice cannot speak for it.
    expect(replacement?.metadata.conversationWaitAtCreate).toBeUndefined();
    expect(replacement?.metadata.example).toBe("kept");
    await repo.recordConversationWait(ask, digest);
    expect((await repo.getById(ask.id))?.metadata.conversationWaitAdopted).toBeUndefined();
  });

  test.each(["edit", "parent", "routing", "receipt"])(
    "a blocking create cannot survive a changed %s",
    async (change) => {
      const repo = new FakeAskRepository();
      const { ask } = await file(
        { blocking: true, callerActorId: CLAUDE_CHAT, waiterId: RECEIPT },
        repo
      );
      const digest = String(ask.metadata.blockingWaitDigest);
      const same = await repo.updateContent(ask.id, { question: ask.question });
      expect(same.metadata.conversationWaitAtCreate).toBe(true);
      if (change === "edit") await repo.updateContent(ask.id, { title: "Different decision" });
      if (change === "parent") await repo.repairGraphFields(ask.id, { parentTaskId: "mt#427" });
      if (change === "routing") await repo.repairGraphFields(ask.id, { routingTarget: "reviewer" });
      if (change === "receipt") {
        await repo.updateContentAndReceipt(
          ask.id,
          { question: "Choose again?" },
          { expected: digest, next: "next", scope: ask }
        );
      }
      const updated = await repo.getById(ask.id);
      expect(updated?.metadata.conversationWaitAtCreate).toBeUndefined();
      expect(updated?.metadata.conversationWaitAdopted).toBeUndefined();
      expect(updated?.metadata.blockingWaitDigest).toBe(change === "receipt" ? "next" : digest);
    }
  );

  test("an edit by another conversation invalidates a wait on the previous wording", async () => {
    const repo = new FakeAskRepository();
    const { ask } = await file({ callerActorId: CLAUDE_CHAT, waiterId: RECEIPT }, repo);
    const digest = String(ask.metadata.blockingWaitDigest);
    await repo.recordConversationWait(ask, digest);
    const edited = await editAskContent(repo, {
      id: ask.id,
      callerActorId: "other",
      question: "A replacement question?",
    });
    expect(edited.receipt?.renewed).toBe(false);
    expect(edited.ask.metadata.conversationWaitAdopted).toBeUndefined();
    await repo.recordConversationWait(ask, digest);
    expect((await repo.getById(ask.id))?.metadata.conversationWaitAdopted).toBeUndefined();
  });

  test("a wait still runs when recording the link fails", async () => {
    class OfflineEvidence extends FakeAskRepository {
      override async recordConversationWait(): Promise<void> {
        throw new Error("fixture write failure");
      }
    }
    const repo = new OfflineEvidence();
    const { ask } = await file({ callerActorId: CLAUDE_CHAT, waiterId: RECEIPT }, repo);
    let time = 0;
    const result = await waitForBlockingAsk(ask.id, RECEIPT, {
      repo,
      callerActorId: CLAUDE_CHAT,
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      },
    });
    expect(result.status).toBe("pending");
    expect((await repo.getById(ask.id))?.metadata.blockingWaitDigest).toBe(
      ask.metadata.blockingWaitDigest
    );
  });

  test("metadata cannot assert a later verified wait", async () => {
    const repo = new FakeAskRepository();
    const { ask } = await file(
      { callerActorId: CLAUDE_CHAT, metadata: { conversationWaitAdopted: true } },
      repo
    );
    expect(ask.metadata.conversationWaitAdopted).toBeUndefined();
    expect(await repo.mergeMetadataKey(ask.id, "conversationWaitAdopted", true)).toBe(false);
  });

  test("a blocking create overrides conflicting metadata", async () => {
    const { ask } = await file({
      blocking: true,
      callerActorId: CLAUDE_CHAT,
      waiterId: RECEIPT,
      metadata: { conversationWaitAtCreate: false, example: "kept" },
    });
    expect(ask.metadata.conversationWaitAtCreate).toBe(true);
    expect(ask.metadata.example).toBe("kept");
    expect(ask.filedByAgentId).toBe(CLAUDE_CHAT);
  });

  test("a receipt without a blocking create is not evidence of waiting", async () => {
    const { ask, waiterId } = await file({
      callerActorId: CLAUDE_CHAT,
      metadata: { conversationWaitAtCreate: true },
    });
    expect(waiterId).toBeDefined();
    expect(ask.metadata.conversationWaitAtCreate).toBe(false);
  });

  test("an ordinary metadata write cannot add a wait or replace the initial decision", async () => {
    const repo = new FakeAskRepository();
    const ask = await repo.create({
      ...question,
      classifierVersion: "v1",
      requestor: CLAUDE_CHAT,
      metadata: { conversationWaitAtCreate: true },
    });
    expect(ask.metadata.conversationWaitAtCreate).toBeUndefined();
    expect(await repo.mergeMetadataKey(ask.id, "conversationWaitAtCreate", true)).toBe(false);
    expect((await repo.getById(ask.id))?.metadata.conversationWaitAtCreate).toBeUndefined();
  });
});

describe("filing an ask without waiting", () => {
  test.each([
    ["a Claude chat", CLAUDE_CHAT],
    ["a worker of a Claude chat", `${CLAUDE_CHAT}/task:a6e9538851a0d8d7f`],
  ])("%s gets the finished command for its background wait", async (_, callerActorId) => {
    const { ask, waiterId, waitCommand, waitNext } = await file({ callerActorId });

    expect(waiterId).toBeDefined();
    expect(waitCommand).toBe(
      `minsky tools asks wait-for-response ${ask.id} --waiter-id ${waiterId} --until-answered`
    );
    expect(waitNext).toBe(
      `${WHEN_IT_WILL_ACT} \`${waitCommand}\` once with Bash and run_in_background:true, ${THEN} ${WHEN_THE_WAIT_STOPS}`
    );
  });

  test.each([
    ["Codex", CODEX_CHAT],
    ["a client Minsky does not know", "unknown:hash:0123456789abcdef"],
    ["a caller without an identity", undefined],
  ])("%s gets the receipt and no command", async (_, callerActorId) => {
    const filed = await file({ callerActorId });

    expect(filed.waiterId).toBeDefined();
    expect(filed).not.toHaveProperty("waitCommand");
    expect(filed).not.toHaveProperty("waitNext");
  });

  test("an ask beside other work is told to start the wait and not to end the turn", async () => {
    const { waitNext } = await file({ callerActorId: CLAUDE_CHAT });

    // Starting the wait does not depend on whether the answer gates the remaining work, and
    // ending the turn is one of two ways to go on, never an order.
    expect(waitNext).toStartWith(WHEN_IT_WILL_ACT);
    expect(waitNext).not.toContain("gates all remaining work");
    expect(waitNext?.match(/end your turn/g)).toHaveLength(1);
    expect(waitNext).toContain("go on with other work or end your turn");
  });

  test("a notification has nothing to wait for", async () => {
    const filed = await file({ callerActorId: CLAUDE_CHAT, kind: "coordination.notify" });

    expect(filed).not.toHaveProperty("waitCommand");
  });
});

describe("a pending wait that held the turn", () => {
  test("sends a Claude chat to the background command", async () => {
    const { ask, wait } = await file({
      callerActorId: CLAUDE_CHAT,
      blocking: true,
      waiterId: RECEIPT,
    });

    expect(wait).toMatchObject({
      status: "pending",
      next: expect.stringContaining(
        `minsky tools asks wait-for-response ${ask.id} --waiter-id ${RECEIPT} --until-answered`
      ),
    });
    expect(JSON.stringify(wait)).not.toContain(KEEP_TURN);
  });

  test("tells a Claude chat what to do where the command does not run", async () => {
    const { wait } = await file({
      callerActorId: CLAUDE_CHAT,
      blocking: true,
      waiterId: RECEIPT,
    });

    expect(wait).toMatchObject({
      next: expect.stringContaining(WHEN_THE_WAIT_STOPS),
    });
  });

  test("tells Codex to keep its turn, as before", async () => {
    const { wait } = await file({
      callerActorId: CODEX_CHAT,
      blocking: true,
      waiterId: RECEIPT,
    });

    expect(wait).toMatchObject({ status: "pending", next: expect.stringContaining(KEEP_TURN) });
    expect(JSON.stringify(wait)).not.toContain("until-answered");
  });
});
