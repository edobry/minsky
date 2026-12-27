/**
 * The writer's instructions and call arguments for `principal.compose`, as tested (mt#6120).
 *
 * The principal compared four ways of writing a closing message on real work and picked this one
 * in every case: an agent fills in a sheet of facts, and a writer that did not do the work and
 * sees only the sheet writes the message. What was compared is this text with these arguments.
 * A change to either is a different writer, and nobody has compared that one.
 * `compose-message.test.ts` pins both, so a change has to be made on purpose there too.
 */

/** The model the comparison ran on. */
export const COMPOSE_MODEL = "claude-opus-5-6";

const WRITER_ROLE =
  "You write the message Eugene gets at the end of a piece of work. You did not do the work. " +
  "You get a sheet with the facts from the agent that did it, and the last messages between " +
  "the two.";

const WRITER_RULES = [
  "Eugene runs the product and reads on a phone, between other things. They did not watch the " +
    "work. Write to them directly.",
  "- Start with the answer to what they last asked or wanted, then what is true now.",
  "- Name each decision that was made for them during the work, with its reason in the same " +
    "sentence. Leave out decisions that change nothing for them.",
  "- If something is needed from them: the whole question, why now, the choices, and a " +
    "recommendation.",
  "- Say what went wrong or is not checked.",
  "- Explain a word they may not know in a few words, or use an everyday one. No names an " +
    "agent invented, no history of the work, no list of what was tried.",
  "- Only facts from what you were given. If something is uncertain there, it is uncertain here.",
  "- As short as that allows. Plain Markdown.",
  "Answer only with the message.",
].join("\n");

/** The whole system prompt of the writer. */
export const COMPOSE_WRITER_SYSTEM_PROMPT = `${WRITER_ROLE}\n\n${WRITER_RULES}`;

/**
 * The six parts of the sheet, in the wording the agents in the comparison were given. The key is
 * the tool's parameter name.
 */
export const COMPOSE_SHEET_PARTS = [
  { key: "asked", heading: "What Eugene last asked or wanted, in their words." },
  { key: "trueNow", heading: "What is true now (facts, with numbers and links that matter)." },
  {
    key: "decisions",
    heading: "Decisions made for Eugene, each with its reason, and what else was possible.",
  },
  { key: "needed", heading: "What is needed from Eugene, with choices." },
  { key: "problems", heading: "What went wrong, what is not checked, what is still open." },
  { key: "words", heading: "Words Eugene may not know, each with a plain explanation." },
] as const;

export type ComposeSheetKey = (typeof COMPOSE_SHEET_PARTS)[number]["key"];

/** What the agent sends: one text per part of the sheet. */
export type ComposeSheet = Record<ComposeSheetKey, string>;

/** How much of the last messages the writer saw in the comparison, in characters. */
export const COMPOSE_LAST_MESSAGES_LIMIT = 6000;

/**
 * Arguments of the writer's run. No built-in tools, no MCP servers, no skills or commands, no
 * settings (and so no hooks), and no saved transcript.
 */
export function buildComposeArgv(): string[] {
  return [
    "-p",
    "--model",
    COMPOSE_MODEL,
    "--system-prompt",
    COMPOSE_WRITER_SYSTEM_PROMPT,
    "--tools",
    "",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--setting-sources",
    "",
    "--no-session-persistence",
    "--output-format",
    "json",
  ];
}

/** What the writer reads: the last messages, then the sheet. */
export function buildComposeInput(sheet: ComposeSheet, lastMessages: string): string {
  const parts = COMPOSE_SHEET_PARTS.map(
    ({ key, heading }, index) => `${index + 1}. ${heading}\n${sheet[key].trim()}`
  );
  const last = lastMessages.trim().slice(-COMPOSE_LAST_MESSAGES_LIMIT);
  return `--- the last messages ---\n${last}\n\n--- the sheet ---\n${parts.join("\n\n")}`;
}
