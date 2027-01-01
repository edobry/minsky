/**
 * Final-interval reconciliation and receipt-integrity tests for blocking waits (mt#6916).
 */
import { describe, expect, test } from "bun:test";
import { ServerRestart } from "../utils/server-restart";
import { BLOCKING_WAIT_KEY, editAskContent } from "./edit";
import { FakeAskRepository, respondAndCloseAsk } from "./repository";
import { blockingWaitDigest, waitForBlockingAsk } from "./blocking-wait";

const OWNER = "com.openai.codex:conv:11111111-2222-4333-8444-555555555501";
const OTHER_OWNER = "com.openai.codex:conv:11111111-2222-4333-8444-555555555502";
const RECEIPT_A = "aaaa1111-2222-4333-8444-555555555501";
const RECEIPT_B = "bbbb1111-2222-4333-8444-555555555502";
const REPLACEMENT_RECEIPT = "cccc1111-2222-4333-8444-555555555503";

const QUESTION_A = {
  kind: "authorization.approve" as const,
  title: "Rotate staging webhook secret?",
  question: "Approve rotating the synthetic staging webhook secret now.",
  options: [
    { label: "Approve", value: "approve" },
    { label: "Decline", value: "decline" },
  ],
};

const QUESTION_B = {
  kind: "direction.decide" as const,
  title: "Choose synthetic export format?",
  question: "Pick JSON or CSV for the synthetic export fixture.",
  options: [
    { label: "JSON", value: "json" },
    { label: "CSV", value: "csv" },
  ],
};

async function fileSuspendedAsk(
  repo: FakeAskRepository,
  spec: {
    question: typeof QUESTION_A | typeof QUESTION_B;
    receipt: string;
    owner?: string;
    routingTarget?: string;
  }
) {
  const owner = spec.owner ?? OWNER;
  const created = await repo.create({
    ...spec.question,
    classifierVersion: "v1",
    requestor: owner,
    filedByAgentId: owner,
    routingTarget: spec.routingTarget ?? "operator",
    blockingWaitDigest: blockingWaitDigest(spec.receipt, spec.question),
  });
  for (const state of ["classified", "routed", "suspended"] as const) {
    await repo.transition(created.id, state);
  }
  return created;
}

async function resolveAsOperator(
  repo: FakeAskRepository,
  id: string,
  payload: Record<string, unknown> = { chosen: "approve" },
  note?: string
) {
  return respondAndCloseAsk(repo, {
    id,
    responder: "operator",
    answeredVia: "cockpit-local",
    payload,
    ...(note ? { note } : {}),
    attentionCost: { transport: "inbox", resolvedIn: "inbox" },
  });
}

function fakeClock(onSleep?: (sleepCount: number, elapsedMs: number) => Promise<void> | void) {
  let time = 0;
  let sleeps = 0;
  return {
    now: () => time,
    sleep: async (ms: number) => {
      sleeps += 1;
      time += ms;
      await onSleep?.(sleeps, time);
    },
    get sleeps() {
      return sleeps;
    },
  };
}

describe("waitForBlockingAsk final-interval reconciliation (mt#6916)", () => {
  test("observes an operator answer arriving during the final sleep and allows exactly one claim", async () => {
    const repo = new FakeAskRepository();
    const ask = await fileSuspendedAsk(repo, { question: QUESTION_A, receipt: RECEIPT_A });
    const clock = fakeClock(async (sleepCount) => {
      if (sleepCount === 3) {
        await resolveAsOperator(repo, ask.id, { chosen: "approve" }, "Synthetic staging only.");
      }
    });

    const wait = await waitForBlockingAsk(ask.id, RECEIPT_A, {
      repo,
      callerActorId: OWNER,
      now: clock.now,
      sleep: clock.sleep,
    });

    expect(clock.sleeps).toBe(3);
    expect(wait).toMatchObject({
      id: ask.id,
      status: "ready",
      approved: false,
      waiterId: RECEIPT_A,
    });
    expect(wait).not.toHaveProperty("response");

    const [first, second] = await Promise.all([
      waitForBlockingAsk(ask.id, RECEIPT_A, {
        repo,
        callerActorId: OWNER,
        claim: true,
        now: clock.now,
        sleep: clock.sleep,
      }),
      waitForBlockingAsk(ask.id, RECEIPT_A, {
        repo,
        callerActorId: OWNER,
        claim: true,
        now: clock.now,
        sleep: clock.sleep,
      }),
    ]);

    const outcomes = [first, second];
    const answered = outcomes.find((entry) => entry.status === "answered");
    const rejected = outcomes.find((entry) => entry.status === "unarmed");
    expect(answered).toMatchObject({
      id: ask.id,
      status: "answered",
      approved: true,
      response: {
        responder: "operator",
        payload: { chosen: "approve" },
        note: "Synthetic staging only.",
      },
    });
    expect(rejected).toMatchObject({ id: ask.id, status: "unarmed", approved: false });

    const lateThird = await waitForBlockingAsk(ask.id, RECEIPT_A, {
      repo,
      callerActorId: OWNER,
      claim: true,
      now: clock.now,
      sleep: clock.sleep,
    });
    expect(lateThird).toMatchObject({ id: ask.id, status: "unarmed", approved: false });
  });

  test("returns unarmed when an answer arrives on an earlier poll but its receipt was already consumed elsewhere", async () => {
    const repo = new FakeAskRepository();
    const ask = await fileSuspendedAsk(repo, { question: QUESTION_A, receipt: RECEIPT_A });
    const digest = blockingWaitDigest(RECEIPT_A, QUESTION_A);
    const clock = fakeClock(async (sleepCount) => {
      if (sleepCount === 1) {
        await resolveAsOperator(repo, ask.id, { chosen: "approve" });
        await repo.consumeBlockingWait(ask.id, digest);
      }
    });

    const wait = await waitForBlockingAsk(ask.id, RECEIPT_A, {
      repo,
      callerActorId: OWNER,
      now: clock.now,
      sleep: clock.sleep,
    });

    expect(wait).toMatchObject({ id: ask.id, status: "unarmed", approved: false });
    expect(wait).not.toHaveProperty("response");
  });

  test("returns unarmed when an answer and receipt consumption both land during the final sleep", async () => {
    const repo = new FakeAskRepository();
    const ask = await fileSuspendedAsk(repo, { question: QUESTION_A, receipt: RECEIPT_A });
    const digest = blockingWaitDigest(RECEIPT_A, QUESTION_A);
    const clock = fakeClock(async (sleepCount) => {
      if (sleepCount === 3) {
        await resolveAsOperator(repo, ask.id, { chosen: "approve" });
        await repo.consumeBlockingWait(ask.id, digest);
      }
    });

    const wait = await waitForBlockingAsk(ask.id, RECEIPT_A, {
      repo,
      callerActorId: OWNER,
      now: clock.now,
      sleep: clock.sleep,
    });

    expect(wait).toMatchObject({ id: ask.id, status: "unarmed", approved: false });
    expect(wait).not.toHaveProperty("response");
  });

  test("returns cancelled, expired, or unarmed for non-operator ends during the final sleep", async () => {
    for (const target of ["cancelled", "expired"] as const) {
      const repo = new FakeAskRepository();
      const ask = await fileSuspendedAsk(repo, { question: QUESTION_A, receipt: RECEIPT_A });
      const clock = fakeClock(async (sleepCount) => {
        if (sleepCount === 3) await repo.transition(ask.id, target);
      });

      const wait = await waitForBlockingAsk(ask.id, RECEIPT_A, {
        repo,
        callerActorId: OWNER,
        now: clock.now,
        sleep: clock.sleep,
      });

      expect(wait).toMatchObject({ id: ask.id, status: target, approved: false });
    }

    // Agent withdrawal / non-operator response during the final sleep
    const repo = new FakeAskRepository();
    const ask = await fileSuspendedAsk(repo, { question: QUESTION_A, receipt: RECEIPT_A });
    const clock = fakeClock(async (sleepCount) => {
      if (sleepCount === 3) {
        await respondAndCloseAsk(repo, {
          id: ask.id,
          responder: OWNER,
          answeredVia: "mcp",
          payload: { message: "Withdrawn by agent" },
          attentionCost: { transport: "inbox", resolvedIn: "inbox" },
        });
      }
    });

    const wait = await waitForBlockingAsk(ask.id, RECEIPT_A, {
      repo,
      callerActorId: OWNER,
      now: clock.now,
      sleep: clock.sleep,
    });
    expect(wait).toMatchObject({ id: ask.id, status: "unarmed", approved: false });
  });

  test("returns unarmed when the question is edited, receipt replaced, owner/route changed, or final read fails", async () => {
    // Edited question with replaced receipt during final sleep
    const editRepo = new FakeAskRepository();
    const editedAsk = await fileSuspendedAsk(editRepo, {
      question: QUESTION_A,
      receipt: RECEIPT_A,
    });
    const editClock = fakeClock(async (sleepCount) => {
      if (sleepCount === 3) {
        await editAskContent(editRepo, {
          id: editedAsk.id,
          question: "Approve rotating the synthetic production secret instead?",
          callerActorId: OWNER,
          waiterId: REPLACEMENT_RECEIPT,
        });
      }
    });
    const editedWait = await waitForBlockingAsk(editedAsk.id, RECEIPT_A, {
      repo: editRepo,
      callerActorId: OWNER,
      now: editClock.now,
      sleep: editClock.sleep,
    });
    expect(editedWait).toMatchObject({ id: editedAsk.id, status: "unarmed", approved: false });

    // Owner or route changed before final check
    for (const mutate of [
      (record: Awaited<ReturnType<FakeAskRepository["getById"]>>) => {
        if (record) record.filedByAgentId = OTHER_OWNER;
      },
      (record: Awaited<ReturnType<FakeAskRepository["getById"]>>) => {
        if (record) record.routingTarget = "agent:other";
      },
    ]) {
      const repo = new FakeAskRepository();
      const ask = await fileSuspendedAsk(repo, { question: QUESTION_A, receipt: RECEIPT_A });
      let finalMutated = false;
      const baseGetById = repo.getById.bind(repo);
      repo.getById = async (id: string) => {
        const record = await baseGetById(id);
        if (finalMutated && record) {
          const copy = { ...record, metadata: { ...record.metadata } };
          mutate(copy);
          return copy;
        }
        return record;
      };
      const clock = fakeClock((sleepCount) => {
        if (sleepCount === 3) finalMutated = true;
      });
      const wait = await waitForBlockingAsk(ask.id, RECEIPT_A, {
        repo,
        callerActorId: OWNER,
        now: clock.now,
        sleep: clock.sleep,
      });
      expect(wait).toMatchObject({ id: ask.id, status: "unarmed", approved: false });
    }

    // Final read throws (unavailable)
    const failRepo = new FakeAskRepository();
    const failAsk = await fileSuspendedAsk(failRepo, { question: QUESTION_A, receipt: RECEIPT_A });
    let failOnNext = false;
    const origGetById = failRepo.getById.bind(failRepo);
    failRepo.getById = async (id: string) => {
      if (failOnNext) throw new Error("synthetic final read unavailable");
      return origGetById(id);
    };
    const failClock = fakeClock((sleepCount) => {
      if (sleepCount === 3) failOnNext = true;
    });
    const failedWait = await waitForBlockingAsk(failAsk.id, RECEIPT_A, {
      repo: failRepo,
      callerActorId: OWNER,
      now: failClock.now,
      sleep: failClock.sleep,
    });
    expect(failedWait).toMatchObject({ id: failAsk.id, status: "unarmed", approved: false });
    expect((failedWait as { reason?: string }).reason).toContain(
      "synthetic final read unavailable"
    );
  });

  test("preserves the server-restart shortcut without sleeping or running the final check", async () => {
    const repo = new FakeAskRepository();
    const ask = await fileSuspendedAsk(repo, { question: QUESTION_A, receipt: RECEIPT_A });
    const restart = new ServerRestart();
    restart.announce();
    const clock = fakeClock();

    const wait = await restart.run(() =>
      waitForBlockingAsk(ask.id, RECEIPT_A, {
        repo,
        callerActorId: OWNER,
        now: clock.now,
        sleep: clock.sleep,
      })
    );

    expect(clock.sleeps).toBe(0);
    expect(wait).toMatchObject({
      id: ask.id,
      status: "pending",
      approved: false,
      waiterId: RECEIPT_A,
    });
    expect((wait as { notFinished?: string }).notFinished).toContain("restarts");
  });

  test("two-Ask control: one closes on the final interval while the other stays pending on its own receipt", async () => {
    const repo = new FakeAskRepository();
    const askA = await fileSuspendedAsk(repo, { question: QUESTION_A, receipt: RECEIPT_A });
    const askB = await fileSuspendedAsk(repo, { question: QUESTION_B, receipt: RECEIPT_B });

    const clockA = fakeClock(async (sleepCount) => {
      if (sleepCount === 3) await resolveAsOperator(repo, askA.id, { chosen: "approve" });
    });
    const clockB = fakeClock();

    const waitA = await waitForBlockingAsk(askA.id, RECEIPT_A, {
      repo,
      callerActorId: OWNER,
      now: clockA.now,
      sleep: clockA.sleep,
    });
    const waitB = await waitForBlockingAsk(askB.id, RECEIPT_B, {
      repo,
      callerActorId: OWNER,
      now: clockB.now,
      sleep: clockB.sleep,
    });

    expect(waitA).toMatchObject({
      id: askA.id,
      status: "ready",
      approved: false,
      waiterId: RECEIPT_A,
    });
    expect(waitB).toMatchObject({
      id: askB.id,
      status: "pending",
      approved: false,
      waiterId: RECEIPT_B,
    });
    expect((waitB as { next: string }).next).toContain("asks_wait_for_response");
    expect((await repo.getById(askB.id))?.metadata[BLOCKING_WAIT_KEY]).toBe(
      blockingWaitDigest(RECEIPT_B, QUESTION_B)
    );
  });
});
