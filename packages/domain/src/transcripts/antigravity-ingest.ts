/**
 * Supplied full histories only. App and CLI share one harness and replay rules.
 * No file discovery or automatic capture. See antigravity-steps for observed fields
 * versus supplied conventions. Pass a trusted set of full-step keys separately on
 * every call; a record cannot authorize its own attribution. A stored line is known by the key of
 * its raw step and is never projected again.
 *
 * Only string user and planner prose enters turn search. Calls have Claude Code's names and
 * fields, so that one search finds a tool in both. A result whose step number names its call
 * becomes an ordinary tool_result with a stated outcome, or none while the call runs. Any other
 * result stays a line of its own, where nothing can read a missing error as success. Every field
 * of a step is on its line. Missing or invalid times, unsafe keys and malformed batches fail
 * before storage. PostgreSQL NULs are replaced.
 */
import { and, eq, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { z } from "zod";
import type { ConversationId } from "../ids";
import { sanitizeForPostgresDeep } from "../storage/postgres-text-safety";
import { agentTranscriptsTable as chats } from "../storage/schemas/agent-transcripts-schema";
import { transcriptLinesTable as captured } from "../storage/schemas/transcript-lines-schema";
import {
  callsOfResults,
  readAntigravitySteps,
  type AntigravityCall,
  type AntigravityStep,
} from "./antigravity-steps";
import { argumentsLeft, recordedCall, recordedPrompt, recordedResult } from "./antigravity-tools";
import { scrubText } from "./credential-scrubber";
import { lockChat, referencesForAppend } from "./stored-transcript";
import { readField } from "./transcript-line-fields";
import { writeCapturedLines } from "./transcript-line-capture";
import {
  ANTIGRAVITY_HARNESS,
  ConversationHarnessConflict,
  type RawTurnLine,
} from "./transcript-source";
import { WORKER_CONVERSATION_PREFIX } from "./turn-extractor";
import { classifyWriteOutcome, writeStoredTurns } from "./turn-writer";

const timestampSchema = z.string().datetime({ offset: true });

// Keep field context through arrays. Some detectors recognize an otherwise
// ordinary identifier only beside its header or environment variable name.
function scrubFields(value: unknown, field = ""): unknown {
  if (typeof value === "string") {
    const clean = scrubText(value).text;
    const prefix = `${field}: `;
    const contextual = scrubText(prefix + clean).text;
    if (!contextual.startsWith(prefix)) throw new Error("Unsafe Antigravity object key");
    return contextual.slice(prefix.length);
  }
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((child) => scrubFields(child, field));
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => {
      // Renaming a key could merge unrelated inputs.
      if (key === "__proto__" || key.includes("\u0000") || scrubText(key).redactions.length)
        throw new Error("Unsafe Antigravity object key");
      return [key, scrubFields(child, key)];
    })
  );
}

/** Stands in for the ID that the files do not have. */
const callId = (step: string, index: number) => `${step.slice(0, 16)}_${index}`;

/** The call in Claude Code's names. What the translation left out or changed stands beside it. */
function toolUse(step: AntigravityStep, call: AntigravityCall, index: number) {
  const { name, input: args, fields, ...rest } = call;
  const block = {
    type: "tool_use",
    id: callId(step.key, index),
    ...rest,
    ...(fields ? { fields } : {}),
  };
  // Arguments of another form are stored as they came.
  if (args === null || typeof args !== "object" || Array.isArray(args))
    return { ...block, name, ...(Object.hasOwn(call, "input") ? { input: args } : {}) };
  const known = recordedCall(name, args);
  if (known.name === name) return { ...block, ...known };
  return { ...block, ...known, antigravity: { name, args: argumentsLeft(name, args, known) } };
}

interface AnsweredCall {
  id: string;
  name?: string;
}

function lineOf(
  step: AntigravityStep,
  answers?: AnsweredCall,
  trustedHumanKeys?: ReadonlySet<string>
): RawTurnLine & { timestamp: string } {
  const { key, createdAt, origin, role, calls, content, ...metadata } = step;
  if (
    !createdAt ||
    !timestampSchema.safeParse(createdAt).success ||
    !Number.isFinite(Date.parse(createdAt))
  )
    throw new Error("Invalid Antigravity timestamp");
  // A record cannot name its own author. The caller's keys can, unless it names another one.
  const isOpen = origin === "human" || origin === "unknown";
  const kind =
    isOpen && role === "user" ? (trustedHumanKeys?.has(key) ? "human" : "unknown") : origin;
  const isText = typeof content === "string";
  const isAnswer = role === "tool" && answers !== undefined && isText;
  const hasMessage = role === "assistant" || role === "user" || isAnswer;

  const { prompt, around } = role === "user" && isText ? recordedPrompt(content) : NO_PROMPT;
  const { result, times, failed } = isAnswer
    ? recordedResult(content, step.status, answers.name)
    : NO_RESULT;
  const message =
    role === "user"
      ? { content: isText ? [{ type: "text", text: prompt }] : [] }
      : role === "assistant"
        ? {
            // A reader key preserves adjacent planner boundaries. It is not a tool ID.
            id: key,
            content: [
              ...(isText ? [{ type: "text", text: content }] : []),
              ...calls.map((call, index) => toolUse(step, call, index)),
            ],
          }
        : {
            content: [
              {
                type: "tool_result",
                tool_use_id: answers?.id,
                content: result,
                // A call that still runs has no outcome yet, and a missing one must not look good.
                ...(step.status === "RUNNING" ? {} : { is_error: failed }),
              },
            ],
          };
  const line = {
    type: isAnswer ? "user" : role === "tool" ? "antigravity_result" : role,
    timestamp: createdAt,
    uuid: key,
    harness: ANTIGRAVITY_HARNESS,
    origin: { kind },
    antigravity: {
      ...metadata,
      ...(hasMessage && isText ? {} : { content }),
      ...(around ? { around } : {}),
      ...(times ? { times } : {}),
      ...(role !== "assistant" && calls.length ? { calls } : {}),
    },
    ...(hasMessage ? { message } : {}),
  };
  const { value } = sanitizeForPostgresDeep(scrubFields(line));
  // Drop undefined fields exactly as JSONB does before comparing a replay.
  return JSON.parse(JSON.stringify(value));
}
const NO_PROMPT = { prompt: "", around: "" };
const NO_RESULT = { result: "", times: "", failed: false };

export function projectAntigravityConversation(
  conversationId: string,
  records: Iterable<unknown>,
  trustedHumanKeys?: ReadonlySet<string>
) {
  if (
    typeof conversationId !== "string" ||
    !/^[a-zA-Z0-9_-]+$/.test(conversationId) ||
    conversationId.startsWith(WORKER_CONVERSATION_PREFIX) ||
    scrubText(conversationId).redactions.length
  )
    throw new Error("Invalid Antigravity conversation identity");
  const { steps, diagnostics } = readAntigravitySteps(conversationId, records);
  if (diagnostics.malformed) throw new Error("Antigravity batch contains malformed records");
  const byKey = new Map(steps.map((step) => [step.key, step]));
  const ties = callsOfResults(steps);
  return steps.map((step) => {
    const tie = ties.get(step.key);
    const call = tie && byKey.get(tie.callStep)?.calls[tie.callIndex];
    const answers = tie && {
      id: call?.id ?? callId(tie.callStep, tie.callIndex),
      name: call?.name,
    };
    return lineOf(step, answers, trustedHumanKeys);
  });
}

function modelOf(line: RawTurnLine): string | undefined {
  const model = readField(line["antigravity"], "model");
  return typeof model === "string" ? model : undefined;
}

/** What is known about a chat beside its steps. Fills in what is stored empty, changes nothing. */
export interface StoredChatFacts {
  cwd?: string;
  title?: string;
  projectId?: string;
}

/**
 * Appends the steps that are not stored yet. A stored line is never written again, and it is known
 * by its key, which is made from the raw step alone. So a later table of tool names, a later proof
 * of who wrote a prompt or a later step changes nothing that is stored, and only a record that
 * Antigravity itself changed is refused.
 *
 * @param trustedHumanKeys counts for new lines only
 */
export async function ingestAntigravityConversation(
  db: PostgresJsDatabase,
  conversationId: ConversationId,
  records: Iterable<unknown>,
  trustedHumanKeys?: ReadonlySet<string>,
  facts: StoredChatFacts = {}
) {
  const lines = projectAntigravityConversation(conversationId, records, trustedHumanKeys);
  const model = lines.map((line) => modelOf(line)).findLast((name) => name !== undefined);
  const known = {
    ...facts,
    ...(facts.title ? { title: scrubText(facts.title).text } : {}),
    ...(model ? { model } : {}),
  };
  return db.transaction(async (tx) => {
    await lockChat(tx, conversationId);
    const chat = eq(chats.agentSessionId, conversationId);
    // The advisory lock serializes transcript writers. A replay must work even
    // inside a read-only transaction, so do not lock the parent tuple for update.
    const version = sql<string>`xmin::text`;
    // Keys only: the chat itself can hold megabytes, and this runs for every new line.
    const [prior] = await tx
      .select({ harness: chats.harness, version, keys: storedKeys(chats.transcript) })
      .from(chats)
      .where(chat);
    if (prior && prior.harness !== ANTIGRAVITY_HARNESS) throw new ConversationHarnessConflict();
    const rows = await tx
      .select({
        ordinal: captured.lineOrdinal,
        key: sql<string | null>`${captured.line}->>'uuid'`,
      })
      .from(captured)
      .where(eq(captured.agentSessionId, conversationId))
      .orderBy(captured.lineOrdinal);
    const isPrefix = (keys: readonly (string | null)[]) =>
      keys.length <= lines.length && keys.every((key, i) => key === lines[i]?.uuid);
    const old = prior?.keys ?? [];
    if (!isPrefix(old)) throw new Error("Changed Antigravity transcript prefix");
    if (
      rows.length !== old.length ||
      rows.some(({ ordinal }, i) => ordinal !== i) ||
      !isPrefix(rows.map(({ key }) => key))
    )
      throw new Error("Changed Antigravity capture prefix");
    const offset = old.length;
    const added = lines.slice(offset);
    if (!added.length) return { conversationId, appended: 0 };
    const times = lines.map((line) => Date.parse(line.timestamp));
    const last = new Date(times.reduce((a, b) => Math.max(a, b)));
    const references = referencesForAppend(added);
    const moments = {
      startedAt: new Date(times.reduce((a, b) => Math.min(a, b))),
      lastIngestedJsonlTimestamp: last,
      ingestedAt: sql`GREATEST(clock_timestamp(), ${last.toISOString()}::timestamptz)`,
    };
    if (prior) {
      // Refuse to overwrite a concurrent change by a writer outside the lock.
      const updated = await tx
        .update(chats)
        .set({
          transcript: sql`${chats.transcript} || ${JSON.stringify(added)}::jsonb`,
          ...references.update,
          ...moments,
          ...(known.cwd ? { cwd: sql`COALESCE(${chats.cwd}, ${known.cwd})` } : {}),
          ...(known.title ? { title: sql`COALESCE(${chats.title}, ${known.title})` } : {}),
          ...(known.projectId
            ? { projectId: sql`COALESCE(${chats.projectId}, ${known.projectId}::uuid)` }
            : {}),
          ...(known.model ? { model: known.model } : {}),
        })
        .where(and(chat, eq(chats.harness, ANTIGRAVITY_HARNESS), eq(version, prior.version)))
        .returning({ id: chats.agentSessionId });
      if (!updated.length) throw new Error("Concurrent Antigravity transcript change");
    } else {
      const inserted = await tx
        .insert(chats)
        .values({
          agentSessionId: conversationId,
          harness: ANTIGRAVITY_HARNESS,
          transcript: added,
          ...references.insert,
          ...moments,
          ...known,
        })
        .onConflictDoNothing({ target: chats.agentSessionId })
        .returning({ id: chats.agentSessionId });
      if (!inserted.length) throw new ConversationHarnessConflict();
    }
    await writeCapturedLines(
      tx,
      added.map((line, i) => ({
        agentSessionId: conversationId,
        lineOrdinal: offset + i,
        line,
        lineType: line.type,
      })),
      "reject"
    );
    if (lines.some((line) => line.type === "user" || line.type === "assistant")) {
      const { result } = await writeStoredTurns(tx, conversationId);
      if (result.nonEmptyYieldedZero || classifyWriteOutcome(result).bucket === "errored")
        throw new Error("Failed to persist Antigravity turns");
    }
    return { conversationId, appended: added.length };
  });
}

/** The keys of the lines in a stored transcript, in their order. */
function storedKeys(transcript: typeof chats.transcript) {
  return sql<(string | null)[]>`ARRAY(
    SELECT line->>'uuid' FROM jsonb_array_elements(${transcript}) WITH ORDINALITY AS t(line, place)
    ORDER BY place
  )`;
}
