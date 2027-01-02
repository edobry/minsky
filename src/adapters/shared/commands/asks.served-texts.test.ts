/**
 * mt#6254: sentences of the ask tools that carry an instruction of a rule, read as served.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { FakeAskRepository } from "@minsky/domain/ask/repository";
import { sharedCommandRegistry } from "../command-registry";
import { asksCreateParams, registerAsksCommands } from "./asks";
import { typedWordsParams } from "./asks-respond";

/** `communication-contract.mdc`, "Dedupe carve-out". */
const NOT_WHILE_ANSWERING =
  "Leave it out while they are actively responding in this chat; say plainly there that this is " +
  "an operator-only incident. Do not leave it out merely because they spoke recently: " +
  "39 minutes ago is the walked-away case.";

/** `work-completion.mdc`, "Blocking operator Asks": its two ways to wait. */
const WAIT_IN_CLAUDE =
  "A Claude chat that will act on the answer leaves blocking off and starts the returned " +
  "waitCommand once with Bash and run_in_background:true, whatever else it is doing, then goes " +
  "on with other work or ends its turn.";
const WAIT_ELSEWHERE =
  "When the answer gates all remaining work, or a Claude chat will act on it, Codex, or a chat " +
  "without a waitCommand, calls with blocking=true and renews pending waits without ending the " +
  "turn.";

/** `docs/asks-mutation-command-reference.md`, "whose answer is recorded". */
const REFUSAL_LIMIT =
  "This refusal works only when Minsky stored which chat filed the ask. An ask without that, as " +
  "one filed in a terminal, is not protected: a plain answer from the filing chat closes it " +
  "under the agent's id.";

function unregisterAsks() {
  for (const { id } of sharedCommandRegistry.getAllCommands()) {
    if (id.startsWith("asks.")) sharedCommandRegistry.unregisterCommand(id);
  }
}

describe("served texts of the ask tools", () => {
  afterAll(unregisterAsks);

  test("when to leave out the incident marker, on the schema and in the description", () => {
    expect(asksCreateParams.severity.schema.description).toContain(NOT_WHILE_ANSWERING);
    expect(asksCreateParams.severity.description).toContain(NOT_WHILE_ANSWERING);
  });

  test("asks.create says when a Claude chat and any other client wait", () => {
    unregisterAsks();
    registerAsksCommands(undefined, { repo: new FakeAskRepository() });
    const served = sharedCommandRegistry.getCommand("asks.create")?.description;
    expect(served).toContain(WAIT_IN_CLAUDE);
    expect(served).toContain(WAIT_ELSEWHERE);
  });

  test("wait, claim and get explain how to use a qualified answer", () => {
    unregisterAsks();
    registerAsksCommands(undefined, { repo: new FakeAskRepository() });
    const wait = sharedCommandRegistry.getCommand("asks.wait-for-response");
    const get = sharedCommandRegistry.getCommand("asks.get");
    for (const description of [
      wait?.description,
      wait?.parameters.claim?.description,
      get?.description,
    ]) {
      expect(description).toContain("response.payload");
      expect(description).toContain("response.note");
      expect(description).toContain("together");
    }
    expect(wait?.description).toContain("narrow or redirect");
    expect(wait?.description).toContain("never grants");
    expect(wait?.description).toContain("conflict");
    expect(wait?.description).toContain("inChat.part");
    expect(get?.description).toContain("does not claim");
  });

  test("get shows answer limits on an operator reply and never treats a read as a claim", async () => {
    const repo = new FakeAskRepository();
    unregisterAsks();
    registerAsksCommands(undefined, { repo });
    const command = sharedCommandRegistry.getCommand("asks.get");
    if (!command) throw new Error("Expected get registration");
    const { id } = await repo.create({
      kind: "direction.decide",
      title: "Choose a sample",
      question: "Which example?",
      requestor: "sample author",
      classifierVersion: "v1",
      routingTarget: "operator",
    });
    for (const state of ["classified", "routed", "suspended"] as const) {
      await repo.transition(id, state);
    }
    const read = () => command.execute({ id }, { interface: "mcp" });
    expect(await read()).not.toHaveProperty("answerGuidance");
    const response = { responder: "operator", payload: "Both.", note: "First example only." };
    await repo.respondAndClose(id, { response }, { response });
    const got = await read();
    expect(got).toHaveProperty("response", response);
    expect(got).not.toHaveProperty("mayAct");
    expect(got).toHaveProperty(
      "answerGuidance",
      expect.stringContaining("never grants extra authority")
    );
    expect(got).toHaveProperty(
      "answerGuidance",
      expect.stringContaining("stop the broader action")
    );
  });

  test("the parameters of a wait name both conditions for it", () => {
    expect(asksCreateParams.blocking.description).toContain(
      "gates all remaining work or a Claude chat will act on it"
    );
    expect(asksCreateParams.waiterId.description).toContain(
      "gates all remaining work, or a Claude chat will act on it"
    );
  });

  test("asks.respond explains how to handle an unverifiable Codex reply", () => {
    unregisterAsks();
    registerAsksCommands(undefined, { repo: new FakeAskRepository() });
    const served = sharedCommandRegistry.getCommand("asks.respond")?.description;
    expect(served).toContain("Codex");
    expect(served).toContain("Cockpit");
    expect(served).toContain("Do not retry without");
    expect(typedWordsParams.chat.description).toContain("Claude");
    expect(typedWordsParams.chat.description).toContain("Codex");
    expect(served).toContain("composer");
    expect(served).toContain("stored");
    expect(served).toContain("current capture");
    expect(typedWordsParams.quote.description).toContain("whole Codex reply");
  });

  test("asks.respond says which ask its refusal does not protect", () => {
    unregisterAsks();
    registerAsksCommands(undefined, { repo: new FakeAskRepository() });
    expect(sharedCommandRegistry.getCommand("asks.respond")?.description).toContain(REFUSAL_LIMIT);
  });
});
