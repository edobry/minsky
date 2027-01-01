/**
 * Presentation metadata edits must not rotate blocking-wait receipts (mt#7272).
 */
import { describe, expect, test } from "bun:test";
import { OPERATOR_PRESENTATION_METADATA_KEY } from "@minsky/shared/operator-presentation";
import { editAskContent } from "./edit";
import { blockingWaitDigest } from "./receipt-digest";
import { FakeAskRepository, type CreateAskInput } from "./repository";
import { waitForBlockingAsk } from "./blocking-wait";

const FILER = "com.anthropic.claude-code:conv:1b2c3d4e-0000-4000-8000-0000000000a1";
const RECEIPT = "8563653b-eaf7-4355-9df9-7a30d8001c22";
const QUESTION = {
  kind: "direction.decide" as const,
  title: "Pick a design",
  question: "Which design do you prefer?",
  options: [
    { label: "A", value: "a" },
    { label: "B", value: "b" },
  ],
};

async function fileAsk(repo: FakeAskRepository) {
  const input: CreateAskInput = {
    ...QUESTION,
    classifierVersion: "v1",
    requestor: "minsky.agent:test",
    filedByAgentId: FILER,
    routingTarget: "operator",
    blockingWaitDigest: blockingWaitDigest(RECEIPT, QUESTION),
  };
  const ask = await repo.create(input);
  for (const state of ["classified", "routed", "suspended"] as const) {
    await repo.transition(ask.id, state);
  }
  return ask;
}

describe("operatorPresentation metadata edit", () => {
  test("does not issue a new receipt", async () => {
    const repo = new FakeAskRepository();
    const { id } = await fileAsk(repo);
    const edited = await editAskContent(repo, {
      id,
      metadata: {
        [OPERATOR_PRESENTATION_METADATA_KEY]: {
          readLinks: [{ label: "Visual designs", href: "https://example.com/visual.html" }],
        },
      },
      callerActorId: FILER,
    });
    expect(edited.receipt).toBeUndefined();
    await repo.respond(id, { response: { responder: "operator", payload: { chosen: "a" } } });
    expect(
      await waitForBlockingAsk(id, RECEIPT, { repo, callerActorId: FILER, claim: true })
    ).toMatchObject({
      status: "answered",
    });
  });
});
