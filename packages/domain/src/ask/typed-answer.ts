/**
 * Does an answer the operator typed in a chat count as his answer to an ask?
 *
 * An agent names the chat and some of his words. Minsky looks the words up in
 * the chat's file (`principal-words`) and decides here, from the ask and the
 * lines, whether to record an answer as his. Pure: no file and no database is
 * touched.
 *
 * The quoted words only FIND the message. Everything else is read from the
 * whole message that was found (`typed-words-meaning`): whether it asks
 * something, whether it clearly agrees, which option it names. An excerpt can
 * leave out the "no", the "but" or the question mark of the same sentence.
 *
 * A message with numbered parts ("1. Yes. 2. No.") answers several asks. It is
 * split at its numbers, and only the part tied to this ask is read
 * (`numbered-reply`), by the same rules.
 *
 * A found message proves that he wrote the words, not what he meant. So the
 * message must be newer than the ask and its last change, and the ask as it
 * stood is stored beside his words.
 *
 * Whether the chat had shown him the ask just before is recorded and does not
 * refuse: measured on the chat answers of 2026-12-19 to 2026-12-22, 21 of the
 * 38 whose words were found would have failed that rule, because chats put the
 * question in their own words without naming the ask. The one exception is a
 * message that waited while the chat was busy and went on before it was handed
 * over (a tool call counts too): the chat may then take it for the answer to a question he had not seen, so the ask must have
 * been named in what was shown to him for certain before he typed. When he
 * typed is read from the chat's records (`principal-words/typing-time`), and
 * without it nothing is stored.
 */
import {
  findTypedWords,
  normalizeWords,
  type TypedMessage,
} from "../principal-words/typed-messages";
import { asksNamedIn, namesTheAsk, type NamedAsk } from "./ask-naming";
import { EDIT_HISTORY_METADATA_KEY } from "./edit";
import {
  readNumberedReply,
  splitNumberedReply,
  tieToQuestion,
  type NumberedRefusal,
} from "./numbered-reply";
import {
  ASK_AGAIN,
  bareAnswerOf,
  readTheMessage,
  type MeaningRefusal,
} from "./typed-words-meaning";
import type { Ask, AskOption, InChatAnswer } from "./types";

export interface TypedAnswerRequest {
  /** Id of the chat he typed in. */
  chat: string;
  /** Some of his exact words. They find the message and decide nothing else. */
  quote: string;
  /** The option his message picks; needed when the ask has options. */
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
  | "ask-changed"
  | "typing-time-not-known"
  | "question-not-shown-when-typed"
  | NumberedRefusal
  | MeaningRefusal;

export type TypedAnswerVerdict =
  | { accepted: true; payload: Record<string, string | boolean>; inChat: InChatAnswer }
  | {
      accepted: false;
      refusal: TypedAnswerRefusal;
      why: string;
      searched?: number;
      /**
       * Set when one part of his whole message kept it from being his answer: the part, the
       * message, when he typed it and what the notice says was read. The part may belong to his
       * answer to another ask (`word-of-another-ask`).
       */
      blocked?: { by: string; message: string; at: string; read: string };
    };

const MESSAGE_KEPT = 2000;
const SAID_BEFORE_KEPT = 600;

const refuse = (refusal: TypedAnswerRefusal, why: string, searched?: number) =>
  ({ accepted: false, refusal, why, searched }) as const;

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
 * Check what can be checked without the chat: `option` names one of the ask's
 * options, or is left out for an ask that has none. What his words mean is
 * read later, from the message.
 */
export function checkTheRequest(
  ask: Ask,
  request: TypedAnswerRequest
): { option?: AskOption } | Extract<TypedAnswerVerdict, { accepted: false }> {
  const options = ask.options ?? [];
  if (options.length === 0) {
    return request.option?.trim()
      ? refuse("words-pick-no-option", "This ask has no options, so `option` names nothing.")
      : {};
  }
  const option = pickOption(ask, request.option);
  if (option) return { option };
  const values = options.map((o) => `"${String(o.value)}"`).join(", ");
  return refuse(
    "words-pick-no-option",
    `This ask has options; name the one his message picks in \`option\` (one of ${values}).`
  );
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

/** A text cut to a length around a place in it, and whether it was cut. */
function keep(text: string, length: number, around: number): { kept: string; cut: boolean } {
  if (text.length <= length) return { kept: text, cut: false };
  const from = Math.max(0, Math.min(text.length - length, around - Math.floor(length / 2)));
  return { kept: text.slice(from, from + length), cut: true };
}

/** The part of a numbered reply that answered, and the chat's question it was tied to. */
interface AnsweringPart {
  number: number;
  text: string;
  question: string;
  /** Where the part starts in his message. */
  at: number;
}

function record(
  ask: Ask,
  request: TypedAnswerRequest,
  message: Pick<TypedMessage, "at" | "lineId" | "text" | "saidBefore">,
  option: AskOption | undefined,
  recordedBy: string,
  part?: AnsweringPart
): InChatAnswer {
  const note = request.note?.trim();
  const quote = request.quote.trim();
  // The part of a long message that holds the quoted words is the part to keep.
  const start = normalizeWords(quote)
    .split(" ")
    .slice(0, 4)
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("\\s+");
  const at = Math.max(0, message.text.search(new RegExp(start, "i")));
  // Of a numbered reply, the part that answered this ask is the part to keep.
  const around = part
    ? part.at + Math.floor(part.text.length / 2)
    : at + Math.floor(quote.length / 2);
  const typed = keep(message.text, MESSAGE_KEPT, around);
  const before = message.saidBefore.join("\n\n");
  const said = keep(before, SAID_BEFORE_KEPT, before.length);
  return {
    chat: request.chat,
    at: message.at,
    lineId: message.lineId,
    quote,
    message: typed.kept,
    ...(typed.cut ? { messageCut: true } : {}),
    ...(part
      ? {
          part: {
            number: part.number,
            text: keep(part.text, MESSAGE_KEPT, 0).kept,
            question: keep(part.question, SAID_BEFORE_KEPT, 0).kept,
          },
        }
      : {}),
    recordedBy,
    ...(note ? { note } : {}),
    title: ask.title,
    question: ask.question,
    ...(ask.options?.length
      ? { options: ask.options.map((o) => ({ label: o.label, value: String(o.value) })) }
      : {}),
    ...(option ? { option: String(option.value) } : {}),
    // A part is tied only to a question that names the ask, so it was shown.
    questionShownBefore: part !== undefined || namesTheAsk(ask, message.saidBefore),
    saidBefore: said.kept,
    ...(said.cut ? { saidBeforeCut: true } : {}),
  };
}

/** Checked against a native Desktop receipt and the two original Postgres lines. */
export interface StoredCodexReply {
  chat: string;
  lineId: string;
  questionAt: string;
  questionText: string;
  startedAt: string;
  at: string;
  text: string;
}

/**
 * One complete question with its own link or short id, followed by one whole answer.
 * A prior "yes" in a chat or a quote taken out of a longer reply is never tried instead.
 */
export function judgeCodexReply(
  ask: Ask,
  request: TypedAnswerRequest,
  reply: StoredCodexReply | null,
  recordedBy: string
): TypedAnswerVerdict {
  const checked = checkTheRequest(ask, request);
  if ("accepted" in checked) return checked;
  const uncertain = () =>
    refuse(
      "words-not-found",
      "No verified direct Codex reply to this version of the Ask was found."
    );
  if (
    !reply ||
    !reply.lineId.trim() ||
    reply.chat !== request.chat ||
    !ask.shortId ||
    !ask.question.trim() ||
    !checked.option ||
    !ask.options?.length
  )
    return uncertain();
  const edits = ask.metadata?.[EDIT_HISTORY_METADATA_KEY];
  if (
    edits !== undefined &&
    (!Array.isArray(edits) ||
      edits.some(
        (edit) => typeof edit?.editedAt !== "string" || !Number.isFinite(Date.parse(edit.editedAt))
      ))
  )
    return uncertain();
  const q = Date.parse(reply.questionAt);
  const start = Date.parse(reply.startedAt);
  const at = Date.parse(reply.at);
  if (!(answerableSince(ask).getTime() < q && q < start && start <= at)) return uncertain();
  // Flag names and paths in an authorization can be case-sensitive.
  const shown = reply.questionText.trim();
  const pick = bareAnswerOf(reply.text, ask.options);
  const link = `[${ask.shortId}](minsky://ask/${ask.id})`;
  const expected = [
    `${ask.question} ${link}`,
    `${link} ${ask.question}`,
    `${ask.shortId} ${ask.question}`,
  ];
  if (
    !expected.includes(shown) ||
    /(^|\n)\s*>/.test(reply.questionText) ||
    asksNamedIn(ask.question).length ||
    request.quote.trim() !== reply.text.trim() ||
    // This format shows the question without a numbered list of options.
    !pick ||
    pick === "number" ||
    pick === "place" ||
    reply.text.length > MESSAGE_KEPT
  )
    return uncertain();
  const reading = readTheMessage(ask, checked.option, reply.text);
  if (!reading.ok) return refuse(reading.refusal, reading.why);
  const inChat = record(
    ask,
    request,
    { ...reply, saidBefore: [reply.questionText] },
    checked.option,
    recordedBy
  );
  return { accepted: true, inChat, payload: reading.payload };
}

/**
 * Decide whether the message that holds the quoted words is his answer to this ask.
 *
 * @param files the lines of each file of the named chat, or null when it has none
 * @param recordedBy who is writing the answer down
 * @param lastPartAsk for a reply with numbered parts: the ask its last part answers, when that
 *   is another ask (`askOfTheLastPart`) and it was found
 * @param couldBeMeant for a reply with numbered parts: the asks that are still open
 *   (`hasNumberedParts` says when they are needed); undefined when they could not be read
 */
export function judgeTypedAnswer(
  ask: Ask,
  request: TypedAnswerRequest,
  files: readonly (readonly unknown[])[] | null,
  recordedBy: string,
  lastPartAsk?: Ask,
  couldBeMeant?: readonly NamedAsk[]
): TypedAnswerVerdict {
  const checked = checkTheRequest(ask, request);
  if ("accepted" in checked) return checked;
  if (files === null) {
    return refuse("no-chat-file", "No supported conversation evidence was found for this reply.");
  }
  const search = findTypedWords(files, request.quote, answerableSince(ask));
  if (!search.found) {
    const { searched } = search;
    if (search.why === "too-old") {
      return refuse(
        "words-too-old",
        "He sent these words only before the ask was filed or before its last change, " +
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
      "The words are not in any message a person sent in that chat. Quote him exactly, in whole words.",
      searched
    );
  }
  const { option } = checked;
  // What he answered is what stood on his screen when he typed, so that moment must be known.
  if (!search.message.typingTimeKnown) {
    return refuse(
      "typing-time-not-known",
      "He sent this message while the chat was busy, and it was handed over later. The chat's " +
        "file does not say for certain when he typed it, so what stood on his screen then is " +
        `not known. Nothing is stored. ${ASK_AGAIN}`
    );
  }
  const split = splitNumberedReply(search.message.text);
  if (split.numbered) {
    const { message } = search;
    if (!split.clear) return refuse("reply-split-unclear", split.why);
    // The numbered questions must be what he was shown last. After a message of his own, his
    // numbers may answer something that was asked later, without numbers.
    if (message.numberedBefore.length > 0 && message.numberedSince === 0) {
      return refuse(
        "he-wrote-in-between",
        "He typed another message between the numbered questions and this numbered reply, so " +
          "the reply may answer something that was asked later, without numbers. Nothing is " +
          `stored for any part. ${ASK_AGAIN} (Read: his numbered reply of ${message.at}.)`
      );
    }
    // His numbers are tied to the nearest numbered text, so that one must have been shown to him.
    if (message.numberedBefore.length > 0 && message.numberedShown[0] !== true) {
      return refuse(
        "list-maybe-not-shown",
        "The last text with numbers before his reply is a text of the chat that the record does " +
          "not show as the end of a turn (as beside a tool call), or a line another writer or " +
          "the app put into the chat. Whether it was shown to him is not known, so it is not " +
          "certain which numbered list his reply answers. Nothing is stored " +
          `for any part. ${ASK_AGAIN} (Read: his numbered reply of ${message.at}.)`
      );
    }
    // Nor may anything stand between that text and his reply that he may have been answering.
    if (message.numberedBefore.length > 0 && message.mayAnswerLater) {
      return refuse(
        "later-message-may-be-meant",
        "Between the numbered questions and his numbered reply stands a later message that was " +
          "shown to him, or may have been, and that holds a question or a list. His reply may " +
          `answer that later message. Nothing is stored for any part. ${ASK_AGAIN} (Read: his ` +
          `numbered reply of ${message.at}.)`
      );
    }
    const numbered = readNumberedReply(
      ask,
      option,
      split,
      message.numberedBefore,
      lastPartAsk,
      couldBeMeant
    );
    if (!numbered.ok) {
      const read =
        numbered.part === undefined
          ? `his numbered reply of ${message.at}`
          : `part ${numbered.part} of his numbered reply of ${message.at}, alone`;
      return refuse(numbered.refusal, `${numbered.why} (Read: ${read}.)`);
    }
    const inChat = record(ask, request, message, option, recordedBy, numbered.part);
    // An ask without options keeps the part as its answer, not the whole reply.
    const payload =
      "message" in numbered.payload
        ? { message: inChat.part?.text ?? numbered.part.text }
        : numbered.payload;
    return { accepted: true, payload, inChat };
  }
  const reading = readTheMessage(ask, option, search.message.text);
  if (!reading.ok) {
    const read = `(Read: his whole message of ${search.message.at}, not only the quoted words.)`;
    return {
      ...refuse(reading.refusal, `${reading.why} ${read}`),
      ...(reading.blockedBy === undefined
        ? {}
        : {
            blocked: {
              by: reading.blockedBy,
              message: search.message.text,
              at: search.message.at,
              read,
            },
          }),
    };
  }
  // The chat went on before his message was handed over. Only a question he had surely seen
  // can be meant.
  if (search.message.overtaken && !namesTheAsk(ask, search.message.surelyShown)) {
    return refuse(
      "question-not-shown-when-typed",
      `He typed this message at ${search.message.at}, and the chat went on before it was handed ` +
        "over (a tool call counts too). Nothing that was shown to him for certain before he typed names this ask, so his " +
        `message may answer something else. Nothing is stored. ${ASK_AGAIN}`
    );
  }
  const inChat = record(ask, request, search.message, option, recordedBy);
  // An ask without options keeps his message as its answer, in the length the record keeps.
  const payload = "message" in reading.payload ? { message: inChat.message } : reading.payload;
  return { accepted: true, payload, inChat };
}

/**
 * The other ask that has to be read before a reply with numbered parts can be
 * judged: the one its last part answers, as the id in a link or a short number.
 * Words after the last answer may be meant for every part, and only that ask
 * shows where its answer ends.
 *
 * Undefined when the message has no numbered parts, when this ask is tied to no
 * part or to the last one, and when the last question names no single ask by a
 * link or a short number.
 */
export function askOfTheLastPart(
  ask: Ask,
  request: TypedAnswerRequest,
  files: readonly (readonly unknown[])[] | null,
  couldBeMeant?: readonly NamedAsk[]
): string | undefined {
  if (files === null) return undefined;
  const search = findTypedWords(files, request.quote, answerableSince(ask));
  if (!search.found) return undefined;
  const split = splitNumberedReply(search.message.text);
  if (!split.numbered || !split.clear) return undefined;
  const tie = tieToQuestion(ask, split.parts, search.message.numberedBefore, couldBeMeant);
  if (!tie.ok || tie.part === tie.last) return undefined;
  const named = asksNamedIn(tie.lastQuestion);
  return named.length === 1 ? named[0] : undefined;
}

/**
 * Is the message that holds the quoted words a reply with numbered parts? Then
 * the asks that are still open have to be read before it can be judged: a
 * question names its ask for certain only when none of them could be meant too.
 */
export function hasNumberedParts(
  ask: Ask,
  request: TypedAnswerRequest,
  files: readonly (readonly unknown[])[] | null
): boolean {
  if (files === null) return false;
  const search = findTypedWords(files, request.quote, answerableSince(ask));
  return search.found && splitNumberedReply(search.message.text).numbered;
}
