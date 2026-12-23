/**
 * The registered `asks.create` command runs the downside check and stores the
 * downside on the ask. Made-up examples only.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { FakeAskRepository } from "@minsky/domain/ask/repository";
import { sharedCommandRegistry } from "../command-registry";
import { registerAsksCommands } from "./asks";
import { DOWNSIDE_METADATA_KEY } from "./asks-downside-check";

const CREATE = "asks.create";
const KIND_APPROVE = "authorization.approve";
const YES_NO = [
  { label: "Yes", value: "approve" },
  { label: "No", value: "deny" },
];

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

async function validationMessage(params: Record<string, unknown>): Promise<string> {
  try {
    await createCommand().validate?.(params as never, {} as never);
  } catch (error) {
    return (error as Error).message;
  }
  return "";
}

describe("asks.create: permission questions must name a downside", () => {
  afterAll(unregisterAsks);

  test("the parameter is part of the command", () => {
    unregisterAsks();
    registerAsksCommands(undefined, { repo: new FakeAskRepository() });
    expect(createCommand().parameters).toHaveProperty("downsideIfWrong");
  });

  test("validate refuses a permission question without a downside", async () => {
    unregisterAsks();
    registerAsksCommands(undefined, { repo: new FakeAskRepository() });
    const message = await validationMessage({
      kind: KIND_APPROVE,
      title: "Save two notes in my own records?",
      question: "May I save two notes about the plan in my local records?",
      options: YES_NO,
    });
    expect(message).toContain("names no downside");
    expect(message).toContain("Do the step");
  });

  test("validate refuses an approval question without options", async () => {
    unregisterAsks();
    registerAsksCommands(undefined, { repo: new FakeAskRepository() });
    const message = await validationMessage({
      kind: KIND_APPROVE,
      title: "Allow one-time pairing for the phone",
      question: "May we add one-time pairing for a phone browser?",
    });
    expect(message).toContain("needs an `options` list");
  });

  test("validate lets an incident question through without options or downside", async () => {
    unregisterAsks();
    registerAsksCommands(undefined, { repo: new FakeAskRepository() });
    const message = await validationMessage({
      kind: KIND_APPROVE,
      title: "The pending migration is unapplied and reads fail",
      question: "Authorize applying the pending migration?",
      severity: "incident",
    });
    expect(message).toBe("");
  });

  test("a question with a real downside is created and the downside is stored", async () => {
    unregisterAsks();
    const repo = new FakeAskRepository();
    registerAsksCommands(undefined, { repo });
    const params = {
      kind: KIND_APPROVE,
      title: "Replace the access key of the connector?",
      question:
        "May I replace the access key of the connector? You would enter the new one in the app.",
      options: YES_NO,
      downsideIfWrong:
        "The old key stops working at once and every client is locked out until the new one is entered.",
      classifierVersion: "v1.0.0",
    };
    expect(await validationMessage(params)).toBe("");
    const result = (await createCommand().execute(params as never, {} as never)) as {
      id: string;
    };
    const stored = await repo.getById(result.id);
    expect(stored?.metadata?.[DOWNSIDE_METADATA_KEY]).toBe(params.downsideIfWrong);
    expect(stored?.routingTarget).toBe("operator");
    expect(stored?.state).not.toBe("closed");
  });
});
