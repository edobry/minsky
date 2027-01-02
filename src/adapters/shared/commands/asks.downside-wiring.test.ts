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
const NO_DOWNSIDE = "names no downside";
// Positive permission cases also identify the current work only the operator can authorize.
const CONNECTOR_REASONS = {
  whyOperator: "Only the account owner can authorize replacing this shared key.",
  whyNow: "The connector cannot resume until the replacement is authorized.",
  whyNotCovered: 'The request was "get the connector running again" and does not mention the key.',
};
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
    expect(message).toContain(NO_DOWNSIDE);
    expect(message).toContain("Do the step");
  });

  test("validate refuses a yes/no decision whose options are labels or booleans", async () => {
    unregisterAsks();
    registerAsksCommands(undefined, { repo: new FakeAskRepository() });
    const base = {
      kind: "direction.decide",
      title: "I need a decision on renaming my scratch file",
      question: "Should I rename my scratch file?",
    };
    const byLabel = await validationMessage({
      ...base,
      options: [{ label: "Yes, go ahead" }, { label: "No, leave it" }],
    });
    expect(byLabel).toContain(NO_DOWNSIDE);
    const byBoolean = await validationMessage({
      ...base,
      options: [
        { label: "Yes", value: true },
        { label: "No", value: false },
      ],
    });
    expect(byBoolean).toContain(NO_DOWNSIDE);
  });

  test("validate passes a downside that begins with 'No' or says how to undo the step", async () => {
    unregisterAsks();
    registerAsksCommands(undefined, { repo: new FakeAskRepository() });
    for (const downsideIfWrong of [
      "No one can sign in until the new key is entered.",
      "The old key stops working at once and every client is locked out. I can undo it by restoring the old key.",
      "The change is not reversible and the old rows are lost.",
    ]) {
      const message = await validationMessage({
        kind: KIND_APPROVE,
        title: "I need permission to replace the connector's access key",
        question:
          "May I replace the access key of the connector? Every client is locked out until the new one is entered.",
        options: YES_NO,
        ...CONNECTOR_REASONS,
        downsideIfWrong,
      });
      expect(message).toBe("");
    }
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
      ...CONNECTOR_REASONS,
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
