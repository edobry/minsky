/**
 * mt#6254: sentences of the ask tools that carry an instruction of a rule, read as served.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { FakeAskRepository } from "@minsky/domain/ask/repository";
import { sharedCommandRegistry } from "../command-registry";
import { asksCreateParams, registerAsksCommands } from "./asks";

/** `communication-contract.mdc`, "Dedupe carve-out". */
const NOT_WHILE_ANSWERING =
  "Leave it out while they are actively responding in this chat; say plainly there that this is " +
  "an operator-only incident. Do not leave it out merely because they spoke recently: " +
  "39 minutes ago is the walked-away case.";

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

  test("asks.respond says which ask its refusal does not protect", () => {
    unregisterAsks();
    registerAsksCommands(undefined, { repo: new FakeAskRepository() });
    expect(sharedCommandRegistry.getCommand("asks.respond")?.description).toContain(REFUSAL_LIMIT);
  });
});
