/**
 * Detect durable-record sentences that claim a message was sent to the principal
 * in chat without visible transcript evidence (mt#7031 record check).
 *
 * Advisory only: callers attach warnings; nothing is denied.
 */

const CHAT_CLAIM =
  /\b(?:in the chat(?:\s+at\s+[\d:.]+(?:\s*(?:UTC|Z))?)?|told\s+(?:him|her|the\s+principal|Eugene)|wrote\s+to\s+Eugene|put\s+(?:it\s+)?to\s+him\s+in\s+the\s+chat)\b/i;

const NEGATED =
  /\b(?:did\s+not|does\s+not|do\s+not|never|not)\s+(?:tell|told|write|wrote|say|said|put|paste)\b/i;

const FUTURE = /\b(?:will|going\s+to|plan\s+to|about\s+to)\s+(?:tell|write|say|put|paste)\b/i;

const STOP_WORDS = new Set(
  [
    "about",
    "after",
    "also",
    "and",
    "any",
    "are",
    "been",
    "before",
    "being",
    "chat",
    "from",
    "have",
    "into",
    "just",
    "only",
    "said",
    "that",
    "the",
    "their",
    "them",
    "this",
    "told",
    "were",
    "what",
    "when",
    "which",
    "while",
    "with",
    "would",
    "wrote",
    "your",
    "written",
    "write",
    "message",
    "messages",
    "him",
    "her",
  ].map((w) => w)
);

export interface VisibleChatClaimOptions {
  /** Visible assistant text blocks in the evidence window, oldest first. */
  visibleAssistantTexts: readonly string[];
}

export interface VisibleChatClaimWarning {
  /** The claim sentence quoted for the author. */
  sentence: string;
}

/** Split prose into sentence-sized spans for scanning. */
export function splitSentences(text: string): string[] {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];
  return normalized
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

const EXAMPLE_LEAD = /^(?:for example|e\.g\.|such as|e\.g\b|example:)\b/i;

export function sentenceLooksLikeChatClaim(sentence: string): boolean {
  const trimmed = sentence.trim();
  if (!trimmed || !CHAT_CLAIM.test(trimmed)) return false;
  if (EXAMPLE_LEAD.test(trimmed)) return false;
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) return false;
  if (NEGATED.test(trimmed)) return false;
  if (FUTURE.test(trimmed)) return false;
  return true;
}

/** Distinctive subject tokens a visible message should mention to count as evidence. */
export function distinctiveTokens(sentence: string): string[] {
  const words = sentence.toLowerCase().match(/[a-z][a-z0-9]{3,}/g) ?? [];
  const out: string[] = [];
  for (const w of words) {
    if (STOP_WORDS.has(w)) continue;
    if (w === "chat" || w === "utc" || w === "eugene" || w === "principal") continue;
    if (!out.includes(w)) out.push(w);
  }
  return out;
}

/**
 * Whether a visible assistant message could be the claimed chat message.
 * Requires at least one distinctive subject token when the claim names one.
 */
export function visibleMessageCouldSubstantiateClaim(
  claimSentence: string,
  visibleText: string
): boolean {
  const visible = visibleText.trim();
  if (!visible) return false;
  const tokens = distinctiveTokens(claimSentence);
  if (tokens.length === 0) return false;
  const lower = visible.toLowerCase();
  return tokens.some((t) => lower.includes(t));
}

export function detectVisibleChatClaimWarnings(
  authoredText: string,
  options: VisibleChatClaimOptions
): VisibleChatClaimWarning[] {
  const warnings: VisibleChatClaimWarning[] = [];
  const visible = options.visibleAssistantTexts;

  for (const sentence of splitSentences(authoredText)) {
    if (!sentenceLooksLikeChatClaim(sentence)) continue;
    const supported = visible.some((msg) => visibleMessageCouldSubstantiateClaim(sentence, msg));
    if (!supported) warnings.push({ sentence });
  }
  return warnings;
}

export function formatVisibleChatClaimWarning(sentence: string): string {
  return `Visible-chat-claim: the record says this was sent in chat, but no visible assistant message in the last ten minutes supports it: "${sentence}"`;
}
