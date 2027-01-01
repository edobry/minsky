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

  test("stays short and names the skill", () => {
    expect(PACKAGING_REMINDER.length).toBeLessThanOrEqual(1100);
    expect(PACKAGING_REMINDER).toContain("/escalation-packaging");
  });

  test("says when a question is written out in the chat, and when it is repeated", () => {
    expect(PACKAGING_REMINDER).toContain(
      "While the principal is replying, also write the whole question in the chat: what is " +
        "wanted, why now, options with a recommendation, what waits on it. A name or link is " +
        "not enough. Once written out there, it counts as asked: repeat it only when they ask, " +
        "its facts change, or they return after three or more reports, once each time. After " +
        "a partial answer, name the rest in one line. Four lines each, outside the report " +
        "budget. Several questions in one message go into ONE numbered list: each number is " +
        "one question with its own ask, named by its link. No second numbered list (options, " +
        "steps) in that message; options are lettered or plain lines under their question."
    );
  });

  test("an ask with no question for the chat gets only the two lines on its form", async () => {
    const repo = new FakeAskRepository();
    unregisterAsks();
    registerAsksCommands(undefined, { repo });
    const notice = await run("asks.create", {
      kind: "coordination.notify",
      title: "Build finished",
      question: "The build finished.",
    });
    expect(notice.packagingReminder).toContain("/escalation-packaging");
    expect(notice.packagingReminder).not.toContain("While the principal is replying");
  });

  test("asks.create and asks.edit return it", async () => {
    const repo = new FakeAskRepository();
    unregisterAsks();
    registerAsksCommands(undefined, { repo });

    const created = await run("asks.create", {
      kind: "direction.decide",
      title: "Which name?",
      question: "Pick the name for the new page.",
      whyOperator: "The product owner chooses the customer-facing name.",
      whyNow: "The navigation label is the last detail needed for release.",
      whyNotCovered: 'The request was "add a page for saved reports" and gives no name.',
    });
    expect(created.packagingReminder).toBe(PACKAGING_REMINDER);

    const edited = await run("asks.edit", { id: created.id, title: "Which page name?" });
    expect(edited.packagingReminder).toBe(PACKAGING_REMINDER);
  });
});
