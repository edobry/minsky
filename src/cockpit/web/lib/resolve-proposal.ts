/**
 * Finding an agent's resolve proposal in an entity thread (mt#3368, parent mt#3363).
 *
 * The marker contract itself — the fence string and the validating parser — lives
 * in `@minsky/shared/resolve-proposal`, because the DAEMON writes that fence into
 * the agent's seed prompt while the BROWSER parses it back out; see that module's
 * docblock for why one definition rather than two.
 *
 * What this module adds is the block-list search, which needs the cockpit's
 * conversation-block shape and therefore cannot live in `shared`.
 *
 * @see mt#3368 — this module
 * @see ../components/ResolveProposalCard.tsx — the confirm control it feeds
 */

import type { SessionContextSnapshotBlock } from "@minsky/domain/context/types";
import {
  RESOLVE_PROPOSAL_FENCE,
  parseResolveProposal,
  type ResolveProposal,
} from "@minsky/shared/resolve-proposal";

// Re-exported so cockpit consumers have one import site for the whole contract
// (PR #2465 R1 non-blocking: this was previously a re-export plus a duplicate
// type-only import of the same symbol).
export { RESOLVE_PROPOSAL_FENCE, parseResolveProposal, type ResolveProposal };

/**
 * Find the most recent proposal across a thread's blocks, and the block it is in.
 *
 * Scans newest-first and stops at the first hit, so a superseded proposal from
 * an earlier turn never resurfaces.
 *
 * Only `assistant-text` blocks are considered. An operator who pastes the fence
 * into their own message must not have it rendered back at them as an agent
 * proposal — the control's whole claim is "the AGENT proposes this," and
 * honoring an operator-authored marker would make that claim false.
 */
export function findLatestResolveProposalBlock(
  blocks: readonly SessionContextSnapshotBlock[]
): { blockId: string; proposal: ResolveProposal } | null {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (block?.type !== "assistant-text") continue;
    // `content` is `unknown` on the block type — turn blocks carry raw text but
    // attachment blocks carry a structured payload. Narrow rather than cast:
    // a non-string here is a block kind this search does not apply to, not an
    // error, and coercing one would feed `String([object Object])` to the parser.
    if (typeof block.content !== "string") continue;
    const proposal = parseResolveProposal(block.content);
    if (proposal) return { blockId: block.id, proposal };
  }
  return null;
}

/** {@link findLatestResolveProposalBlock}, without the block. */
export function findLatestResolveProposal(
  blocks: readonly SessionContextSnapshotBlock[]
): ResolveProposal | null {
  return findLatestResolveProposalBlock(blocks)?.proposal ?? null;
}

/**
 * Where a marker block starts and ends, closed or not. It only LOCATES: whether
 * a located block is a proposal is still `parseResolveProposal`'s answer.
 */
const MARKER_BLOCK = new RegExp(
  `\`\`\`${RESOLVE_PROPOSAL_FENCE}\\s*\\n([\\s\\S]*?)(?:\`\`\`|$)`,
  "g"
);

/** Model-written text, shown as typed rather than read as Markdown. */
function literal(text: string): string {
  return text
    .split("\n")
    .map((line) => line.trim().replace(/[!-/:-@[-`{-~]/g, "\\$&"))
    .filter(Boolean)
    .join("\\\n");
}

function inWords(
  proposal: ResolveProposal | null,
  body: string,
  optionLabel: (letter: string) => string | null
): string {
  if (!proposal) {
    return `The agent's suggested answer could not be read. It sent:\n\n${literal(body)}`;
  }
  const { optionLetter, rationale } = proposal;
  const label = optionLabel(optionLetter);
  const suggested =
    label === null
      ? `The agent suggested option ${optionLetter}, which this question does not have.`
      : `Suggested answer: **${optionLetter}) ${literal(label)}**`;
  return rationale ? `${suggested}\n\n${literal(rationale)}` : suggested;
}

export interface SuggestionWording {
  /** The option's words, or `null` when the letter names no option. */
  optionLabel: (letter: string) => string | null;
  /** The block whose proposal a confirm card is showing, if a card is. */
  cardBlockId: string | null;
}

/**
 * The blocks as the discussion should show them (mt#6017): each marker block in
 * an agent's reply replaced by words. The one the confirm card carries is
 * dropped, so the card is the only place it is said.
 */
export function wordResolveProposals(
  blocks: SessionContextSnapshotBlock[],
  { optionLabel, cardBlockId }: SuggestionWording
): SessionContextSnapshotBlock[] {
  return blocks.map((block) => {
    const { content } = block;
    if (block.type !== "assistant-text" || typeof content !== "string") return block;
    const found = Array.from(content.matchAll(MARKER_BLOCK), (match) => ({
      start: match.index,
      end: match.index + match[0].length,
      body: match[1] ?? "",
      proposal: parseResolveProposal(match[0]),
    }));
    if (found.length === 0) return block;

    // The parser takes the last block that reads, so that is the card's.
    const carried =
      block.id === cardBlockId ? found.filter((f) => f.proposal !== null).at(-1) : undefined;
    let shown = "";
    let from = 0;
    for (const marker of found) {
      const words = marker === carried ? "" : inWords(marker.proposal, marker.body, optionLabel);
      shown += `${content.slice(from, marker.start)}\n\n${words}\n\n`;
      from = marker.end;
    }
    shown = (shown + content.slice(from)).replace(/\n{3,}/g, "\n\n").trim();
    return { ...block, content: shown || "Suggested an answer, shown below." };
  });
}
