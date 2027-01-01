/**
 * `asks.list` summary projection (mt#2748, mt#3762).
 *
 * Split out of `./asks.test.ts`, which sits at its max-lines ceiling.
 */

import { describe, expect, test } from "bun:test";
import type { Ask } from "@minsky/domain/ask/types";
import { toAskSummary } from "./asks-summary-projection";

const KIND_DIRECTION_DECIDE = "direction.decide" as const;
const FIXTURE_RESPONDER_ID = "com.anthropic.claude-code:proc:abc123";
const FIXTURE_QUESTION = "Which approach should we ship?";

function buildFixtureAsk(overrides: Partial<Ask> = {}): Ask {
  return {
    id: "d8591800-823b-410b-a5cc-209fb0b7eb6d",
    shortId: "ask#6866",
    kind: KIND_DIRECTION_DECIDE,
    classifierVersion: "v1.0.0",
    requestor: FIXTURE_RESPONDER_ID,
    routingTarget: "operator",
    parentTaskId: "mt#2748",
    title: "Choose A or B",
    question: `${FIXTURE_QUESTION} `.repeat(50),
    options: [
      { label: "A", value: "a" },
      { label: "B", value: "b" },
    ],
    contextRefs: [{ kind: "task", ref: "mt#2748" }],
    state: "suspended",
    createdAt: "2026-07-13T18:00:00.000Z",
    routedAt: "2026-07-13T18:00:05.000Z",
    metadata: {
      editHistory: [
        { editor: "test", timestamp: "2026-07-13T18:00:10.000Z", touchedFields: ["question"] },
      ],
      note: "arbitrary metadata",
    },
    ...overrides,
  };
}

describe("toAskSummary", () => {
  test("includes only the documented summary columns", () => {
    const ask = buildFixtureAsk();
    const summary = toAskSummary(ask);

    expect(summary).toEqual({
      id: ask.id,
      shortId: ask.shortId,
      kind: ask.kind,
      state: ask.state,
      title: ask.title,
      routingTarget: ask.routingTarget,
      parentTaskId: ask.parentTaskId,
      createdAt: ask.createdAt,
      routedAt: ask.routedAt,
    });
  });

  test("omits the multi-KB body fields (question/options/contextRefs/metadata)", () => {
    const ask = buildFixtureAsk();
    const summary = toAskSummary(ask) as unknown as Record<string, unknown>;

    expect(summary.question).toBeUndefined();
    expect(summary.options).toBeUndefined();
    expect(summary.contextRefs).toBeUndefined();
    expect(summary.metadata).toBeUndefined();
    expect(JSON.stringify(summary)).not.toContain("editHistory");
    expect(JSON.stringify(summary)).not.toContain(FIXTURE_QUESTION);
  });

  test("a summary listing of 100 rows is well under the tool-result token cap", () => {
    const asks = Array.from({ length: 100 }, (_, i) =>
      buildFixtureAsk({ id: `d8591800-823b-410b-a5cc-209fb0b7eb${String(i).padStart(4, "0")}` })
    );
    const summaries = asks.map(toAskSummary);
    const bytes = new TextEncoder().encode(JSON.stringify(summaries)).length;

    expect(bytes).toBeLessThan(50_000);
  });
});
