/**
 * `asks.create` exposes homeResolutionPath and stores it on the ask row.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { FakeAskRepository } from "@minsky/domain/ask/repository";
import {
  ASK_HOME_RESOLUTION_PATH_KEY,
  HOME_RESOLUTION_PATH_PARAM,
} from "@minsky/shared/ask-home-resolution";
import { sharedCommandRegistry } from "../command-registry";
import { registerAsksCommands } from "./asks";

const CREATE = "asks.create";

function unregisterAsks(): void {
  for (const { id } of sharedCommandRegistry.getAllCommands()) {
    if (id.startsWith("asks.")) sharedCommandRegistry.unregisterCommand(id);
  }
}

function createCommand() {
  const command = sharedCommandRegistry.getCommand(CREATE);
  if (!command) throw new Error(`${CREATE} is not registered`);
  return command;
}

describe("asks.create: homeResolutionPath wiring", () => {
  afterAll(unregisterAsks);

  test("the parameter is part of the command", () => {
    unregisterAsks();
    registerAsksCommands(undefined, { repo: new FakeAskRepository() });
    expect(createCommand().parameters).toHaveProperty(HOME_RESOLUTION_PATH_PARAM);
  });

  test("homeResolutionPath is stored on metadata when provided", async () => {
    unregisterAsks();
    const repo = new FakeAskRepository();
    registerAsksCommands(undefined, { repo });
    const params = {
      kind: "direction.decide" as const,
      title: "Choose a label order",
      question: "Which order should the batch use?",
      options: [
        { label: "Season", value: "season" },
        { label: "Size", value: "size" },
      ],
      whyOperator: "Only the operator sets the preferred batch order.",
      whyNow: "The relabel job is paused until this order is chosen.",
      whyNotCovered: 'The request was "refresh the label list" and does not name an order.',
      [HOME_RESOLUTION_PATH_PARAM]: "inline" as const,
      classifierVersion: "v1.0.0",
    };
    const result = (await createCommand().execute(params as never, {} as never)) as {
      id: string;
    };
    const stored = await repo.getById(result.id);
    expect(stored?.metadata?.[ASK_HOME_RESOLUTION_PATH_KEY]).toBe("inline");
  });
});
