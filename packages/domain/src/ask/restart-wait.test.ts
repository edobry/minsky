/**
 * Waiting for an Ask while the server that runs the wait has to restart (mt#6021), for a chat that
 * holds its turn and for one that ended it and waits in the background (mt#5980).
 */
import { describe, expect, test } from "bun:test";
import { ServerRestart } from "../utils/server-restart";
import { blockingWaitDigest, waitForBlockingAsk, waitUntilAnswered } from "./blocking-wait";
import { FakeAskRepository } from "./repository";

const CLAUDE_CHAT = "com.anthropic.claude-code:conv:0b6f6c55-4d59-4a0e-9a53-5e1f7ad0c001";
const CODEX_CHAT = "com.openai.codex:proc:fixture";
const RECEIPT = "8563653b-eaf7-4355-9df9-7a30d8001c22";
const QUESTION = {
  kind: "direction.decide" as const,
  title: "Which fix first?",
  question: "Choose the fix to build first.",
};

async function fileAsk(owner: string) {
  const repo = new FakeAskRepository();
  const { id } = await repo.create({
    ...QUESTION,
    classifierVersion: "v1",
    requestor: owner,
    filedByAgentId: owner,
    routingTarget: "operator",
    blockingWaitDigest: blockingWaitDigest(RECEIPT, QUESTION),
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

describe("a server that has to restart", () => {
  test.each([
    ["a Claude chat is sent to the background", CLAUDE_CHAT, "run_in_background:true"],
    ["Codex keeps its turn", CODEX_CHAT, "Keep this turn active"],
  ])("%s, and the receipt still takes the answer", async (_, owner, instruction) => {
    const { repo, id, answer } = await fileAsk(owner);
    const restart = new ServerRestart();
    restart.announce();
    const slept: number[] = [];
    const deps = { repo, callerActorId: owner, sleep: async (ms: number) => void slept.push(ms) };

    const wait = await restart.run(() => waitForBlockingAsk(id, RECEIPT, deps));
    expect(wait).toMatchObject({ status: "pending", approved: false, waiterId: RECEIPT });
    expect(slept).toEqual([]);
    const { next, notFinished } = wait as Extract<typeof wait, { next: string }>;
    expect(next).toContain(instruction);
    expect(next).toContain("about a minute");
    // What to do stands in `next` alone, or the two could contradict each other.
    expect(notFinished).toContain("restarts");
    expect(notFinished).not.toMatch(/again|call/i);

    await answer();
    const claim = () => waitForBlockingAsk(id, RECEIPT, { ...deps, claim: true });
    const claimed = await restart.run(claim);
    expect(claimed).toMatchObject({
      status: "answered",
      response: { payload: { chosen: "alert" } },
    });
    expect(claimed).not.toHaveProperty("notFinished");
    expect(await restart.run(claim)).toMatchObject({ status: "unarmed" });
  });

  test("a wait in the background goes on until the answer, and says nothing of a restart", async () => {
    const { repo, id, answer } = await fileAsk(CLAUDE_CHAT);
    const restart = new ServerRestart();
    restart.announce();
    let naps = 0;
    const sleep = async () => {
      if (++naps === 3) await answer();
    };

    // It runs in a process of its own. Even inside such a server it must not end early.
    const ended = await restart.run(() => waitUntilAnswered(id, RECEIPT, { repo, sleep }));
    expect(ended).toMatchObject({ status: "ready", waiterId: RECEIPT });
    expect(ended).not.toHaveProperty("notFinished");
    expect(naps).toBe(3);
  });
});
