/**
 * Where a look at the main goals reads and writes (mt#6195). No table of its own.
 *
 * - **Told:** the message for a chat is a row in `wake_pending`, the table an answered ask
 *   already travels through: the MCP server appends every waiting row to the chat's next tool
 *   result. The row's key names the standstill and the chat, its `emitted_at` is when the chat
 *   was told and its `drained_at` when delivery was attempted. Only a matching receipt confirms
 *   delivery. The record and the message are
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
import { z } from "zod";
import { KNOWN_KINDS } from "../agent-identity/kinds";
import { isValidAgentId } from "../agent-identity/format";
import { stillBound } from "./standing-goals-owners";
import { noticeRecipient } from "./standing-goals-notice";
import { GOAL_OWNER_APPS, isGoalOwnerApp, type GoalOwnerApp } from "./supervisor-register";
import type { GoalCallDeps } from "./standing-goals-call";
import type { GoalSignal } from "./standing-goals-delivery";
import type { GoalNotice } from "./standing-goals";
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
  parseStandstillKey,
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
    ...(message.notice ? { notice: message.notice } : {}),
  };
}

function conversationAddress(id: string, app: GoalOwnerApp = "claude"): string | null {
  const claude = toConversationAgentId(id);
  if (!claude || app === "claude") return claude;
  const kind = app === "codex" ? KNOWN_KINDS.CODEX : KNOWN_KINDS.GROK;
  const address = `${kind}:conv:${id.toLowerCase()}`;
  return isValidAgentId(address) ? address : null;
}

function noticeAddress(id: string, notice?: GoalNotice): string | null {
  if (notice?.owner && notice.owner.holder !== id) return null;
  return conversationAddress(id, notice?.owner?.app ?? "claude");
}

const noticeSchema = z.object({
  chat: z.string().min(1),
  stepIds: z.array(z.string().min(1)),
  owner: z
    .object({
      area: z.string().min(1),
      app: z.enum(GOAL_OWNER_APPS),
      holder: z.string().uuid(),
      since: z.string().refine((stamp) => Number.isFinite(Date.parse(stamp))),
    })
    .optional(),
});

function storedNotice(row: Record<string, unknown>): Partial<ToldRecord> {
  const payload = row.payload as WakeSignalPayload | undefined;
  const unbound = { uncertain: true };
  if (Number(row.copies) > 1) return unbound;
  if (!payload?.notice) return {};
  const parsed = noticeSchema.safeParse(payload.notice);
  const key = parseStandstillKey(String(row.key));
  if (!parsed.success || !key) return unbound;
  const notice = parsed.data;
  const conversationId = notice.owner?.holder ?? key.conversationId;
  const address = noticeAddress(conversationId, notice);
  if (
    !address ||
    address !== row.agent ||
    payload.agentId !== address ||
    payload.kind !== "goal.standstill" ||
    payload.askId !== row.key ||
    payload.parentTaskId !== key.goalId ||
    payload.reviewAuthor !== STANDSTILL_SENDER ||
    noticeRecipient({ conversationId, owner: notice.owner }) !== key.conversationId ||
    new Set(notice.stepIds).size !== notice.stepIds.length
  )
    return unbound;
  return {
    notice,
    agent: address,
    body: payload.reviewBody,
    ...(typeof row.id === "string" ? { rowId: row.id } : {}),
    ...(typeof payload.receivedMs === "number" ? { receivedMs: payload.receivedMs } : {}),
    ...(payload.paused === true ? { paused: true } : {}),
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
 * Each half uses a different partial index. Pending wakes are indexed by agent. Delivered
 * wakes are indexed by ask_id, whose next field after the goal is a numeric timestamp.
 * Give the B-tree explicit range bounds even for a prepared query. Check the exact prefix
 * and the complete recipient (including app, area and term) inside that range.
 */
function hookNotices(key: string) {
  const parts = parseStandstillKey(key);
  if (!parts) return null;
  const [id, app] = parts.conversationId.split(":");
  if (app !== undefined && !isGoalOwnerApp(app)) return null;
  const agent = id && conversationAddress(id, app ?? "claude");
  if (!agent) return null;
  const prefix = `${STANDSTILL_KEY_PREFIX}${parts.goalId}:`;
  const match = sql`starts_with(ask_id, ${prefix})
    and substring(ask_id from '^[^:]+:[^:]+:[^:]+:(.+)$') = ${parts.conversationId}`;
  return sql`
    select id, ask_id, emitted_at, drained_at from wake_pending
      where agent_id = ${agent} and drained_at is null and ${match}
    union all
    select id, ask_id, emitted_at, drained_at from wake_pending
      where agent_id = ${agent} and drained_at is not null
        and ask_id >= ${prefix} and ask_id < ${`${prefix}A`} and ${match}`;
}

/**
 * The hourly look reads the history kept by ../ask/wake-pending-retention. A hook asks
 * for just the signalled key. A newer or tied notice for this goal and recipient disqualifies
 * it. Compare the first emission of each key and fetch a payload only for a unique row.
 */
export async function queryTold(
  db: Pick<PostgresJsDatabase, "execute">,
  key?: string
): Promise<Map<string, ToldRecord>> {
  const notices = key === undefined ? null : hookNotices(key);
  if (key !== undefined && !notices) return new Map();
  const scope = notices ? sql`addressed as (${notices}),` : sql``;
  const target = notices
    ? sql`addressed where ask_id = ${key}`
    : sql`wake_pending where ask_id like ${`${STANDSTILL_KEY_PREFIX}%`}`;
  const latest = notices
    ? sql`where not exists (
        select 1 from addressed other where other.ask_id <> history.key
        group by other.ask_id having min(other.emitted_at) >= history.first_at
      )`
    : sql``;
  const rows = [
    ...(await db.execute(sql`
      with ${scope} history as (
        select ask_id as key, min(emitted_at) as first_at,
          (extract(epoch from min(emitted_at)) * 1000)::bigint as told,
          (extract(epoch from min(drained_at)) * 1000)::bigint as picked_up,
          count(*)::int as copies, min(id::text)::uuid as id
        from ${target}
        group by ask_id limit 2000
      )
      select history.key, history.told, history.picked_up, history.copies, history.id,
        w.agent_id as agent, w.payload_json as payload
      from history left join wake_pending w on history.copies = 1 and w.id = history.id
      ${latest}`)),
  ] as Array<Record<string, unknown>>;
  const told = new Map<string, ToldRecord>();
  for (const row of rows) {
    const toldMs = msOrNull(row.told);
    if (toldMs === null) throw new Error(`a message without a time: ${String(row.key)}`);
    told.set(String(row.key), {
      key: String(row.key),
      toldMs,
      pickedUpMs: msOrNull(row.picked_up),
      ...storedNotice(row),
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
  const agentId = noticeAddress(message.conversationId, message.notice);
  if (agentId === null)
    throw new Error(`"${message.conversationId}" is no conversation id, so nobody would get it`);
  // The hook reads by address. A key must never be published to a different address,
  // even when two hourly looks try to insert the same notice at once.
  const parts = parseStandstillKey(message.key);
  const recipient = noticeRecipient({ ...message, owner: message.notice?.owner });
  if (parts?.goalId !== message.goalId || parts.conversationId !== recipient)
    throw new Error("The standstill key does not address the intended goal and recipient.");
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

/** Claim by row and exact payload, never by title. PostgreSQL rechecks the predicate after
 * a racing UPDATE. A duplicate key, replaced mark or changed receipt loses the claim. */
export async function advanceNotice(
  db: Pick<PostgresJsDatabase, "execute">,
  record: ToldRecord,
  action: "offer" | "receive" | "pause",
  nowMs: number = Date.now()
): Promise<boolean> {
  const { rowId, notice, key, agent, receivedMs } = record;
  const parts = parseStandstillKey(key);
  if (!parts || !rowId || !notice || !agent || record.uncertain || record.paused) return false;
  if (action === "pause" ? receivedMs === undefined : receivedMs !== undefined) return false;
  const change =
    action === "offer"
      ? sql`drained_at = now(), drained_for_tool = 'goal-hook'`
      : action === "receive"
        ? sql`payload_json = payload_json || jsonb_build_object('receivedMs', ${nowMs}::bigint)`
        : sql`payload_json = payload_json || '{"paused":true}'::jsonb`;
  const guard =
    action === "offer"
      ? sql`drained_at is null`
      : action === "receive"
        ? sql`drained_at is not null and payload_json->'receivedMs' is null`
        : sql`payload_json->>'receivedMs' = ${String(receivedMs)} and payload_json->'paused' is null`;
  const notices = hookNotices(key);
  if (!notices) return false;
  const changed = await db.execute(sql`
    with addressed as (${notices})
    update wake_pending set ${change}
    where id = ${rowId}::uuid and ask_id = ${key} and agent_id = ${agent}
      and payload_json->'notice' = ${JSON.stringify(notice)}::jsonb and ${guard}
      and (select count(*) from addressed where ask_id = ${key}) = 1
      and not exists (select 1 from addressed other where other.ask_id <> ${key}
        group by other.ask_id having min(other.emitted_at) >= wake_pending.emitted_at)
      and exists (select 1 from tasks where id = ${parts.goalId}
        and tags::jsonb @> ${JSON.stringify([`main-goal:${notice.chat}`])}::jsonb)
    returning id`);
  return [...changed].length === 1;
}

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
    tell: async (message, nowMs) => {
      if (!(await stillBound({ ...message, owner: message.notice?.owner }, sources, nowMs))) {
        throw new Error("The chat holding the goal changed or could not be confirmed.");
      }
      return withDatabase("the message to the chat", (db) => insertMessage(db, message));
    },
    messages: () => readMessagesSwitch(),
    loadMemory: () => loadMemory(),
    saveMemory: (memory) => saveMemory(memory),
  };
}

/** Re-read the mark, owner, answers, switch and latest notice on the actual tool path. */
export function realGoalCallDeps(
  signal: GoalSignal,
  nowMs: number,
  receipt: GoalCallDeps["receipt"],
  sources: GoalsSources = DEFAULT_GOALS_SOURCES
): GoalCallDeps {
  return {
    read: async () => {
      if ((await readMessagesSwitch()).state !== "on") return null;
      const marks = (await sources.marks()).filter(
        (mark) => mark.chat === signal.chat || mark.taskId === signal.goalId
      );
      const [mark] = marks;
      if (marks.length !== 1 || !mark || mark.taskId !== signal.goalId || mark.chat !== signal.chat)
        return null;
      const told = await withDatabase("the current standstill", (db) => queryTold(db, signal.key));
      const record = told.get(signal.key);
      if (!record?.notice || record.uncertain || record.paused || record.toldMs > nowMs)
        return null;
      const reading = await readGoals(
        { nowMs, noticeMs: record.toldMs },
        {
          ...sources,
          marks: async () => marks,
          // The send threshold was met at the hourly look. A later quiet hour is not an answer.
          activity: async () => "",
        }
      );
      if (!reading.ok) throw new Error(reading.reason);
      const goal = reading.value[0];
      if (!goal || goal.unreadable || goal.ambiguousChat) return null;
      const recipient = noticeRecipient(goal);
      if (!recipient) return null;
      const key = parseStandstillKey(record.key);
      return key?.goalId === goal.id && key.conversationId === recipient ? { goal, record } : null;
    },
    current: (goal) => stillBound(goal, sources, nowMs),
    receipt,
    advance: (record, action, atMs) =>
      withDatabase("the standstill response", (db) => advanceNotice(db, record, action, atMs)),
  };
}
