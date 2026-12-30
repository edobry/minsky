import { DIGEST_LENGTH, DISPATCH_STAMP_VERSION, PROMPT_VERSION } from "./dispatch-stamp";

const TASK_VERSION = "minsky:task-prompt:v1";

// Only the historical record-agent-dispatch suffix may follow a generated prompt.
const HOOK_SUFFIX = new RegExp(
  `\\n{1,2}<!-- ${DISPATCH_STAMP_VERSION} parent=[\\w-]+ tool_use=[\\w-]+ -->$`
);

// A caller that copies a prompt can end it with other whitespace than the generator did.
const TRAILING_WHITESPACE = /[ \t\r\n]+$/;

const SESSION_MARKER = new RegExp(
  `<!-- ${PROMPT_VERSION} sha256=[0-9a-f]{${DIGEST_LENGTH}} -->`,
  "g"
);

/** A checksum for accidental edits, not authentication. Include the blank line in the digest. */
export function markPrompt(text: string, kind: "session" | "task"): string {
  const body = `${text}\n\n`;
  const version = kind === "session" ? PROMPT_VERSION : TASK_VERSION;
  const hash = new Bun.CryptoHasher("sha256").update(body).digest("hex").slice(0, DIGEST_LENGTH);
  return `${body}<!-- ${version} sha256=${hash} -->`;
}

/** Compare the entire regenerated prompt. Never normalize whitespace in the body. */
function isGeneratedSessionPrompt(text: string): boolean {
  const marker = text.lastIndexOf(`\n\n<!-- ${PROMPT_VERSION} sha256=`);
  // The cut falls before a line break, so it cannot split a character.
  // eslint-disable-next-line custom/no-unsafe-string-truncation
  return marker > 0 && markPrompt(text.slice(0, marker), "session") === text;
}

export type SessionPromptMismatch =
  | { kind: "no-marker" }
  | { kind: "text-after-marker" | "body-changed"; textAfterMarker: string };

/**
 * Null when the prompt is the generated one; whitespace after its marker does not count.
 * Otherwise the kind of difference. Only the checksum is at hand, not the generated text, so a
 * change before the marker cannot be located. The last complete marker is taken to be the
 * prompt's own: a prompt that lost its marker but quotes another is reported as changed.
 */
export function findSessionPromptMismatch(prompt: string): SessionPromptMismatch | null {
  const text = prompt.replace(TRAILING_WHITESPACE, "").replace(HOOK_SUFFIX, "");
  if (isGeneratedSessionPrompt(text)) return null;

  const markerEnds = [...text.matchAll(SESSION_MARKER)].map(
    (match) => match.index + match[0].length
  );
  const lastEnd = markerEnds.at(-1);
  if (lastEnd === undefined) return { kind: "no-marker" };

  // Each of these cuts falls right after a marker's `-->`, so it cannot split a character.
  // eslint-disable-next-line custom/no-unsafe-string-truncation
  const intactEnd = markerEnds.find((end) => isGeneratedSessionPrompt(text.slice(0, end)));
  return intactEnd === undefined
    ? { kind: "body-changed", textAfterMarker: text.slice(lastEnd) }
    : { kind: "text-after-marker", textAfterMarker: text.slice(intactEnd) };
}

export function matchesSessionPrompt(prompt: string): boolean {
  return findSessionPromptMismatch(prompt) === null;
}
