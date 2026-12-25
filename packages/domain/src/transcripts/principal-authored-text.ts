/**
 * The part of a user-role message the principal wrote.
 *
 * `user-line-origin.ts` decides whether a LINE is his. This cuts the harness's
 * own text out of a line that is: reminder blocks, hand-backs and the app's
 * canned sentences travel inside the recorded message.
 */
import { stripHarnessMarkup } from "./text-snippet";

/**
 * A reminder block. Matched here rather than left to `stripHarnessMarkup`
 * because the harness sometimes repeats the block's id on the CLOSING tag
 * (`</system-reminder id="...">`), which a bare closing-tag match misses —
 * leaving a whole subagent report in the text as if the principal had typed it.
 */
const REMINDER_BLOCK = /<system-reminder(?:\s[^>]*)?>[\s\S]*?<\/system-reminder(?:\s[^>]*)?>/gi;

const AGENT_MESSAGE_BLOCK = /<agent-message(?:\s[^>]*)?>[\s\S]*?<\/agent-message>/gi;

/** A skill's instructions loaded into a user-role line; they run to the end of the text. */
const SKILL_BODY_TAIL =
  /(?:\(Re-invocation of \/[^)]*\)\s*)?Base directory for this skill:[\s\S]*$/;

/** Marker tags with no body, which the harness puts ahead of text it wrote. */
const LEADING_MARKER_TAGS = /^\s*(?:<[a-z][\w-]*\s*\/>\s*)+/i;

/**
 * Sentences and notes the app writes into a prompt, or in place of one: the
 * frame around a message sent mid-turn, the canned resume after an error or a
 * usage-limit reset, and bracketed usage-limit notes.
 */
const HARNESS_WRITTEN_FRAGMENTS: readonly RegExp[] = [
  /The user sent a new message while you were working:/g,
  /This is how Claude Code surfaces messages the user sends mid-turn[\s\S]*?(?=\n\s*\n|$)/g,
  /Something went wrong while you were working\.\s*Please continue from where you left off\./g,
  /I hit my usage limit while you were working, but it has reset now\.\s*Please continue from where you left off\./g,
  /\[(?:Usage limit reached|Earlier usage-limit notes)[^\]]*\]/g,
];

/**
 * Openers of user-role transcript lines the harness wrote in full: a compaction
 * summary, a subagent hand-back delivered outside a reminder block, a
 * background-task notice. None is the principal speaking, and the first two
 * routinely QUOTE earlier corrections, which is the worst text to judge.
 */
const HARNESS_AUTHORED_OPENERS: readonly string[] = [
  "This session is being continued from a previous conversation",
  "The summarized conversation included",
  "Another Claude session sent a message",
  "[SYSTEM NOTIFICATION",
  "<side-sessions-event",
];

/**
 * The part of a user-role message the principal wrote, or "" when he wrote none
 * of it.
 *
 * A recorded user message carries more than the prompt: instruction files and
 * hook advisories ride along in reminder blocks, subagent reports and skill
 * bodies arrive as user-role lines, and the app writes its own sentences into
 * the prompt. Measured over 200 real prompts before this existed, 28 of 30
 * user-correction nominations sat inside such text, and both confirmed fires
 * were a Stop hook's own advisory — a guard correcting the agent, read as the
 * user doing so.
 *
 * The shapes above are a hand-kept list of what the harness was observed to
 * write, not a parser, and the harness will add shapes this does not know.
 *
 * A typed slash command and a `!` command are harness markup too and go with
 * it; a caller that needs them reads them first (`request-audit/messages.ts`).
 */
export function principalAuthoredText(userText: string): string {
  let text = stripHarnessMarkup(userText.replace(REMINDER_BLOCK, " "))
    .replace(AGENT_MESSAGE_BLOCK, " ")
    .replace(SKILL_BODY_TAIL, " ");
  for (const fragment of HARNESS_WRITTEN_FRAGMENTS) text = text.replace(fragment, " ");
  text = text.replace(LEADING_MARKER_TAGS, "").trim();
  if (HARNESS_AUTHORED_OPENERS.some((opener) => text.startsWith(opener))) return "";
  return text;
}
