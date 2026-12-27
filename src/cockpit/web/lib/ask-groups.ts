/**
 * Decision-group + staleness helpers for the ask inbox (mt#2882).
 *
 * The agent-inbox pattern: asks that belong to the same unit of work render
 * as ONE reviewable bundle, not N micro-approvals — the direct antidote to
 * approval fatigue (rubber-stamping masquerading as oversight). Grouping is
 * RENDER-side only; producer-side hygiene (expiry, dedup-at-create) stays
 * with the ask lifecycle (mt#1034) per the mt#2882 plan decision.
 *
 * Staleness: ISA-18.2's standing-alarm discipline — items continuously open
 * beyond the burst window are their own signal, and more than a handful of
 * them means the queue (not the item) is unhealthy.
 */
import type { AskItem } from "../widgets/AskDetail";
import { readCredentialRequest } from "@minsky/shared/credential-request";
import { readAppGrantRequest } from "@minsky/shared/app-grant-request";

// ---------------------------------------------------------------------------
// Staleness (standing asks)
// ---------------------------------------------------------------------------

/**
 * An ask open longer than this is STANDING — surfaced as its own signal.
 * 24h is the project's burst-detection window (decision-defaults §Thresholds).
 */
export const STANDING_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Queue budget for standing asks: ISA-18.2's standing-alarm ceiling ("fewer
 * than 5 alarms continuously active >24h"). Above this the standing COUNT
 * renders as a queue-health warning, independent of any single ask.
 */
export const STANDING_ASK_BUDGET = 5;

export function isStanding(ask: Pick<AskItem, "createdAt">, now: number = Date.now()): boolean {
  const t = new Date(ask.createdAt).getTime();
  return Number.isFinite(t) && now - t > STANDING_AGE_MS;
}

// ---------------------------------------------------------------------------
// Decision groups (unit-of-work bundles)
// ---------------------------------------------------------------------------

export interface AskGroup {
  /** Stable render key: `${kind}|${subject}`. */
  key: string;
  kind: AskItem["kind"];
  /** The shared work anchor (task/PR ref) or null for ungroupable singles. */
  subject: string | null;
  /** Members, oldest first (the order they should be worked). */
  asks: AskItem[];
  oldestCreatedAt: string;
  standingCount: number;
}

/**
 * The unit-of-work anchor for an ask: its parent task ref when present
 * (covers both `mt#N` and `gh#N` forms). Title-based inference is
 * deliberately NOT attempted — a wrong merge is worse than no merge, and
 * the observed duplicate classes (5 × gh#1761 authorizations, 2 × mt#2505
 * decisions, byte-identical retries) all share `parentTaskId`.
 */
export function askSubject(ask: Pick<AskItem, "parentTaskId">): string | null {
  return ask.parentTaskId ?? null;
}

/**
 * Group asks into decision bundles: same kind + same subject anchor. Asks
 * without a subject remain singleton groups (keyed by their own id).
 * Group order: oldest-first by the group's oldest member within the caller's
 * pre-sorted order is NOT preserved — callers sort the returned groups.
 */
export function groupAsks(asks: AskItem[], now: number = Date.now()): AskGroup[] {
  const groups = new Map<string, AskGroup>();
  for (const ask of asks) {
    const subject = askSubject(ask);
    const key = subject ? `${ask.kind}|${subject}` : `single|${ask.id}`;
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, {
        key,
        kind: ask.kind,
        subject,
        asks: [ask],
        oldestCreatedAt: ask.createdAt,
        standingCount: isStanding(ask, now) ? 1 : 0,
      });
    } else {
      existing.asks.push(ask);
      if (new Date(ask.createdAt) < new Date(existing.oldestCreatedAt)) {
        existing.oldestCreatedAt = ask.createdAt;
      }
      if (isStanding(ask, now)) existing.standingCount += 1;
    }
  }
  // Members oldest-first: work the accumulated debt down from the top.
  for (const g of groups.values()) {
    g.asks.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
  }
  return [...groups.values()];
}

/** One answer offered as a lettered choice. */
export interface InlineAction {
  /** Button label — the option label or Approve/Deny. */
  label: string;
  /** The option letter (A/B/…) driving payload composition. */
  optionLetter: string;
}

/**
 * One-line consequence snippet for a collapsed inbox row (PR #2027 R2): the
 * ask QUESTION's lead sentence, which — per the escalation-packaging
 * contract (humility.mdc §Escalation packaging: "lead with the action") —
 * states what the decision does. Rendered under the title so approve/reject
 * consequences are readable without expansion or navigation. A structured
 * per-ask blast-radius FIELD does not exist in the ask schema today; adding
 * one is producer-side work (ask lifecycle, mt#1034) — this surfaces what
 * the ask declares, and only that.
 */
export function consequenceSnippet(question: string, maxLen = 140): string {
  const firstLine =
    question
      .split("\n")
      .find((l) => l.trim().length > 0)
      ?.trim() ?? "";
  // Strip BEFORE measuring (mt#3639). Ask questions are agent-authored
  // Markdown, and a lead like `**Decide what to do with mt#3547.**` reached
  // the collapsed row with its asterisks intact. Stripping after truncation
  // would not help: the sentence-boundary cut lands before the closing marker,
  // so the opener would survive as a dangling `**`.
  const plain = stripInlineMarkdown(firstLine);
  // Prefer a sentence boundary when one lands within the cap.
  const period = plain.indexOf(". ");
  const candidate = period > 20 && period < maxLen ? plain.slice(0, period + 1) : plain;
  if (candidate.length <= maxLen) return candidate;
  return `${candidate.slice(0, maxLen).trimEnd()}…`;
}

/**
 * Strip the Markdown syntax a one-line plain-text summary cannot render.
 *
 * The collapsed row renders this snippet inside a `truncate`d element, so it
 * cannot go through `<Prose>` the way the expanded question does — a block
 * renderer would defeat single-line truncation. Removing the markers is the
 * plain-string equivalent.
 *
 * Deliberately does NOT strip `_underscore_` emphasis. Ask bodies are dense
 * with snake_case identifiers (`feedback_user_does_not_review`), and at the
 * level of a single line the two are indistinguishable — stripping would
 * corrupt far more identifiers than it would tidy emphasis.
 */
function stripInlineMarkdown(line: string): string {
  return (
    line
      // Leading block markers: heading, blockquote, bullet, ordered item.
      .replace(/^(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)/, "")
      // Links and images collapse to their label. Before emphasis, so that a
      // bolded link label is unwrapped by the passes below. Both link forms
      // are handled: inline `[label](url)` and reference `[label][ref]` /
      // `[label][]`. The SHORTCUT form (`[label]` with no second bracket) is
      // deliberately left alone — it is indistinguishable from literal
      // brackets in prose, which ask bodies do use.
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/!?\[([^\]]*)\]\[[^\]]*\]/g, "$1")
      // Emphasis and code spans. The `\S`-anchored inner group is what keeps
      // arithmetic (`2 * 3 * 4`) from reading as emphasis.
      .replace(/\*\*\*(\S|\S[^*]*?\S)\*\*\*/g, "$1")
      .replace(/\*\*(\S|\S[^*]*?\S)\*\*/g, "$1")
      .replace(/\*(\S|\S[^*]*?\S)\*/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      // An unpaired marker survives the passes above when its span opened on
      // this line and closed on a later one — the exact shape of a bolded lead
      // sentence in a multi-line question.
      .replace(/\*\*|`/g, "")
      .trim()
  );
}

/**
 * The words for A and B on an ask that brings no options of its own. A review's
 * B answer asks for changes; every other kind's denies. The list, the detail
 * page and the thread's confirm card all read them from here.
 */
export function defaultOptionLabels(kind: AskItem["kind"]): readonly [string, string] {
  return ["Approve", kind === "quality.review" ? "Request changes" : "Deny"];
}

/** How an answer of A or B reads afterwards, in the order of {@link defaultOptionLabels}. */
export function defaultAnswerLabels(kind: AskItem["kind"]): readonly [string, string] {
  return ["Approved", kind === "quality.review" ? "Changes requested" : "Denied"];
}

/**
 * How a question is answered. The list, the question's page and the thread's
 * confirm card all decide it here.
 *
 * - `panel`: a credential or App grant request, whose own panel on the page
 *   takes the answer. Declining is the one lettered choice.
 * - `options`: the options the question brought.
 * - `default`: an approval or a review without options, answered A or B.
 * - `words`: any other question without options, answered in a sentence.
 */
export type AskAnswerMode = "panel" | "options" | "default" | "words";

type AnswerableAsk = Pick<AskItem, "options" | "kind"> & { metadata?: AskItem["metadata"] };

export function answerModeFor(ask: AnswerableAsk): AskAnswerMode {
  if (readCredentialRequest(ask) || readAppGrantRequest(ask)) return "panel";
  if (ask.options && ask.options.length > 0) return "options";
  if (ask.kind === "authorization.approve" || ask.kind === "quality.review") return "default";
  return "words";
}

/** The lettered answers a question offers; none when it is answered in words. */
export function inlineActionsFor(ask: AnswerableAsk): InlineAction[] {
  switch (answerModeFor(ask)) {
    case "words":
      return [];
    case "panel":
      return [{ label: "Decline", optionLetter: "B" }];
    case "options":
      return (ask.options ?? []).map((opt, i) => ({
        label: opt.label,
        optionLetter: String.fromCharCode("A".charCodeAt(0) + i),
      }));
    case "default": {
      // The letter-to-payload mapping is shared; the wording is per kind.
      const [aLabel, bLabel] = defaultOptionLabels(ask.kind);
      return [
        { label: aLabel, optionLetter: "A" },
        { label: bLabel, optionLetter: "B" },
      ];
    }
  }
}
