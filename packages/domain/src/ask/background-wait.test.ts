/**
 * The wait a chat starts as a background command before it ends its turn (mt#5980).
 *
 * Its process ending is what wakes the chat, so these tests are about when the wait
 * ends and what it says. Nothing here waits for real: `naps` replaces the sleep.
 */
import { describe, expect, test } from "bun:test";
import { blockingWaitDigest, waitForBlockingAsk, waitUntilAnswered } from "./blocking-wait";
import { FakeAskRepository } from "./repository";
import { TERMINAL_ASK_STATES } from "./state-machine";

const OWNER = "com.anthropic.claude-code:conv:0b6f6c55-4d59-4a0e-9a53-5e1f7ad0c001";
const OTHER_CHAT = "com.anthropic.claude-code:conv:0b6f6c55-4d59-4a0e-9a53-5e1f7ad0c002";
const RECEIPT = "8563653b-eaf7-4355-9df9-7a30d8001c22";
const OTHER_RECEIPT = "1d0e3a52-6c1f-4f57-8a55-2f0a4c9d7e11";
const HOUR_MS = 3_600_000;
const QUESTION = {
  kind: "direction.decide" as const,
  title: "Which fix first?",
  question: "Choose the fix to build first.",
  options: [
    { label: "Stop check", value: "stop-check" },
    { label: "Alert", value: "alert" },
  ],
};

async function fileAsk(repo: FakeAskRepository) {
  const ask = await repo.create({
    ...QUESTION,
    classifierVersion: "v1",
    requestor: OWNER,
    filedByAgentId: OWNER,
    routingTarget: "operator",
    blockingWaitDigest: blockingWaitDigest(RECEIPT, QUESTION),
  });
  for (const state of ["classified", "routed", "suspended"] as const) {
    await repo.transition(ask.id, state);
  }
  return ask;
}

async function answer(repo: FakeAskRepository, id: string, responder = "operator") {
  const input = { response: { responder, payload: { chosen: "alert" } } };
  await repo.respondAndClose(id, input, input);
}

/** A sleep that takes no time and lets something happen during the nth nap. */
function naps(during: Record<number, () => Promise<unknown>> = {}) {
  const slept: number[] = [];
  return {
    slept,
    sleep: async (ms: number) => {
      slept.push(ms);
      if (slept.length > 5000) throw new Error("The wait never ended");
      await during[slept.length]?.();
    },
  };
}

/** Fails the reads the test names, the way an unreachable database does. */
class UnreliableRepository extends FakeAskRepository {
  private reads = 0;
  constructor(private readonly fails: (read: number) => boolean) {
    super();
  }
  override async getById(id: string) {
    this.reads += 1;
    if (this.fails(this.reads)) {
      // The database layer puts the query in the message and the reason in the cause.
      throw new Error("Failed query: select ...", { cause: new Error("CONNECTION_CLOSED") });
    }
    return super.getById(id);
  }
}

describe("a wait without a time limit", () => {
  test("an answer that was already there is reported at once", async () => {
    const repo = new FakeAskRepository();
    const { id } = await fileAsk(repo);
    await answer(repo, id);
    const { slept, sleep } = naps();

    expect(await waitUntilAnswered(id, RECEIPT, { repo, sleep })).toMatchObject({
      id,
      status: "ready",
    });
    expect(slept).toHaveLength(0);
  });

  test("an answer ten hours later still ends the wait, and no nap is longer than 30 seconds", async () => {
    const repo = new FakeAskRepository();
    const { id } = await fileAsk(repo);
    const { slept, sleep } = naps({ 1200: () => answer(repo, id) });

    expect((await waitUntilAnswered(id, RECEIPT, { repo, sleep })).status).toBe("ready");
    expect(slept.reduce((sum, ms) => sum + ms, 0)).toBe(10 * HOUR_MS);
    expect(Math.max(...slept)).toBe(30_000);
  });

  test("it says which ask was answered and how to take the answer, never the answer", async () => {
    const repo = new FakeAskRepository();
    const { id, shortId } = await fileAsk(repo);
    await answer(repo, id);

    const ended = await waitUntilAnswered(id, RECEIPT, { repo, ...naps() });

    expect(ended).toMatchObject({
      ask: `${shortId}: ${QUESTION.title}`,
      approved: false,
      waiterId: RECEIPT,
      next: expect.stringContaining("claim:true"),
    });
    expect(JSON.stringify(ended)).not.toContain("chosen");
  });

  // Every way to end without an answer, so that one added later is covered too.
  test.each(TERMINAL_ASK_STATES.filter((state) => state !== "closed"))(
    "an ask that is %s ends it",
    async (state) => {
      const repo = new FakeAskRepository();
      const { id } = await fileAsk(repo);
      const { sleep } = naps({ 3: () => repo.transition(id, state) });

      expect(await waitUntilAnswered(id, RECEIPT, { repo, sleep })).toEqual(
        expect.objectContaining({ status: state, approved: false })
      );
    }
  );

  test("an edit ends it, even when an answer follows", async () => {
    const repo = new FakeAskRepository();
    const { id } = await fileAsk(repo);
    const { sleep } = naps({
      2: async () => {
        await repo.updateContent(id, { question: "Choose something else." });
        await answer(repo, id);
      },
    });

    expect(await waitUntilAnswered(id, RECEIPT, { repo, sleep })).toMatchObject({
      status: "edited",
      approved: false,
    });
  });

  test.each(["system:parent-task-terminal", OTHER_CHAT])(
    "an ask closed by %s was not answered by the operator",
    async (responder) => {
      const repo = new FakeAskRepository();
      const { id } = await fileAsk(repo);
      await answer(repo, id, responder);

      expect(await waitUntilAnswered(id, RECEIPT, { repo, ...naps() })).toMatchObject({
        status: "closed",
        approved: false,
        reason: expect.stringContaining(responder),
      });
    }
  );

  test("an answered ask without a receipt ends it, and it does not say why the receipt is gone", async () => {
    const repo = new FakeAskRepository();
    const { id } = await fileAsk(repo);
    const { sleep } = naps({
      1: async () => {
        await answer(repo, id);
        await waitForBlockingAsk(id, RECEIPT, { repo, callerActorId: OWNER, claim: true });
      },
    });
    const neverHadOne = await repo.create({
      ...QUESTION,
      classifierVersion: "v1",
      requestor: OWNER,
    });
    for (const state of ["classified", "routed", "suspended"] as const) {
      await repo.transition(neverHadOne.id, state);
    }
    await answer(repo, neverHadOne.id);
    const unarmed = {
      status: "unarmed",
      approved: false,
      reason: expect.stringMatching(/already taken, or .* without a receipt/),
    };

    expect(await waitUntilAnswered(id, RECEIPT, { repo, sleep })).toMatchObject(unarmed);
    expect(await waitUntilAnswered(neverHadOne.id, RECEIPT, { repo, sleep })).toMatchObject(
      unarmed
    );
  });

  test("two chats can wait on one ask, and only the one that asked takes the answer, once", async () => {
    const repo = new FakeAskRepository();
    const { id } = await fileAsk(repo);
    const first = naps({ 2: () => answer(repo, id) });
    const ended = await Promise.all([
      waitUntilAnswered(id, RECEIPT, { repo, ...first }),
      waitUntilAnswered(id, RECEIPT, { repo, ...naps() }),
    ]);
    expect(ended.map((wait) => wait.status)).toEqual(["ready", "ready"]);

    const claim = (callerActorId: string) =>
      waitForBlockingAsk(id, RECEIPT, { repo, callerActorId, claim: true });
    expect((await claim(OTHER_CHAT)).status).toBe("unarmed");
    expect(await claim(OWNER)).toMatchObject({
      status: "answered",
      response: { payload: { chosen: "alert" } },
    });
    expect((await claim(OWNER)).status).toBe("unarmed");
  });
});

describe("a wait that cannot go on", () => {
  test("119 failed reads in a row do not end it", async () => {
    const repo = new UnreliableRepository((read) => read > 1 && read <= 120);
    const { id } = await fileAsk(repo);
    const { slept, sleep } = naps({ 130: () => answer(repo, id) });

    expect((await waitUntilAnswered(id, RECEIPT, { repo, sleep })).status).toBe("ready");
    expect(slept).toHaveLength(130);
  });

  test("a good read starts the count again", async () => {
    const repo = new UnreliableRepository((read) => read % 100 !== 0);
    const { id } = await fileAsk(repo);
    const { sleep } = naps({ 1000: () => answer(repo, id) });

    expect((await waitUntilAnswered(id, RECEIPT, { repo, sleep })).status).toBe("ready");
  });

  test("each run of failed reads is reported once while the wait goes on", async () => {
    const repo = new UnreliableRepository((read) => (read >= 2 && read <= 5) || read === 8);
    const { id } = await fileAsk(repo);
    const { sleep } = naps({ 10: () => answer(repo, id) });
    const reported: string[] = [];

    await waitUntilAnswered(id, RECEIPT, {
      repo,
      sleep,
      onProgress: (line) => reported.push(line),
    });

    expect(reported).toEqual(
      Array(2).fill("Could not read the Ask, trying again. Error: CONNECTION_CLOSED")
    );
  });

  test("a read that never comes back counts as a failed read", async () => {
    class SilentRepository extends FakeAskRepository {
      override getById() {
        return new Promise<never>(() => {});
      }
    }
    const { slept, sleep } = naps();

    await expect(
      waitUntilAnswered("any-ask", RECEIPT, {
        repo: new SilentRepository(),
        sleep,
        readTimeoutMs: 1,
      })
    ).rejects.toThrow(/wait for any-ask is lost.*deadline/i);
    expect(slept).toHaveLength(119);
  });

  test("120 failed reads in a row end it with an error that says the wait is lost", async () => {
    const repo = new UnreliableRepository(() => true);
    const { id } = await fileAsk(repo);
    const { slept, sleep } = naps();

    await expect(waitUntilAnswered(id, RECEIPT, { repo, sleep })).rejects.toThrow(
      new RegExp(`wait for ${id} is lost.*CONNECTION_CLOSED`, "i")
    );
    expect(slept).toHaveLength(119);
  });

  test("an unknown ask, a receipt from another ask and an ask without a receipt fail at once", async () => {
    const repo = new FakeAskRepository();
    const { id } = await fileAsk(repo);
    const { slept, sleep } = naps();
    const unreceipted = await repo.create({
      ...QUESTION,
      classifierVersion: "v1",
      requestor: OWNER,
    });

    await expect(waitUntilAnswered("no-such-ask", RECEIPT, { repo, sleep })).rejects.toThrow(
      /not found/i
    );
    await expect(waitUntilAnswered(id, OTHER_RECEIPT, { repo, sleep })).rejects.toThrow(
      /not the receipt/i
    );
    await expect(waitUntilAnswered(unreceipted.id, RECEIPT, { repo, sleep })).rejects.toThrow(
      /has no receipt/i
    );
    expect(slept).toHaveLength(0);
  });
});
