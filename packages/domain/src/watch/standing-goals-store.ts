/**
 * Where a look at the main goals reads and writes (mt#6195). No table of its own.
 *
 * - **Told:** the message for a chat is a row in `wake_pending`, the table an answered ask
 *   already travels through: the MCP server appends every waiting row to the chat's next tool
 *   result. The row's key names the standstill and the chat, its `emitted_at` is when the chat
 *   was told and its `drained_at` when the chat received it. So the record and the message are
 *   one row, and it is kept for as long as the standstill lasts.
 * - **The switch:** `cockpit.standingGoals.messages`, read from the configuration files at
 *   every look.
 * - **Pauses and changed marks:** a small file in the state directory, beside the looks of
 *   the hourly watch.
 *
 * An event type in `system_events` would have been the obvious record. Its type column is a
 * database enum, so a new type is a schema change, and this task was to do without one.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { getMinskyStateDirWithOverride } from "@minsky/shared/paths";
import { toConversationAgentId } from "../agent-identity/live-conversation";
import type { WakeSignalPayload } from "../ask/wake-on-respond";
import { MAX_WAKE_BODY_CHARS } from "../ask/wake-pending-repository";
import { CustomConfigFactory } from "../configuration/index";
import { getLoggableErrorSummary } from "../errors/index";
import { withDatabase } from "./hourly-watch-readers";
import { DEFAULT_GOALS_SOURCES, readGoals, type GoalsSources } from "./standing-goals-readers";
import type { LookDeps, LookMemory } from "./standing-goals-look";
import {
  STANDSTILL_KEY_PREFIX,
  type GoalMessage,
  type MessagesSwitch,
  type ToldRecord,
} from "./standing-goals-speak";

/** Who the chat reads as the sender. */
export const STANDSTILL_SENDER = "minsky:main-goal-check";

// ---------------------------------------------------------------------------
// Told
// ---------------------------------------------------------------------------

/** The row a chat receives with its next Minsky tool result. Pure. */
export function wakePayload(message: GoalMessage, agentId: string): WakeSignalPayload {
  return {
    kind: "goal.standstill",
    askId: message.key,
    agentId,
    parentTaskId: message.goalId,
    reviewBody: message.text.slice(0, MAX_WAKE_BODY_CHARS),
    reviewState: "standing-still",
    reviewAuthor: STANDSTILL_SENDER,
    prNumber: 0,
  };
}

/**
 * A time the database gave as milliseconds since 1970. Asked for as a number, not as a
 * timestamp: through a raw statement the driver hands a timestamp over as Postgres text, and
 * how that text parses is not something to rely on.
 */
function msOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const ms = typeof value === "string" && value.trim() === "" ? Number.NaN : Number(value);
  if (!Number.isFinite(ms)) throw new Error(`not a time: ${JSON.stringify(value)}`);
  return ms;
}

/**
 * Every standstill a chat was told of, by its key. A row is kept for as long as its standstill
 * lasts: the retention sweep removes it only once the goal is closed, has lost its mark, or
 * was told again later (`../ask/wake-pending-retention`).
 */
export async function queryTold(
  db: Pick<PostgresJsDatabase, "execute">
): Promise<Map<string, ToldRecord>> {
  const rows = [
    ...(await db.execute(sql`
      select ask_id as key,
        (extract(epoch from min(emitted_at)) * 1000)::bigint as told,
        (extract(epoch from min(drained_at)) * 1000)::bigint as picked_up
      from wake_pending where ask_id like ${`${STANDSTILL_KEY_PREFIX}%`}
      group by 1 limit 2000`)),
  ] as Array<Record<string, unknown>>;
  const told = new Map<string, ToldRecord>();
  for (const row of rows) {
    const toldMs = msOrNull(row.told);
    if (toldMs === null) throw new Error(`a message without a time: ${String(row.key)}`);
    told.set(String(row.key), {
      key: String(row.key),
      toldMs,
      pickedUpMs: msOrNull(row.picked_up),
    });
  }
  return told;
}

/**
 * Writes the message unless one with this key is there. Returns whether this call wrote it.
 *
 * One statement, under a lock on the key that lasts as long as the statement. That makes a
 * second message unlikely, not impossible: the statement sees the table as it was when it
 * began, before it asks for the lock. Two looks that begin within the same few milliseconds,
 * the Cockpit's and the hourly watch's, can therefore both find no row and both write. A
 * second row would give the chat the same text twice and change nothing else:
 * {@link queryTold} reads the earlier of the two times.
 */
export async function insertMessage(
  db: Pick<PostgresJsDatabase, "execute">,
  message: GoalMessage
): Promise<boolean> {
  const agentId = toConversationAgentId(message.conversationId);
  if (agentId === null)
    throw new Error(`"${message.conversationId}" is no conversation id, so nobody would get it`);
  const payload = JSON.stringify(wakePayload(message, agentId));
  const written = await db.execute(sql`
    insert into wake_pending (agent_id, ask_id, payload_json)
    select ${agentId}, ${message.key}, ${payload}::jsonb
    where pg_try_advisory_xact_lock(hashtext(${message.key}))
      and not exists (select 1 from wake_pending where ask_id = ${message.key})
    returning id`);
  return [...written].length > 0;
}

// ---------------------------------------------------------------------------
// The switch
// ---------------------------------------------------------------------------

/** The configuration key that ends all messages to chats. */
export const MESSAGES_SETTING = "cockpit.standingGoals.messages";

/** The switch from a configuration value. Only an explicit `false` is "off". Pure. */
export function switchFrom(value: unknown): MessagesSwitch {
  if (value === false) return { state: "off" };
  if (value === true || value === undefined || value === null) return { state: "on" };
  return { state: "unknown", reason: `${MESSAGES_SETTING} is neither true nor false` };
}

/**
 * Reads the setting from the files, not from the configuration this process started with: a
 * Cockpit that runs for days must see a switch that was set a minute ago.
 */
export async function readMessagesSwitch(
  load: () => Promise<{ has(path: string): boolean; get<T>(path: string): T }> = () =>
    new CustomConfigFactory().createProvider({
      workingDirectory: process.cwd(),
      enableCache: false,
    })
): Promise<MessagesSwitch> {
  try {
    const provider = await load();
    return switchFrom(
      provider.has(MESSAGES_SETTING) ? provider.get<unknown>(MESSAGES_SETTING) : undefined
    );
  } catch (error) {
    return { state: "unknown", reason: getLoggableErrorSummary(error) };
  }
}

// ---------------------------------------------------------------------------
// Pauses and changed marks
// ---------------------------------------------------------------------------

export function memoryPath(dir: string = getMinskyStateDirWithOverride()): string {
  return join(dir, "standing-goals", "looks.json");
}

/** The memory in a file's text, or an error when it is not one. Pure. */
export function parseMemory(text: string): LookMemory {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null) throw new Error("not an object");
  const { lastLookMs, marks, gaps, markChanges } = parsed as Partial<LookMemory>;
  if (typeof lastLookMs !== "number") throw new Error("no time of the last look");
  return {
    lastLookMs,
    marks: typeof marks === "object" && marks !== null ? marks : {},
    gaps: Array.isArray(gaps) ? gaps : [],
    markChanges: Array.isArray(markChanges) ? markChanges : [],
  };
}

export async function loadMemory(path: string = memoryPath()): Promise<LookMemory | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    // No file yet: this is the first look on this machine.
    if ((error as { code?: string }).code === "ENOENT") return null;
    throw error;
  }
  return parseMemory(text);
}

export async function saveMemory(memory: LookMemory, path: string = memoryPath()): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(`${path}.tmp`, JSON.stringify(memory, null, 2));
  await rename(`${path}.tmp`, path);
}

// ---------------------------------------------------------------------------
// The real sources
// ---------------------------------------------------------------------------

/** The real sources of a look. `sources` narrows the goals, for a try with one throwaway task. */
export function realLookDeps(sources: GoalsSources = DEFAULT_GOALS_SOURCES): LookDeps {
  return {
    now: () => Date.now(),
    read: (nowMs) => readGoals({ nowMs }, sources),
    told: () => withDatabase("what the chats were told", queryTold),
    tell: (message) => withDatabase("the message to the chat", (db) => insertMessage(db, message)),
    messages: () => readMessagesSwitch(),
    loadMemory: () => loadMemory(),
    saveMemory: (memory) => saveMemory(memory),
  };
}
