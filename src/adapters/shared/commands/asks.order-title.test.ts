/**
 * `asks_create` and `asks_edit` warn, and still accept, when a title for the
 * principal is an order (mt#6145).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { FakeAskRepository } from "@minsky/domain/ask/repository";
import { sharedCommandRegistry } from "../command-registry";
import { registerAsksCommands } from "./asks";

const context = { interface: "mcp", workspacePath: "/__nonexistent_dir_for_order_title__" };
const ORDER_WARNING = "the title is an order";

async function run(id: string, params: Record<string, unknown>) {
  const command = sharedCommandRegistry.getCommand(id);
  if (!command) throw new Error(`${id} is not registered`);
  return (await command.execute(params, context)) as { id?: string; formWarnings?: string[] };
}

function unregisterAsks() {
  for (const { id } of sharedCommandRegistry.getAllCommands()) {
    if (id.startsWith("asks.")) sharedCommandRegistry.unregisterCommand(id);
  }
}

function orderWarnings(result: { formWarnings?: string[] }): string[] {
  return (result.formWarnings ?? []).filter((w) => w.includes(ORDER_WARNING));
}

describe("asks order-title warning", () => {
  afterAll(unregisterAsks);

  test("asks.create accepts the ask and warns", async () => {
    unregisterAsks();
    registerAsksCommands(undefined, { repo: new FakeAskRepository() });

    const created = await run("asks.create", {
      kind: "direction.decide",
      title: "Pick the logo",
      question: "Which logo should the site use?",
      whyOperator: "The site logo is the owner's brand choice.",
      whyNow: "The site is ready to publish once the logo is chosen.",
      whyNotCovered: 'The request was "publish the new site" and says nothing about the logo.',
      options: [
        { label: "The first", value: "a" },
        { label: "The second", value: "b" },
      ],
    });
    expect(created.id).toBeTruthy();
    expect(orderWarnings(created)).toHaveLength(1);
  });

  test("asks.edit warns on the resulting title, and stops once it is reworded", async () => {
    unregisterAsks();
    registerAsksCommands(undefined, { repo: new FakeAskRepository() });

    const created = await run("asks.create", {
      kind: "coordination.notify",
      title: "A note about the logo",
      question: "The logo file is ready.",
    });
    expect(orderWarnings(created)).toHaveLength(0);

    const ordered = await run("asks.edit", { id: created.id, title: "Approve the logo" });
    expect(orderWarnings(ordered)).toHaveLength(1);

    // Editing another field still reports the other form warnings (mt#6145).
    const jargon = await run("asks.edit", {
      id: created.id,
      question: "ADR-040 is ready to read.",
    });
    expect((jargon.formWarnings ?? []).some((w) => w.includes("domain jargon"))).toBe(true);

    const reworded = await run("asks.edit", {
      id: created.id,
      title: "I need permission to use the logo",
    });
    expect(orderWarnings(reworded)).toHaveLength(0);
  });
});
