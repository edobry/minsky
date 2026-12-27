/**
 * Tests for the thread block-list proposal search (mt#3368).
 *
 * The marker parser itself is tested in `packages/shared/src/resolve-proposal.test.ts`;
 * what is under test here is WHICH blocks are eligible to carry a proposal.
 */
import { describe, expect, test } from "bun:test";
import type { SessionContextSnapshotBlock } from "@minsky/domain/context/types";
import {
  RESOLVE_PROPOSAL_FENCE,
  findLatestResolveProposal,
  wordResolveProposals,
} from "./resolve-proposal";

function fenced(letter: string): string {
  return `\`\`\`${RESOLVE_PROPOSAL_FENCE}\n{"optionLetter": "${letter}"}\n\`\`\``;
}

function block(
  overrides: Partial<SessionContextSnapshotBlock> & { id: string }
): SessionContextSnapshotBlock {
  return {
    type: "assistant-text",
    source: "observed",
    content: "",
    ...overrides,
  } as SessionContextSnapshotBlock;
}

describe("findLatestResolveProposal", () => {
  test("finds a proposal in the agent's reply", () => {
    const blocks = [
      block({ id: "1", type: "user-prompt", content: "should I approve this?" }),
      block({ id: "2", content: `No — here is why.\n\n${fenced("B")}` }),
    ];
    expect(findLatestResolveProposal(blocks)?.optionLetter).toBe("B");
  });

  test("an empty thread has no proposal", () => {
    expect(findLatestResolveProposal([])).toBeNull();
  });

  test("prose-only agent turns yield no proposal", () => {
    const blocks = [block({ id: "1", content: "I can't tell what this ask is asking." })];
    expect(findLatestResolveProposal(blocks)).toBeNull();
  });

  test("the NEWEST agent proposal wins over an earlier one", () => {
    const blocks = [
      block({ id: "1", content: fenced("A") }),
      block({ id: "2", type: "user-prompt", content: "are you sure?" }),
      block({ id: "3", content: fenced("C") }),
    ];
    expect(findLatestResolveProposal(blocks)?.optionLetter).toBe("C");
  });

  test("a marker the OPERATOR typed is NOT treated as an agent proposal", () => {
    // The control claims "the agent proposes this". Honoring an operator-authored
    // marker would make that claim false — and would let the panel present a
    // person's own text back to them as an independent recommendation.
    const blocks = [block({ id: "1", type: "user-prompt", content: fenced("B") })];
    expect(findLatestResolveProposal(blocks)).toBeNull();
  });

  test("an operator marker does not shadow an older genuine agent proposal", () => {
    const blocks = [
      block({ id: "1", content: fenced("A") }),
      block({ id: "2", type: "user-prompt", content: fenced("Z") }),
    ];
    expect(findLatestResolveProposal(blocks)?.optionLetter).toBe("A");
  });

  test("a non-string block content is skipped, not coerced", () => {
    // `content` is `unknown` on the block type — attachment blocks carry
    // structured payloads. Coercing one would feed "[object Object]" to the parser.
    const blocks = [block({ id: "1", content: { attachment: true } })];
    expect(findLatestResolveProposal(blocks)).toBeNull();
  });
});

describe("wordResolveProposals (mt#6017)", () => {
  const optionLabel = (letter: string) => (letter === "B" ? "Hold off" : null);
  const shown = (content: string, cardBlockId: string | null = null) =>
    wordResolveProposals([block({ id: "1", content })], { optionLabel, cardBlockId })[0]?.content;

  test("says the option in words and keeps the prose around it", () => {
    expect(shown(`Before.\n${fenced("B")}\nAfter.`)).toBe(
      "Before.\n\nSuggested answer: **B) Hold off**\n\nAfter."
    );
  });

  test("drops only the block the card carries", () => {
    expect(shown(`Before.\n\n${fenced("B")}`, "1")).toBe("Before.");
    expect(shown(fenced("B"), "1")).toBe("Suggested an answer, shown below.");
    expect(shown(`${fenced("Z")}\n\n${fenced("B")}`, "1")).toBe(
      "The agent suggested option Z, which this question does not have."
    );
  });

  test("a block the agent never closed is shown, and the card's earlier one still dropped", () => {
    const open = `\`\`\`${RESOLVE_PROPOSAL_FENCE}\n{"optionLetter": "B"`;
    expect(shown(`${fenced("B")}\n${open}`, "1")).toBe(
      "The agent's suggested answer could not be read. It sent:\n\n" +
        '\\{\\"optionLetter\\"\\: \\"B\\"'
    );
  });

  test("leaves the operator's messages and other blocks alone", () => {
    const blocks = [
      block({ id: "1", type: "user-prompt", content: fenced("B") }),
      block({ id: "2", content: '```json\n{"optionLetter": "B"}\n```' }),
    ];
    expect(wordResolveProposals(blocks, { optionLabel, cardBlockId: null })).toEqual(blocks);
  });
});
