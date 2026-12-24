/**
 * mt#6189: `asks.get` says whether this chat may act on an answer it shows.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { blockingWaitDigest } from "@minsky/domain/ask/blocking-wait";
import { repairAskGraph } from "@minsky/domain/ask/repair";
import { FakeAskRepository } from "@minsky/domain/ask/repository";
import { sharedCommandRegistry } from "../command-registry";
import { registerAsksCommands } from "./asks";
import { RECEIPT_FIELDS } from "./asks-wait";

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

const NOT_CLAIMED =
  "Not claimed yet: do not act until claim: true returns the decision. A timeout is no yes.";
const NOT_THE_OPERATOR =
  "The operator did not answer: no yes from them, nothing to claim. Do not act until they confirm separately.";
const NO_ANSWER = "No answer to act on: do not act. A timeout is no yes.";

/** The registry is shared by every test file in the process, so leave no asks commands behind. */
function unregisterAsks() {
  for (const { id } of sharedCommandRegistry.getAllCommands()) {
    if (id.startsWith("asks.")) sharedCommandRegistry.unregisterCommand(id);
  }
}

async function fileAsk(input: { receipt: boolean; target?: string }) {
  const repo = new FakeAskRepository();
  const { id } = await repo.create({
    ...QUESTION,
    classifierVersion: "v1",
    requestor: OWNER,
    filedByAgentId: OWNER,
    routingTarget: input.target ?? "operator",
    ...(input.receipt ? { blockingWaitDigest: blockingWaitDigest(RECEIPT, QUESTION) } : {}),
  });
  for (const state of ["classified", "routed", "suspended"] as const) {
    await repo.transition(id, state);
  }
  const answer = async (responder: "operator" | "timeout" | typeof OWNER = "operator") => {
    const response = { response: { responder, payload: { chosen: "alert" } } };
    await repo.respondAndClose(id, response, response);
  };
  const get = async () => {
    unregisterAsks();
    registerAsksCommands(undefined, { repo });
    const command = sharedCommandRegistry.getCommand("asks.get");
    if (!command) throw new Error("asks.get is not registered");
    const result = await command.execute({ id }, { interface: "mcp" });
    return result as { id: string; mayAct?: string };
  };
  return { repo, id, answer, get };
}

describe("asks.get: may this chat act on the answer it shows", () => {
  afterAll(unregisterAsks);

  test("an unclaimed operator answer", async () => {
    const ask = await fileAsk({ receipt: true });
    await ask.answer();
    expect((await ask.get()).mayAct).toBe(NOT_CLAIMED);
  });

  test("an operator answer on an ask filed without a receipt says nothing", async () => {
    const ask = await fileAsk({ receipt: false });
    await ask.answer();
    const got = await ask.get();
    expect(got.id).toBe(ask.id);
    expect("mayAct" in got).toBe(false);
  });

  test("an ask edited after filing can no longer be claimed, and says so", async () => {
    const ask = await fileAsk({ receipt: true });
    const current = await ask.repo.getById(ask.id);
    await ask.repo.updateContent(ask.id, {
      metadata: { ...current?.metadata, editHistory: [{ fields: ["question"] }] },
    });
    await ask.answer();
    expect((await ask.get()).mayAct).toBe(
      "The Ask was edited: do not act or refile. Read it by id only to report; go on only if the operator confirms separately."
    );
  });

  test("an ask moved to another task with asks.repair can no longer be claimed either", async () => {
    const ask = await fileAsk({ receipt: true });
    await repairAskGraph(
      ask.repo,
      { id: ask.id, parentTaskId: "mt#9999" },
      { taskExists: async () => true, resolveRoutingTarget: async () => "operator" }
    );
    await ask.answer();
    expect((await ask.get()).mayAct).toStartWith("The Ask was edited:");
  });

  test("the fields an edit is looked up by are the ones the receipt is made over", () => {
    const read = new Set<string>();
    const scope = new Proxy<Parameters<typeof blockingWaitDigest>[1]>(QUESTION, {
      get(target, field, receiver) {
        read.add(String(field));
        return Reflect.get(target, field, receiver);
      },
    });
    blockingWaitDigest(RECEIPT, scope);
    // Neither `asks.edit` nor `asks.repair` can change these two.
    const neverChanged = ["kind", "parentSessionId"];
    expect([...read].sort()).toEqual([...RECEIPT_FIELDS, ...neverChanged].sort());
  });

  test("an answer that is not the operator's", async () => {
    const ask = await fileAsk({ receipt: true });
    await ask.answer("timeout");
    expect((await ask.get()).mayAct).toBe(NOT_THE_OPERATOR);
  });

  test("an ask that expired without an answer", async () => {
    const ask = await fileAsk({ receipt: true });
    await ask.repo.transition(ask.id, "expired");
    expect((await ask.get()).mayAct).toBe(NO_ANSWER);
  });

  test("an open ask shows no answer, so nothing is said", async () => {
    const ask = await fileAsk({ receipt: true });
    expect("mayAct" in (await ask.get())).toBe(false);
  });

  test("an ask for another agent is not the operator's to answer", async () => {
    const ask = await fileAsk({ receipt: false, target: "reviewer-agent" });
    await ask.answer(OWNER);
    expect("mayAct" in (await ask.get())).toBe(false);
  });
});
