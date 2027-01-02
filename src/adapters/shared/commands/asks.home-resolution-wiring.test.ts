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
const LABEL_ORDER_ASK = {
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
  classifierVersion: "v1.0.0",
};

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

function editCommand() {
  const command = sharedCommandRegistry.getCommand("asks.edit");
  if (!command) throw new Error("asks.edit is not registered");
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
      ...LABEL_ORDER_ASK,
      [HOME_RESOLUTION_PATH_PARAM]: "inline" as const,
    };
    const result = (await createCommand().execute(params as never, {} as never)) as {
      id: string;
    };
    const stored = await repo.getById(result.id);
    expect(stored?.metadata?.[ASK_HOME_RESOLUTION_PATH_KEY]).toBe("inline");
  });
});

describe("asks.edit: homeResolutionPath wiring", () => {
  afterAll(unregisterAsks);

  test("the parameter is part of the command", () => {
    unregisterAsks();
    registerAsksCommands(undefined, { repo: new FakeAskRepository() });
    expect(editCommand().parameters).toHaveProperty(HOME_RESOLUTION_PATH_PARAM);
  });

  test("homeResolutionPath is stored on metadata when edited", async () => {
    unregisterAsks();
    const repo = new FakeAskRepository();
    registerAsksCommands(undefined, { repo });
    const created = (await createCommand().execute(
      {
        ...LABEL_ORDER_ASK,
        parentSessionId: "labels-12",
      } as never,
      {} as never
    )) as { id: string };
    await editCommand().execute(
      { id: created.id, [HOME_RESOLUTION_PATH_PARAM]: "workspace" } as never,
      {} as never
    );
    const stored = await repo.getById(created.id);
    expect(stored?.metadata?.[ASK_HOME_RESOLUTION_PATH_KEY]).toBe("workspace");
  });
});

describe("homeResolutionPath workspace destination", () => {
  afterAll(unregisterAsks);

  test("asks.create refuses workspace without a session destination", async () => {
    unregisterAsks();
    registerAsksCommands(undefined, { repo: new FakeAskRepository() });
    let message = "";
    try {
      await createCommand().validate?.(
        {
          ...LABEL_ORDER_ASK,
          [HOME_RESOLUTION_PATH_PARAM]: "workspace",
        } as never,
        {} as never
      );
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("parentSessionId or a session in contextRefs");
  });

  test("asks.edit execute refuses workspace without a session destination", async () => {
    unregisterAsks();
    const repo = new FakeAskRepository();
    registerAsksCommands(undefined, { repo });
    const created = (await createCommand().execute(LABEL_ORDER_ASK as never, {} as never)) as {
      id: string;
    };
    let message = "";
    try {
      await editCommand().execute(
        { id: created.id, [HOME_RESOLUTION_PATH_PARAM]: "workspace" } as never,
        {} as never
      );
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("parentSessionId or a session in contextRefs");
    const stored = await repo.getById(created.id);
    expect(stored?.metadata?.[ASK_HOME_RESOLUTION_PATH_KEY]).toBeUndefined();
  });
});
