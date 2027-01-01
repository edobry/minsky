/**
 * Who gave an answer to an ask, decided by Minsky instead of the caller (mt#2898).
 *
 * `operator` on an answer is what the merge guard, the ask-permission bridge and
 * a blocking wait read as the operator's own decision. It used to be whatever
 * the caller wrote, and the default. Here it follows from how the answer came in:
 *
 * - **Not from a terminal** (MCP): an agent. Its id is set by the server; without
 *   one, the answer is still not the operator's.
 * - **From a terminal that belongs to an agent client** (Claude Code, Codex): that
 *   agent. Cursor is not told apart, because its variables are also set in a
 *   terminal a person types in.
 * - **From any other terminal**: the operator, or the other name the caller gave.
 *   A weaker name is never raised to `operator`.
 *
 * An agent's answer closes the ask. The chat that filed an ask for the operator
 * is the one that asks him, so its plain answer is refused (mt#6237): most often
 * it holds what he typed there, and closing the ask would take it from him.
 *
 * - **Typed by the operator in a chat** (mt#6084): the caller names the chat and
 *   some of his exact words. Minsky finds the message itself in the chat's file,
 *   among the messages a person sent after the ask and its last change, reads
 *   the whole message, and only when that clearly answers the ask records it as
 *   `operator`, path `chat`, with the proof beside it. In every other case
 *   nothing is recorded and the ask stays open. It never falls back to another
 *   name. Of a message with numbered parts, only the part tied to the ask is
 *   read, and the ask its last part answers is read from the store first.
 *
 * This ends mistaken attribution, not forgery: a program on the operator's
 * machine can clear the variables, use the local Cockpit or write into a
 * chat's file.
 */
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { withStoredCodexReply, type SynchronizeCodex } from "@minsky/domain/ask/stored-codex-reply";
import { resolveCallerActorId } from "@minsky/domain/agent-identity/caller";
import { BLOCKING_WAIT_KEY, EDIT_HISTORY_METADATA_KEY } from "@minsky/domain/ask/edit";
import { respondAndCloseAsk, type AskRepository } from "@minsky/domain/ask/repository";
import { OPEN_ASK_STATES } from "@minsky/domain/ask/state-machine";
import {
  askOfTheLastPart,
  hasNumberedParts,
  checkTheRequest,
  judgeTypedAnswer,
  judgeCodexReply,
  type StoredCodexReply,
  type TypedAnswerRefusal,
  type TypedAnswerRequest,
  type TypedAnswerVerdict,
} from "@minsky/domain/ask/typed-answer";
import type { AnswerPath, Ask } from "@minsky/domain/ask/types";
import {
  asksTheWordsMayAnswer,
  noticeOfAnotherAsk,
  type AskTheWordsMayAnswer,
} from "@minsky/domain/ask/word-of-another-ask";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { chatReader, machineChatFileIo } from "@minsky/domain/principal-words/chat-file";
import { detectAgentHarness } from "@minsky/domain/runtime/harness-detection";
import { log } from "@minsky/shared/logger";
import { z } from "zod";
import { entityToMinskyUri } from "../../../cockpit/web/lib/entity-codec";

export const OPERATOR = "operator";

const CODEX_REPLY_LIMIT =
  "No supported reply was found in a stored Codex conversation or a local Claude chat. ";
const KEEP_ORIGINAL_ASK =
  "Do not retry without `chat` and `quote`, answer as the agent or file another Ask.";

/** The part of the `asks.respond` text that says how an answer typed in a chat is recorded. */
export const TYPED_WORDS_HELP =
  "For Codex Desktop, require current capture of the stored transcript. Show the exact question with its Ask link " +
  "alone, then quote the whole direct composer reply. Only one simple answer to an unchanged " +
  "Ask with options can count. Queued, relayed or unverified input leaves the Ask open. " +
  `Without that evidence, show the original Ask in Cockpit. ${
    KEEP_ORIGINAL_ASK
  } For a Claude reply, pass \`chat\` (its id), \`quote\` (some of his exact ` +
  `words) and, when the ask has options, \`option\`. Minsky finds the message in the chat's ` +
  `file, among those a person sent after the ask, and reads the whole message. If it ` +
  `clearly answers the ask, the answer is recorded as the operator's, with the question ` +
  `and his message side by side, and he need not answer on the ask again. Otherwise ` +
  `(not found, a question, a no or a condition on an approval, a part of the message that ` +
  `is not known, no option named) nothing is recorded, the ask stays open and the result ` +
  `says why. For \`no-chat-file\`, show the operator the Cockpit link in the notice. ` +
  `A reply with numbered parts ("1. Yes. 2. No.") is split at its numbers: record each ask ` +
  `with a call of its own. Only the part whose number is that of the chat's numbered question ` +
  `naming this ask (by a link, its short number or its exact title) is read, alone and by the ` +
  `same rules. If that tie is not certain, or words before the first number or after the last ` +
  `answer may be meant for every part, nothing is recorded. ` +
  `Without \`chat\` and \`quote\`, an agent's answer is recorded under the agent's own id, ` +
  `never as the operator's, and opens no guard; from the chat that filed the ask for the ` +
  `operator it is refused and nothing is recorded. ` +
  `This refusal works only when Minsky stored which chat filed the ask. An ask without that, ` +
  `as one filed in a terminal, is not protected: a plain answer from the filing chat closes ` +
  `it under the agent's id.`;

/** The parameters of `asks.respond` that name an answer typed in a chat. */
export const typedWordsParams = {
  chat: {
    schema: z.string().trim().min(1),
    description:
      "ID of the Claude chat or stored Codex Desktop conversation. Give it with `quote`. Codex requires current capture and a verified direct composer reply.",
    required: false,
  },
  quote: {
    schema: z.string().trim().min(1),
    description:
      "Give the whole Codex reply or some exact words from Claude, in whole words. They only find his " +
      "message, which must be newer than the ask and its last change. Whether it answers the " +
      "ask is read from the whole message, not from this part.",
    required: false,
  },
  option: {
    schema: z.string().trim().min(1),
    description:
      "With `chat` and `quote`: the value of the option his message picks. Needed when the ask " +
      "has options, and refused without those two. On an approval, and for any option whose " +
      "value or label says yes, nothing is left out of his message before it is read: every " +
      "word must be a word of agreement, one of the option's or the title's own words or a " +
      "filler, and a question, an emoji, a symbol, quoted text or a code block in it means " +
      "that nothing is recorded. A declining option takes a bare no when the ask has at most " +
      "two options and one of them declines; on an approval that message, too, must hold " +
      "nothing unknown. Any other option must be named by his message (its label, its number " +
      "or a word only it has).",
    required: false,
  },
};
const UNIDENTIFIED_AGENT = "unknown:caller:unidentified";

export interface AnswerSource {
  responder: string;
  answeredVia: AnswerPath;
}

/** The agent whose shell this process runs in, or `null` in an ordinary terminal. */
export function agentOfThisShell(): string | null {
  const named = resolveCallerActorId();
  if (named) return named;
  if (detectAgentHarness() === "claude-code")
    return "com.anthropic.claude-code:caller:unidentified";
  const codexThread = process.env.CODEX_THREAD_ID?.trim() || process.env.CODEX_SESSION_ID?.trim();
  return codexThread ? `com.openai.codex:conv:${codexThread}` : null;
}

export function resolveAnswerSource(input: {
  /** `CommandExecutionContext.interface`. Anything but `cli` counts as an agent. */
  interface: string | undefined;
  /** Set by the MCP server, which overwrites any value the caller sent. */
  callerActorId?: string;
  /** The name the caller asked for. */
  requested?: string;
  shellAgent?: () => string | null;
}): AnswerSource {
  if (input.interface !== "cli") {
    return { responder: input.callerActorId?.trim() || UNIDENTIFIED_AGENT, answeredVia: "mcp" };
  }
  const agent = (input.shellAgent ?? agentOfThisShell)();
  return { responder: agent ?? (input.requested?.trim() || OPERATOR), answeredVia: "cli" };
}

/** Is it the operator who has to answer? An open ask without a target waits for him too. */
const isForTheOperator = (ask: Ask): boolean =>
  !ask.routingTarget || ask.routingTarget === OPERATOR;

/** What an agent has to know about the answer it just recorded, or `undefined`. */
export function describeAgentAnswer(ask: Ask, source: AnswerSource): string | undefined {
  if (source.responder === OPERATOR || !isForTheOperator(ask)) return undefined;
  return (
    `Recorded as an answer from ${source.responder}, not from the operator. ` +
    "This ask is now closed and the operator can no longer answer it. It opens no guard, and a " +
    "blocking wait on it ends without a decision. Do not file the question again. Read the " +
    "closed ask by its id only to report what happened, do not act on it, and go on with the " +
    "gated work only when the operator confirms separately."
  );
}

/**
 * Typed input for `respondToAsk`.
 *
 * NOT a handler annotation type (mt#2779): the `asks.respond` execute handler
 * derives its params from the map by inference; this type only covers direct
 * programmatic callers of the helper.
 */
// eslint-disable-next-line custom/no-hand-rolled-command-params -- internal-helper input type for direct programmatic callers, not a handler annotation (mt#2779)
export interface RespondToAskParams extends AnswerSource {
  id: string;
  message: string;
}

/**
 * Result shape returned by `respondToAsk`. Always reflects the closed Ask
 * (post `responded → closed` walk) so callers see the final state, not the
 * intermediate `responded`.
 */
export type RespondToAskResult = {
  ask: Ask;
  /** Set when an agent answered: whose answer was recorded, and what it does not do. */
  notice?: string;
  /** `false` when this attempt recorded nothing. Another reply may already have closed the Ask. */
  recorded?: false;
  /** Why nothing was recorded. */
  refusal?: TypedAnswerRefusal | "asker-answers-itself";
  /** The part of his whole message that kept it from being recorded, when one part did. */
  blockedBy?: string;
  /**
   * The other open asks of the chat that part may belong to, when his message holds a word of
   * their options. The notice then gives the one question to put to him for all of them.
   */
  mayAnswer?: { id: string; shortId?: string; title: string; word: string }[];
};

/**
 * Validate inputs to `respondToAsk`. Mirrors the zod schema on the
 * `asks.respond` shared command. The schema applies trim() at the surface;
 * this helper applies the same enforcement so direct programmatic callers
 * see the same validation behavior.
 */
function validateRespondParams(params: RespondToAskParams): void {
  if (!params.id || params.id.trim() === "") {
    throw new Error("asks.respond: id is required and must not be empty");
  }
  if (!params.message || params.message.trim() === "") {
    throw new Error("asks.respond: message is required and must not be empty");
  }
  if (params.responder.trim() === "") {
    throw new Error("asks.respond: responder must not be empty");
  }
}

/**
 * Record an answer to a suspended Ask, under the name and path the calling surface decided.
 *
 * Walks the persisted Ask atomically from `"suspended"` to `"closed"` via
 * `repo.respondAndClose`, recording the operator's message as the response
 * payload and `attentionCost` on the closed row (per the `Ask.response`
 * contract in `types.ts` — "`attentionCost` is filled on close").
 *
 * Atomicity (concurrency safety): the underlying `respondAndClose` uses
 * optimistic-concurrency in the Drizzle backend (`WHERE state = 'suspended'`),
 * so a concurrent cancel/expire/close between read and write surfaces a
 * `ConcurrentTransitionError` rather than leaving the Ask stuck in a
 * partially-updated state. The Fake backend mirrors the same precondition.
 *
 * Pre-conditions (validated up front; throw clear errors on violation):
 *   - `params.id` is a non-empty string.
 *   - `params.message` is a non-empty (post-trim) string.
 *   - Ask exists (`repo.getById` returns non-null).
 *   - Ask is in `"suspended"` state. Earlier states (detected/classified/routed)
 *     mean no transport has dispatched yet; terminal states
 *     (closed/cancelled/expired) cannot be responded to.
 *
 * Note: at v1, `routingTarget === "operator"` is NOT enforced. The router
 * (`policyFirstRoute`) does not persist `routingTarget`, so the persisted
 * row keeps `routingTarget = undefined`. By elimination at v1, every Ask
 * that legitimately reaches `"suspended"` is operator-bound. When a non-
 * operator transport starts using `"suspended"`, re-introduce a gate here.
 *
 * Per mt#454 slim research output (Q3): v1 verb set is `list` + `respond`
 * only. `claim` / `release` / `close` / `reopen` are deferred to mt#454-impl.
 */
export async function respondToAsk(
  repo: AskRepository,
  params: RespondToAskParams
): Promise<RespondToAskResult> {
  validateRespondParams(params);

  // Trim before constructing the payload so direct programmatic callers
  // see the same normalized message that CLI/MCP callers do (the schema
  // applies trim() at the surface).
  const message = params.message.trim();

  // Delegates the suspended-state precondition check, responder trimming,
  // and ConcurrentTransitionError handling to the shared domain function
  // (mt#2615) — this surface's only job is to shape the plain-message
  // payload and the fixed inbox/CLI attentionCost.
  const { ask } = await respondAndCloseAsk(repo, {
    id: params.id,
    responder: params.responder,
    answeredVia: params.answeredVia,
    payload: { message },
    attentionCost: {
      // The operator responded via the inbox/CLI surface. The original
      // transport is preserved on the Ask record; the attentionCost.transport
      // here records the surface that *resolved* it.
      transport: "inbox",
      resolvedIn: "inbox",
      // operatorCost is intentionally absent at v1 — deferred to mt#454-impl
      // along with claim/release semantics.
    },
  });

  return { ask };
}

/**
 * Record a plain answer, without `chat` and `quote`, that came in over a command.
 *
 * Refused, with nothing stored, when the chat that filed an ask for the operator
 * answers it itself. The refusal names the fields that record his typed answer:
 * a client that connected before they existed does not show them (mt#6237).
 */
export async function respondAsCaller(
  repo: AskRepository,
  params: RespondToAskParams
): Promise<RespondToAskResult> {
  const ask = await repo.getById(params.id);
  const asksHimself =
    ask?.state === "suspended" &&
    params.responder !== OPERATOR &&
    ask.filedByAgentId === params.responder &&
    isForTheOperator(ask);
  if (!asksHimself) return respondToAsk(repo, params);
  return {
    ask,
    recorded: false,
    refusal: "asker-answers-itself",
    notice:
      "Nothing was recorded and the ask is still open. This chat filed the ask for the " +
      "operator, so it cannot answer it itself. If he typed his answer in a chat, call again " +
      "with `chat` (the id of that chat), `quote` (some of his exact words) and, when the ask " +
      "has options, `option`. The server takes these fields also when your list of this tool's " +
      "fields does not show them. To withdraw the ask, use asks_cancel.",
  };
}

/** What the lookup of typed words needs from outside. Injected, so a test reads no real chat. */
export interface TypedAnswerDeps {
  /** The transcript store alone can supply Codex evidence. Null means that it declined. */
  codex?: StoredCodexReply | null;
  /** The lines of each file of a chat, or null when it has none. May throw. */
  readChat(chat: string): readonly (readonly unknown[])[] | null;
  sleep(ms: number): Promise<void>;
  /** How long to keep looking for a message that is not in the file yet. */
  waitMs?: number;
  everyMs?: number;
}

/**
 * A typed message reaches the chat's file within 36 s at the longest (81
 * messages measured on 2026-12-22, median 24 ms), so the file is read again
 * for a little longer than that before the words count as not found.
 */
const LOOK_FOR_MS = 40_000;
const LOOK_EVERY_MS = 2_000;

/**
 * The real files of this machine. Made once for each answer: it keeps what it
 * has read of a chat's file, and a later look reads only what was added.
 */
export const machineTypedAnswerDeps = (): TypedAnswerDeps => {
  const io = machineChatFileIo();
  const readers = new Map<string, () => unknown[][] | null>();
  return {
    readChat: (chat) => {
      const reader = readers.get(chat) ?? chatReader(chat, io);
      readers.set(chat, reader);
      return reader();
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
};

/**
 * A refusal that can turn into a find when the file is read again a moment
 * later. `words-too-old` is one of them: that he typed the same words once
 * before says nothing about the message that is still on its way.
 */
const MAY_STILL_ARRIVE: readonly TypedAnswerRefusal[] = [
  "words-not-found",
  "words-by-other-writer",
  "words-too-old",
];

/**
 * Sort out `chat`, `quote` and `option` before anything is read or stored.
 * Returns true for an answer typed in a chat, false for a plain one.
 *
 * @throws for a half-given pair, and for `option` on a plain answer: it would
 *   be dropped, and the ask closed under the agent's own name.
 */
export function refuseStrayTypedParams(params: {
  message?: string;
  chat?: string;
  quote?: string;
  option?: string;
}): boolean {
  const chat = params.chat?.trim();
  const quote = params.quote?.trim();
  if (chat && quote) return true;
  if (chat || quote) {
    throw new Error("asks.respond: `chat` and `quote` must be given together and not be empty");
  }
  if (params.option !== undefined) {
    throw new Error(
      "asks.respond: `option` is only read with `chat` and `quote`. Nothing was recorded. " +
        "For an answer the operator typed in a chat, give all three."
    );
  }
  if (!params.message?.trim()) {
    throw new Error("asks.respond: give `message`, or `chat` and `quote`");
  }
  return false;
}

/** What his answer was judged against. An ask that differs in any of it is another question. */
const asItStood = (ask: Ask): string =>
  JSON.stringify([
    ask.id,
    ask.projectId,
    ask.parentTaskId,
    ask.parentSessionId,
    ask.contextRefs ?? null,
    ask.filedByAgentId,
    ask.routingTarget,
    ask.metadata?.[BLOCKING_WAIT_KEY] ?? null,
    ask.state,
    ask.kind,
    ask.title,
    ask.question,
    ask.options ?? null,
    ask.createdAt,
    ask.metadata?.[EDIT_HISTORY_METADATA_KEY] ?? null,
  ]);

/**
 * Every ask that still waits, for any target and in any project. One query for each state an
 * ask can rest in before its end: their number is fixed, whatever the number of asks.
 */
async function openAsks(repo: AskRepository): Promise<Ask[]> {
  const byState = await Promise.all(OPEN_ASK_STATES.map((state) => repo.listByState(state)));
  return byState.flat();
}

async function lookUp(
  repo: AskRepository,
  ask: Ask,
  request: TypedAnswerRequest,
  recordedBy: string,
  deps: TypedAnswerDeps
): Promise<TypedAnswerVerdict> {
  try {
    const files = deps.readChat(request.chat);
    // No part of a numbered reply is stored before its last part is read against the ask that
    // part answers: words after the last answer may be meant for every part.
    // A numbered question names its ask for certain only when no other open ask could be meant.
    const others = hasNumberedParts(ask, request, files) ? await openAsks(repo) : undefined;
    const last = askOfTheLastPart(ask, request, files, others);
    const lastPartAsk = last === undefined ? null : await repo.getById(last);
    return judgeTypedAnswer(ask, request, files, recordedBy, lastPartAsk ?? undefined, others);
  } catch (err) {
    // Whatever went wrong, the answer is not recorded: a failed lookup proves nothing.
    const message = err instanceof Error ? err.message : String(err);
    return { accepted: false, refusal: "lookup-failed", why: `The lookup failed: ${message}` };
  }
}

type Refused = Extract<TypedAnswerVerdict, { accepted: false }>;

/**
 * The other asks of the chat that the part in the way of a refused answer may belong to.
 *
 * Asked only after the refusal stands, with one query, and it changes nothing but the words of
 * the notice. When the asks cannot be read, none are named and the plain refusal is returned.
 */
async function otherAsksMeant(
  repo: AskRepository,
  ask: Ask,
  chat: string,
  blocked: NonNullable<Refused["blocked"]>
): Promise<AskTheWordsMayAnswer[]> {
  try {
    const waiting = await repo.listByState("suspended");
    return asksTheWordsMayAnswer(ask, blocked.message, chat, waiting, blocked.at);
  } catch (err) {
    log.warn("asks.respond: the chat's other open asks could not be read", {
      askId: ask.id,
      error: getLoggableErrorSummary(err),
    });
    return [];
  }
}

type RecordedWords = TypedAnswerRequest & { id: string; recordedBy: string };

/** An existing Codex row can never fall back to another source for its answer. */
export function respondFromStoredCodex(
  db: PostgresJsDatabase,
  params: RecordedWords,
  synchronize?: SynchronizeCodex
) {
  return withStoredCodexReply(
    db,
    params.chat.trim(),
    params.id,
    (repo, codex) =>
      respondWithTypedWords(repo, params, { codex, readChat: () => null, sleep: async () => {} }),
    synchronize
  );
}

export type ChatLookup = Pick<TypedAnswerDeps, "readChat" | "sleep">;

export async function respondFromTranscript(
  repo: AskRepository,
  params: RecordedWords,
  db: PostgresJsDatabase | null,
  synchronize?: SynchronizeCodex,
  lookup?: ChatLookup
) {
  const stored = db ? await respondFromStoredCodex(db, params, synchronize) : null;
  if (stored) return stored;
  // File readers supply only the transcript and clock. The store owns Codex evidence.
  const deps = lookup
    ? { readChat: lookup.readChat, sleep: lookup.sleep }
    : machineTypedAnswerDeps();
  return respondWithTypedWords(repo, params, deps);
}

/**
 * Re-read the Ask after an awaited lookup so a closed, edited, or unreadable
 * Ask is never reported as still open or prompted again (mt#6916).
 */
async function reconcileAfterLookup(
  repo: AskRepository,
  ask: Ask,
  original: string
): Promise<RespondToAskResult | null> {
  let current: Ask | null;
  try {
    current = await repo.getById(ask.id);
  } catch (err) {
    log.warn("asks.respond: could not re-read Ask after typed lookup", {
      askId: ask.id,
      error: getLoggableErrorSummary(err),
    });
    return {
      ask,
      recorded: false,
      refusal: "ask-changed",
      notice:
        "Nothing was recorded. Current Ask state could not be verified after lookup. " +
        "Do not treat it as open, prompt again, or act on this reply.",
    };
  }
  if (!current || current.id !== ask.id) {
    return {
      ask,
      recorded: false,
      refusal: "ask-changed",
      notice:
        "Nothing was recorded. The original Ask could not be verified after lookup. " +
        "Do not treat it as open, prompt again, or act on this reply.",
    };
  }
  if (current.state !== "suspended") {
    return {
      ask: current,
      recorded: false,
      refusal: "ask-changed",
      notice:
        `Nothing was recorded. The Ask is already in "${current.state}" state. ` +
        "Do not prompt again, overwrite the recorded outcome, or act on this late reply.",
    };
  }
  if (asItStood(current) !== original) {
    return {
      ask: current,
      recorded: false,
      refusal: "ask-changed",
      notice:
        "Nothing was recorded. The Ask changed while Minsky looked up the reply. " +
        "Do not prompt again or act on these words. Check the original Ask by ID.",
    };
  }
  return null;
}

/**
 * Record an answer the operator typed in a chat, if Minsky finds his words there.
 *
 * Found: the ask is closed with `responder: "operator"`, `answeredVia: "chat"`,
 * a picked option as payload and the proof in `inChat`. Not found, or the
 * lookup failed: the ask is left exactly as it was and the result says why.
 */
export async function respondWithTypedWords(
  repo: AskRepository,
  params: RecordedWords,
  deps: TypedAnswerDeps
): Promise<RespondToAskResult> {
  refuseStrayTypedParams(params);
  const ask = await repo.getById(params.id);
  if (!ask) throw new Error(`asks.respond: Ask not found: ${params.id}`);
  if (ask.state !== "suspended") {
    throw new Error(
      `asks.respond: Ask is in "${ask.state}" state — only "suspended" Asks can be responded to.`
    );
  }
  // Capture the original values before any lookup, even if a repository reuses the object.
  const original = asItStood(ask);
  const recheck = () => reconcileAfterLookup(repo, ask, original);
  const request = { ...params, chat: params.chat.trim() };
  const open = (verdict: Refused, others: AskTheWordsMayAnswer[] = []): RespondToAskResult => {
    if (verdict.refusal === "no-chat-file" || deps.codex !== undefined) {
      // The missing file does not identify the client. Link only the stored Ask.
      const link = entityToMinskyUri("ask", ask.id);
      return {
        ask,
        recorded: false,
        refusal: verdict.refusal,
        notice: `Nothing was recorded and the ask is still open. ${
          deps.codex !== undefined ? `${verdict.why} ` : CODEX_REPLY_LIMIT
        }Please have the operator answer [${ask.shortId ?? "the original Ask"}](${link}) in Cockpit. ${
          KEEP_ORIGINAL_ASK
        }`,
      };
    }
    const { blocked } = verdict;
    // The refusal stands either way. With another ask in question, only its reason is worded anew.
    const why =
      blocked && others.length > 0
        ? `${noticeOfAnotherAsk(ask, blocked.by, others)}\n${blocked.read}`
        : verdict.why;
    return {
      ask,
      recorded: false,
      refusal: verdict.refusal,
      ...(blocked ? { blockedBy: blocked.by } : {}),
      ...(others.length > 0
        ? {
            mayAnswer: others.map((other) => ({
              id: other.ask.id,
              ...(other.ask.shortId ? { shortId: other.ask.shortId } : {}),
              title: other.ask.title,
              word: other.word,
            })),
          }
        : {}),
      notice: `Nothing was recorded and the ask is still open. ${why}${
        verdict.searched === undefined
          ? ""
          : ` Searched: ${verdict.searched} message(s) a person sent in chat ${request.chat}.`
      }`,
    };
  };

  const early = checkTheRequest(ask, request);
  if ("accepted" in early) return open(early);

  const everyMs = deps.everyMs ?? LOOK_EVERY_MS;
  let waited = 0;
  let verdict: TypedAnswerVerdict;
  if (deps.codex !== undefined) {
    verdict = judgeCodexReply(ask, request, deps.codex, params.recordedBy);
  } else {
    verdict = await lookUp(repo, ask, request, params.recordedBy, deps);
    const changed = await recheck();
    if (changed) return changed;
    while (
      !verdict.accepted &&
      MAY_STILL_ARRIVE.includes(verdict.refusal) &&
      waited < (deps.waitMs ?? LOOK_FOR_MS)
    ) {
      await deps.sleep(everyMs);
      waited += everyMs;
      verdict = await lookUp(repo, ask, request, params.recordedBy, deps);
      const changedDuringWait = await recheck();
      if (changedDuringWait) return changedDuringWait;
    }
  }
  if (!verdict.accepted) {
    const { blocked } = verdict;
    const others = blocked ? await otherAsksMeant(repo, ask, request.chat, blocked) : [];
    if (blocked || deps.codex !== undefined) {
      const changed = await recheck();
      if (changed) return changed;
    }
    return open(verdict, others);
  }

  if (deps.codex !== undefined) {
    const changed = await recheck();
    if (changed) return changed;
  }

  const { ask: closed } = await respondAndCloseAsk(repo, {
    id: params.id,
    responder: OPERATOR,
    answeredVia: "chat",
    inChat: verdict.inChat,
    payload: verdict.payload,
    attentionCost: { transport: "inbox", resolvedIn: "inbox" },
  });
  const shown = verdict.inChat.questionShownBefore
    ? ""
    : ' Marked "question not shown just before": the chat had not named this ask to him ' +
      "in its last replies.";
  const { part } = verdict.inChat;
  const asPart = part ? `, as part ${part.number} of his numbered reply` : "";
  return {
    ask: closed,
    notice:
      `Counted as the operator's answer, given in chat ${request.chat} at ${verdict.inChat.at}${asPart}. ` +
      `It covers the question as it stood and nothing mentioned beside it.${shown}`,
  };
}
