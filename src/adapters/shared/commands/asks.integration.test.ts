import { describe, expect, test } from "bun:test";
import { recoverBlockingAsk, waitForBlockingAsk } from "@minsky/domain/ask/blocking-wait";
import { FakeAskRepository } from "@minsky/domain/ask/repository";
import { createAskWithFormLint } from "./asks";

function onlyAsk(repo: FakeAskRepository) {
  const [ask] = repo.all;
  if (!ask || repo.all.length !== 1) throw new Error("Expected one Ask");
  return ask;
}

async function createAndClaim(...args: Parameters<typeof createAskWithFormLint>) {
  const result = await createAskWithFormLint(...args);
  if (result.wait?.status !== "ready") return result;
  const [repo, params, , clock] = args;
  const wait = await waitForBlockingAsk(result.wait.id, result.wait.waiterId, {
    ...clock,
    repo,
    callerActorId: params.callerActorId,
    claim: true,
  });
  return { ...result, wait };
}

describe("blocking operator workflow", () => {
  const options = [
    { label: "Proceed", value: "approve" },
    { label: "Stop", value: "decline" },
  ];
  const request = {
    title: "Isolated choice",
    kind: "authorization.approve" as const,
    question: "Approve this fixture?",
    options,
    blocking: true,
    waiterId: "8563653b-eaf7-4355-9df9-7a30d8001c22",
    callerActorId: "com.openai.codex:proc:fixture",
  };
  const routing = { workspaceRoot: "/__nonexistent_test_dir_for_asks_create__" };
  const approval = { chosen: "approve", option: "approve" };
  async function answer(
    repo: FakeAskRepository,
    payload: unknown = approval,
    responder = "operator"
  ) {
    const input = { response: { responder, payload } };
    await repo.respondAndClose(onlyAsk(repo).id, input, input);
  }
  function fixture() {
    const repo = new FakeAskRepository();
    let time = 0;
    const sleeps: number[] = [];
    const clock = {
      now: () => time,
      sleep: async (ms: number) => {
        time += ms;
        sleeps.push(ms);
      },
    };
    return { repo, clock, sleeps };
  }

  test("creation waits through a poll window and delivers the other client's decision once", async () => {
    const { repo, clock, sleeps } = fixture();
    const result = await createAndClaim(repo, request, routing, {
      ...clock,
      sleep: async (ms) => {
        await clock.sleep(ms);
        if (sleeps.length === 2) await answer(repo);
      },
    });
    expect(result.wait).toMatchObject({
      status: "answered",
      id: result.ask.id,
      response: { payload: approval },
      approved: true,
    });
    expect(repo.all).toHaveLength(1);
    expect(sleeps).toHaveLength(2);
  });

  test("an answer before the first poll needs no sleep", async () => {
    const { repo, clock, sleeps } = fixture();
    const result = await createAndClaim(repo, request, routing, {
      ...clock,
      onCreated: async () => answer(repo),
    });
    expect(result.wait?.status).toBe("answered");
    expect(sleeps).toHaveLength(0);
  });

  test("nonblocking requests return immediately", async () => {
    const { repo, clock, sleeps } = fixture();
    const result = await createAndClaim(repo, { ...request, blocking: false }, routing, clock);
    expect(result.ask.state).toBe("suspended");
    expect(result.wait).toBeUndefined();
    expect(sleeps).toHaveLength(0);
  });

  test("a bounded pending result renews on the original id and only its owner consumes once", async () => {
    const { repo, clock } = fixture();
    const { wait } = await createAndClaim(repo, request, routing, clock);
    if (wait?.status !== "pending") throw new Error("missing waiter");
    await answer(repo);
    const deps = { repo, ...clock, callerActorId: request.callerActorId, claim: true };
    const renew = () => waitForBlockingAsk(wait.id, wait.waiterId, deps);
    expect(
      (await waitForBlockingAsk(wait.id, wait.waiterId, { ...deps, callerActorId: "other" })).status
    ).toBe("unarmed");
    expect((await waitForBlockingAsk(wait.id, "wrong", deps)).status).toBe("unarmed");
    const results = await Promise.all([renew(), renew()]);
    expect(results.filter((r) => r.status === "answered")).toHaveLength(1);
    expect(results.filter((r) => r.approved)).toHaveLength(1);
    expect((await renew()).approved).toBe(false);
    expect(repo.all).toHaveLength(1);
  });

  test.each([
    ["conflicting explanation", { chosen: "approve", message: "decline" }, "operator"],
    ["unoffered token", "yes", "operator"],
    ["explicit false", { approved: false, chosen: "approve" }, "operator"],
    ["empty response", null, "operator"],
    ["decline", { chosen: "decline" }, "operator"],
    ["conflict", { chosen: "decline", option: "approve" }, "operator"],
    ["free text", { message: "approve" }, "operator"],
    ["wrong responder", approval, "system:withdrawn"],
  ] as const)("never treats %s as approval", async (_, payload, responder) => {
    const { repo, clock } = fixture();
    const { wait } = await createAndClaim(repo, request, routing, {
      ...clock,
      onCreated: async () => answer(repo, payload, responder),
    });
    expect(wait?.approved).toBe(false);
  });

  test.each(["cancelled", "expired"] as const)("stops on %s", async (state) => {
    const { repo, clock } = fixture();
    const { wait } = await createAndClaim(repo, request, routing, {
      ...clock,
      onCreated: async () => {
        await repo.transition(onlyAsk(repo).id, state);
      },
    });
    expect(wait).toMatchObject({ status: state, approved: false });
  });

  test("changed scope cannot consume the original decision", async () => {
    const { repo, clock } = fixture();
    const { wait } = await createAndClaim(repo, request, routing, {
      ...clock,
      onCreated: async () => {
        await repo.updateContent(onlyAsk(repo).id, { question: "A different action?" });
        await answer(repo);
      },
    });
    expect(wait).toMatchObject({ status: "unarmed", approved: false });
  });

  test("a coordination notification cannot arm a wait", async () => {
    const { repo, clock, sleeps } = fixture();
    const result = await createAndClaim(
      repo,
      { ...request, kind: "coordination.notify" },
      routing,
      clock
    );
    expect(result.wait).toBeUndefined();
    expect(sleeps).toHaveLength(0);
  });

  test("a direction decision carries its choice without granting authorization", async () => {
    const { repo, clock } = fixture();
    const { wait } = await createAndClaim(repo, { ...request, kind: "direction.decide" }, routing, {
      ...clock,
      onCreated: async () => answer(repo),
    });
    expect(wait).toMatchObject({
      status: "answered",
      response: { payload: approval },
      approved: false,
    });
  });

  test("a failed poll explicitly stops the waiter", async () => {
    const { repo, clock } = fixture();
    const { wait } = await createAndClaim(repo, request, routing, {
      ...clock,
      sleep: async () => {
        throw new Error("interrupted");
      },
    });
    expect(wait).toMatchObject({ status: "unarmed", approved: false });
  });

  test("context-only edits invalidate the wait", async () => {
    const { repo, clock } = fixture();
    const { wait } = await createAndClaim(
      repo,
      { ...request, contextRefs: [{ kind: "revision", ref: "original" }] },
      routing,
      {
        ...clock,
        onCreated: async () => {
          await repo.updateContent(onlyAsk(repo).id, {
            contextRefs: [{ kind: "revision", ref: "other" }],
          });
          await answer(repo);
        },
      }
    );
    expect(wait).toMatchObject({ status: "unarmed", approved: false });
  });

  test("adoption uses the receipt issued to the async owner and cannot redeliver", async () => {
    const { repo, clock } = fixture();
    const filed = await createAskWithFormLint(
      repo,
      { ...request, blocking: false, waiterId: undefined },
      routing,
      clock
    );
    if (!filed.waiterId) throw new Error("Missing adoption receipt");
    await answer(repo);
    const deps = { repo, ...clock, callerActorId: request.callerActorId };
    const observe = () => waitForBlockingAsk(filed.ask.id, filed.waiterId ?? "", deps);
    expect((await observe()).status).toBe("ready");
    expect((await observe()).status).toBe("ready");
    const claim = () =>
      waitForBlockingAsk(filed.ask.id, filed.waiterId ?? "", { ...deps, claim: true });
    expect(
      (
        await waitForBlockingAsk(filed.ask.id, filed.waiterId, {
          ...deps,
          callerActorId: "other",
          claim: true,
        })
      ).approved
    ).toBe(false);
    expect((await claim()).approved).toBe(true);
    expect((await claim()).status).toBe("unarmed");
  });

  test.each(["updateContent", "repairGraphFields"] as const)(
    "a stale %s cannot resurrect a consumed receipt",
    async (method) => {
      const { repo, clock } = fixture();
      const { ask } = await createAskWithFormLint(repo, request, routing, clock);
      const stale = { ...onlyAsk(repo).metadata, note: "stale edit" };
      await repo.respond(ask.id, { response: { responder: "operator", payload: approval } });
      const claim = () =>
        waitForBlockingAsk(ask.id, request.waiterId, {
          repo,
          ...clock,
          callerActorId: request.callerActorId,
          claim: true,
        });
      expect((await claim()).approved).toBe(true);
      await repo[method](ask.id, { metadata: stale });
      expect(onlyAsk(repo).metadata.note).toBe("stale edit");
      expect((await claim()).status).toBe("unarmed");
    }
  );

  test("recovery distinguishes a not-yet-visible insert, a matching owner and receipt reuse", async () => {
    const { repo, clock } = fixture();
    const lookup = () =>
      recoverBlockingAsk(repo, request.waiterId, request.callerActorId, clock.sleep);
    expect((await lookup()).recovery).toBe("not-visible");
    const { ask } = await createAskWithFormLint(repo, request, routing, clock);
    expect((await lookup()).asks.map((row) => row.id)).toEqual([ask.id]);
    expect(
      (await recoverBlockingAsk(repo, request.waiterId, "other", clock.sleep)).asks
    ).toHaveLength(0);
    await createAskWithFormLint(repo, request, routing, clock);
    expect(await lookup()).toMatchObject({ recovery: "ambiguous", asks: [] });
  });

  test("an answer before recovery stays private until the owner claims it", async () => {
    const { repo, clock } = fixture();
    const { ask } = await createAskWithFormLint(repo, request, routing, clock);
    await answer(repo);
    const lookup = () =>
      recoverBlockingAsk(repo, request.waiterId, request.callerActorId, clock.sleep);
    expect(await lookup()).toEqual({ recovery: "matched", asks: [{ id: ask.id }] });
    const claim = await waitForBlockingAsk(ask.id, request.waiterId, {
      repo,
      ...clock,
      callerActorId: request.callerActorId,
      claim: true,
    });
    expect(claim).toMatchObject({
      status: "answered",
      approved: true,
      response: { payload: approval },
    });
    expect((await lookup()).asks).toHaveLength(0);
  });

  test.each(["not-visible", "routing"] as const)(
    "reports an unarmed wait after bounded %s recovery",
    async (recovery) => {
      const { repo, clock, sleeps } = fixture();
      if (recovery === "routing") {
        const { ask } = await createAskWithFormLint(
          repo,
          { ...request, blocking: false },
          routing,
          clock
        );
        repo.seed({ ...ask, state: "detected" });
      }
      const result = await recoverBlockingAsk(
        repo,
        request.waiterId,
        request.callerActorId,
        clock.sleep
      );
      expect(result).toMatchObject({ recovery, status: "unarmed" });
      expect(sleeps).toEqual([5000, 10000]);
      expect(repo.all).toHaveLength(recovery === "routing" ? 1 : 0);
    }
  );

  test("lookup loss explicitly disarms the wait without retrying create", async () => {
    const { repo, clock } = fixture();
    const { wait, ask } = await createAndClaim(repo, request, routing, {
      ...clock,
      onCreated: async () => repo.clear(),
    });
    expect(wait).toMatchObject({ id: ask.id, status: "unarmed", approved: false });
    expect(repo.all).toHaveLength(0);
  });
});
