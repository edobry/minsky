import { DIGEST_LENGTH, DISPATCH_STAMP_VERSION, PROMPT_VERSION } from "./dispatch-stamp";

const TASK_VERSION = "minsky:task-prompt:v1";

// Only the historical record-agent-dispatch suffix may follow a generated prompt.
const HOOK_SUFFIX = new RegExp(
  `\\n{1,2}<!-- ${DISPATCH_STAMP_VERSION} parent=[\\w-]+ tool_use=[\\w-]+ -->$`
);

/** A checksum for accidental edits, not authentication. Include the blank line in the digest. */
export function markPrompt(text: string, kind: "session" | "task"): string {
  const body = `${text}\n\n`;
  const version = kind === "session" ? PROMPT_VERSION : TASK_VERSION;
  const hash = new Bun.CryptoHasher("sha256").update(body).digest("hex").slice(0, DIGEST_LENGTH);
  return `${body}<!-- ${version} sha256=${hash} -->`;
}

/** Compare the entire regenerated prompt. Never normalize whitespace in the body. */
export function matchesSessionPrompt(prompt: string): boolean {
  const original = prompt.replace(HOOK_SUFFIX, "");
  const marker = original.lastIndexOf(`\n\n<!-- ${PROMPT_VERSION} sha256=`);
  return marker > 0 && markPrompt(original.slice(0, marker), "session") === original;
}
