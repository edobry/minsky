/**
 * What filing an ask tells the chat about waiting for the answer (mt#5980).
 *
 * A Claude chat gets a command to run in the background, because Claude Code starts a new
 * turn when that command ends. Every other caller keeps its turn open, as before.
 */
import { describe, expect, test } from "bun:test";
import { FakeAskRepository } from "@minsky/domain/ask/repository";
import { createAskWithFormLint } from "./asks";

const CLAUDE_CHAT = "com.anthropic.claude-code:conv:0b6f6c55-4d59-4a0e-9a53-5e1f7ad0c001";
const CODEX_CHAT = "com.openai.codex:proc:fixture";
const RECEIPT = "8563653b-eaf7-4355-9df9-7a30d8001c22";
const KEEP_TURN = "Keep this turn active";
// `work-completion.mdc`, "Blocking operator Asks": what to do when the wait stops.
const WHEN_THE_WAIT_STOPS =
  "It wakes you when the wait is over: read its output. Stopped by a time limit: start it again. " +
  "Failed: start it once more. If it fails again or cannot run here, keep calling " +
  "asks_wait-for-response with this id and waiterId. Otherwise go on with the independent work, " +
  "and do the same if this Ask later blocks it. Never recreate the Ask.";
// The same rule: only an answer that gates all remaining work stops the chat, and one command.
const ONLY_WHEN_IT_GATES = "If the answer gates all remaining work, start";
const question = {
  title: "Which fix first?",
  kind: "direction.decide" as const,
  question: "Choose the fix to build first.",
  options: [
    { label: "Stop check", value: "stop-check" },
    { label: "Alert", value: "alert" },
  ],
};

async function file(params: Partial<Parameters<typeof createAskWithFormLint>[1]>) {
  let time = 0;
  return createAskWithFormLint(
    new FakeAskRepository(),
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
      `${ONLY_WHEN_IT_GATES} \`${waitCommand}\` once with Bash and run_in_background:true, then end your turn. ${WHEN_THE_WAIT_STOPS}`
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

  test("an ask beside independent work is not told to end the turn", async () => {
    const { waitNext } = await file({ callerActorId: CLAUDE_CHAT });

    // Every order to stop stands behind the condition, and the other case is named.
    expect(waitNext).toStartWith(ONLY_WHEN_IT_GATES);
    expect(waitNext?.match(/end your turn/g)).toHaveLength(1);
    expect(waitNext).toContain("Otherwise go on with the independent work");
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
