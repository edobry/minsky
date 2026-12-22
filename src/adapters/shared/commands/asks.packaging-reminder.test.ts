/** Filing or editing an ask answers with the packaging reminder (mt#5923). */
import { afterAll, describe, expect, test } from "bun:test";
import { FakeAskRepository } from "@minsky/domain/ask/repository";
import { sharedCommandRegistry } from "../command-registry";
import { PACKAGING_REMINDER, registerAsksCommands } from "./asks";

const context = { interface: "mcp", workspacePath: "/__nonexistent_dir_for_reminder__" };

async function run(id: string, params: Record<string, unknown>) {
  const command = sharedCommandRegistry.getCommand(id);
  if (!command) throw new Error(`${id} is not registered`);
  return (await command.execute(params, context)) as { id?: string; packagingReminder?: string };
}

/** The registry is shared by every test file in the process, so leave no asks commands behind. */
function unregisterAsks() {
  for (const { id } of sharedCommandRegistry.getAllCommands()) {
    if (id.startsWith("asks.")) sharedCommandRegistry.unregisterCommand(id);
  }
}

describe("asks packaging reminder", () => {
  afterAll(unregisterAsks);

  test("is at most three lines and names the skill", () => {
    expect(PACKAGING_REMINDER.split("\n").length).toBeLessThanOrEqual(3);
    expect(PACKAGING_REMINDER).toContain("/escalation-packaging");
  });

  test("asks.create and asks.edit return it", async () => {
    const repo = new FakeAskRepository();
    unregisterAsks();
    registerAsksCommands(undefined, { repo });

    const created = await run("asks.create", {
      kind: "direction.decide",
      title: "Which name?",
      question: "Pick the name for the new page.",
    });
    expect(created.packagingReminder).toBe(PACKAGING_REMINDER);

    const edited = await run("asks.edit", { id: created.id, title: "Which page name?" });
    expect(edited.packagingReminder).toBe(PACKAGING_REMINDER);
  });
});
