/**
 * Does an answer the operator typed in a chat count as his answer to an ask?
 *
 * An agent names the chat and his exact words. Minsky looks the words up in the
 * chat's file (`principal-words`) and decides here, from the ask and the lines,
 * whether to record them as his. Pure: no file and no database is touched.
 *
 * What a found message proves is that he wrote the words. It does not prove
 * what he meant, so three more things are checked: the message is newer than
 * the ask and its last change, the words are not themselves a question, and a
 * bare "yes" or "proceed" is taken only for an option that is a yes. The ask as
 * it stood is stored beside his words.
 *
 * Whether the chat had shown him the ask just before is recorded and does not
 * refuse: measured on the chat answers of 2026-12-19 to 2026-12-22, 21 of the
 * 38 whose words were found would have failed that rule, because chats put the
 * question in their own words without naming the ask.
 */
import { isApproveShapedToken } from "@minsky/shared/ask-approval";

import {
  findTypedWords,
  normalizeWords,
  type TypedMessage,
} from "../principal-words/typed-messages";
import { endsOnQuestion } from "../request-audit/messages";
import { EDIT_HISTORY_METADATA_KEY } from "./edit";
import type { Ask, AskOption, InChatAnswer } from "./types";

export interface TypedAnswerRequest {
  /** Id of the chat he typed in. */
  chat: string;
  /** His exact words, or a part of them. */
  quote: string;
  /** The option his words pick; needed when the ask has options. */
  option?: string;
  /** What the recorder wants to add. Stored as the recorder's, never as his. */
  note?: string;
}

export type TypedAnswerRefusal =
  | "no-chat-file"
  | "lookup-failed"
  | "words-not-found"
  | "words-by-other-writer"
  | "words-too-old"
  | "words-are-a-question"
  | "words-pick-no-option";

export type TypedAnswerVerdict =
  | { accepted: true; payload: Record<string, string>; inChat: InChatAnswer }
  | { accepted: false; refusal: TypedAnswerRefusal; why: string; searched?: number };

const MESSAGE_KEPT = 2000;
const SAID_BEFORE_KEPT = 600;
/** A title shorter than this is too common a phrase to show that the ask was named. */
const TITLE_LONG_ENOUGH = 12;

const refuse = (refusal: TypedAnswerRefusal, why: string, searched?: number) =>
  ({ accepted: false, refusal, why, searched }) as const;

/** Words that agree without saying to what. */
const AGREEING = new Set(
  (
    "yes yeah yep yup ok okay sure fine alright right proceed continue go ahead do it please " +
    "then approve approved agreed good great sounds thanks and of course lgtm"
  ).split(" ")
);

/** True for an answer like "ok, go ahead": it agrees, and names nothing it agrees to. */
export function onlyAgrees(quote: string): boolean {
  const words = normalizeWords(quote).match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.length > 0 && words.every((word) => AGREEING.has(word));
}

const START_OF_A_YES = /^(yes|approved?|ok|okay|proceed|go ahead|confirm(ed)?|allow|accept)\b/i;

/** Is picking this option the same as saying yes to the question? */
function isAYes(option: AskOption): boolean {
  const value = String(option.value);
  return (
    isApproveShapedToken(value) ||
    START_OF_A_YES.test(value.trim()) ||
    /^yes\b/i.test(option.label.trim())
  );
}

function pickOption(ask: Ask, named: string | undefined): AskOption | undefined {
  const wanted = named?.trim().toLowerCase();
  if (!wanted) return undefined;
  const options = ask.options ?? [];
  return (
    options.find((option) => String(option.value).trim().toLowerCase() === wanted) ??
    options.find((option) => option.label.trim().toLowerCase() === wanted)
  );
}

/**
 * Check what can be checked without the chat: the words are no question and
 * they pick something. Returns the picked option, or a refusal.
 */
export function checkTheWords(
  ask: Ask,
  request: TypedAnswerRequest
): { option?: AskOption } | Extract<TypedAnswerVerdict, { accepted: false }> {
  const quote = request.quote.trim();
  if (endsOnQuestion(quote)) {
    return refuse(
      "words-are-a-question",
      "The words are a question, not an answer. Ask him once more, in one line."
    );
  }
  const options = ask.options ?? [];
  if (options.length === 0) {
    if (request.option?.trim()) {
      return refuse("words-pick-no-option", "This ask has no options, so `option` names nothing.");
    }
    if (onlyAgrees(quote) && ask.kind !== "authorization.approve") {
      return refuse(
        "words-pick-no-option",
        `"${quote}" agrees without saying to what, and this ask is not a yes-or-no approval. ` +
          "Ask him once more, in one line."
      );
    }
    return {};
  }
  const option = pickOption(ask, request.option);
  if (!option) {
    const values = options.map((o) => `"${String(o.value)}"`).join(", ");
    return refuse(
      "words-pick-no-option",
      `This ask has options; name the one his words pick in \`option\` (one of ${values}).`
    );
  }
  if (onlyAgrees(quote) && !isAYes(option)) {
    return refuse(
      "words-pick-no-option",
      `"${quote}" agrees without saying to what, and "${String(option.value)}" is not a yes. ` +
        "His words must pick the option. Ask him once more, in one line."
    );
  }
  return { option };
}

/** The moment after which his message must have been written. */
export function answerableSince(ask: Ask): Date {
  const history = ask.metadata?.[EDIT_HISTORY_METADATA_KEY];
  const edits = (Array.isArray(history) ? history : [])
    .map((note) => Date.parse(String((note as { editedAt?: unknown })?.editedAt)))
    .filter((time) => !Number.isNaN(time));
  // An unreadable creation time gives an invalid date, and the search then finds nothing.
  return new Date(Math.max(Date.parse(ask.createdAt), ...edits));
}

/** Did the chat name this ask in what it had said to him: its number, its id or its title? */
export function namesTheAsk(ask: Ask, saidBefore: readonly string[]): boolean {
  const said = normalizeWords(saidBefore.join("\n"));
  const number = /^ask#(\d+)$/i.exec(ask.shortId ?? "")?.[1];
  if (number && new RegExp(`ask#${number}(?!\\d)`).test(said)) return true;
  if (said.includes(ask.id.toLowerCase())) return true;
  const title = normalizeWords(ask.title);
  return title.length >= TITLE_LONG_ENOUGH && said.includes(title);
}

function record(
  ask: Ask,
  request: TypedAnswerRequest,
  message: TypedMessage,
  option: AskOption | undefined,
  recordedBy: string
): InChatAnswer {
  const note = request.note?.trim();
  return {
    chat: request.chat,
    at: message.at,
    lineId: message.lineId,
    quote: request.quote.trim(),
    message: message.text.slice(0, MESSAGE_KEPT),
    recordedBy,
    ...(note ? { note } : {}),
    title: ask.title,
    question: ask.question,
    ...(ask.options?.length
      ? { options: ask.options.map((o) => ({ label: o.label, value: String(o.value) })) }
      : {}),
    ...(option ? { option: String(option.value) } : {}),
    questionShownBefore: namesTheAsk(ask, message.saidBefore),
    saidBefore: message.saidBefore.join("\n\n").slice(-SAID_BEFORE_KEPT),
  };
}

/**
 * Decide whether the quoted words count as his answer to this ask.
 *
 * @param files the lines of each file of the named chat, or null when it has none
 * @param recordedBy who is writing the answer down
 */
export function judgeTypedAnswer(
  ask: Ask,
  request: TypedAnswerRequest,
  files: readonly (readonly unknown[])[] | null,
  recordedBy: string
): TypedAnswerVerdict {
  const checked = checkTheWords(ask, request);
  if ("accepted" in checked) return checked;
  if (files === null) {
    return refuse(
      "no-chat-file",
      `No Claude chat file was found for chat "${request.chat}". ` +
        "Codex chats and the phone channel are not supported yet."
    );
  }
  const search = findTypedWords(files, request.quote, answerableSince(ask));
  if (!search.found) {
    const { searched } = search;
    if (search.why === "too-old") {
      return refuse(
        "words-too-old",
        "He sent these words before the ask was filed or before its last change, " +
          "so they cannot answer it as it stands.",
        searched
      );
    }
    if (search.why === "other-writer") {
      return refuse(
        "words-by-other-writer",
        `The words stand only in text written by ${search.writer}, not in a message a person sent.`,
        searched
      );
    }
    return refuse(
      "words-not-found",
      "The words are not in any message a person sent in that chat. Quote him exactly.",
      searched
    );
  }
  const { option } = checked;
  const chosen = option ? String(option.value) : undefined;
  return {
    accepted: true,
    // The shape a pick in the Cockpit stores, so every reader of an answer works unchanged.
    payload: chosen ? { option: chosen, chosen } : { message: request.quote.trim() },
    inChat: record(ask, request, search.message, option, recordedBy),
  };
}
