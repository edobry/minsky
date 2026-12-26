/**
 * What the hourly watch reads (mt#5978): the app's roster of running chats, their transcripts,
 * the task database, GitHub's issues and the reviewer's log. Reads only, writes nothing.
 *
 * Every reader returns the facts or the reason it could not look. None of them turns a failure
 * into an empty list: "no stalled chat" and "could not see the chats" are different answers.
 */

import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { safeTruncate } from "@minsky/shared/safe-truncate";
import { sql, type SQL } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import {
  listLiveConversations,
  type LiveConversation,
} from "../conversation-run-state/claude-code-session-roster";
import { getLoggableErrorSummary } from "../errors/index";
import { resolvePersistenceProviderOrError } from "../persistence/factory";
import { isSqlCapable } from "../persistence/types";
import { normalizeTaskSubjectId } from "../presence/normalize";
import { TERMINAL_TASK_STATUS_VALUES } from "../tasks/workflows";
import { readJsonlLines } from "../transcripts/jsonl-lines";
import {
  ChatRecordReader,
  incomingText,
  isTypedByPrincipal,
  lineTimeMs,
  parseTranscriptLine,
  TurnUsageReader,
  type ChatRecord,
} from "./chat-record";
import type { MainRedIssue, ReviewerFallback, SentMessage } from "./hourly-watch";
import type { NightUsage, TurnUsage, WokenTurn } from "./hourly-watch-text";
import {
  DEFAULT_WATCH_CONFIG,
  type AskReading,
  type ChatReading,
  type ChatsReading,
  type Reading,
  type TaskReading,
} from "./stalled-chats";

const COMMAND_TIMEOUT_MS = 60_000;
const DATABASE_TIMEOUT_MS = 90_000;
export const MAX_ROWS = 2_000;
/** Enough of a spec to find the sentence that files a task for later. */
const SPEC_CHARS = 8_000;
const ACTOR_PREFIX = "com.anthropic.claude-code:conv:";

type Row = Record<string, unknown>;

function failed(what: string, error: unknown): { ok: false; reason: string } {
  return { ok: false, reason: `${what}: ${getLoggableErrorSummary(error)}` };
}

/** Rejects when `work` takes longer: a query on a dead connection may never come back. */
export async function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms / 1000} s`)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Chats
// ---------------------------------------------------------------------------

/**
 * The transcript of a conversation. Looked up by its id in every project folder, because the
 * folder is named after where the chat was started and not where it works now.
 */
async function findTranscript(conversationId: string): Promise<string> {
  const base = process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude");
  const projects = join(base, "projects");
  const found: Array<{ path: string; changedMs: number }> = [];
  for (const folder of await readdir(projects)) {
    const path = join(projects, folder, `${conversationId}.jsonl`);
    try {
      found.push({ path, changedMs: (await stat(path)).mtimeMs });
    } catch {
      // intentional-swallow: the transcript is in another folder; none at all throws below
    }
  }
  const [latest] = found.sort((x, y) => y.changedMs - x.changedMs);
  if (!latest) throw new Error(`no transcript for conversation ${conversationId}`);
  return latest.path;
}

/** When a conversation's transcript last changed. Throws when there is no transcript. */
export async function transcriptChangedMs(conversationId: string): Promise<number> {
  return (await stat(await findTranscript(conversationId))).mtimeMs;
}

/** Every line of a conversation's transcript, in order. Throws when there is no transcript. */
export async function* transcriptLines(conversationId: string): AsyncGenerator<Row> {
  for await (const line of readJsonlLines(await findTranscript(conversationId))) {
    const parsed = parseTranscriptLine(line);
    if (parsed) yield parsed;
  }
}

async function readRecord(conversationId: string): Promise<ChatRecord> {
  const reader = new ChatRecordReader();
  for await (const line of transcriptLines(conversationId)) reader.read(line);
  return reader.result();
}

export interface ChatsQuery {
  nowMs: number;
  /** Which of the running conversations to look at. */
  include: (conversation: LiveConversation) => boolean;
}

/** What {@link readChats} needs from outside; tests pass their own. */
export interface ChatsSources {
  conversations: (now: Date) => ReturnType<typeof listLiveConversations>;
  record: (conversationId: string) => Promise<ChatRecord>;
  tasksAndAsks: (
    taskIds: string[],
    conversationIds: string[]
  ) => Promise<{ tasks: TaskReading[]; asks: AskReading[] }>;
}

export const DEFAULT_CHATS_SOURCES: ChatsSources = {
  conversations: (now) => listLiveConversations(undefined, now),
  record: readRecord,
  tasksAndAsks: (taskIds, conversationIds) => readTasksAndAsks(taskIds, conversationIds),
};

/** The running chats with what each has running, and the tasks and asks behind them. */
export async function readChats(
  query: ChatsQuery,
  sources: ChatsSources = DEFAULT_CHATS_SOURCES
): Promise<Reading<ChatsReading>> {
  try {
    const roster = await sources.conversations(new Date(query.nowMs));
    if (!roster.ok) return { ok: false, reason: `the list of running chats: ${roster.reason}` };
    const chats: ChatReading[] = [];
    for (const conversation of roster.conversations.filter(query.include)) {
      const { conversationId, idleSinceMs, processStartedMs } = conversation;
      const chat: ChatReading = {
        conversationId,
        name: conversation.name ?? conversationId,
        address: conversation.hostSessionId,
        idleSinceMs,
        stopId: "",
        commands: [],
        nextTimerMs: null,
        ownTaskIds: [],
        endedWithQuestion: false,
        pausedMs: null,
        explained: new Map(),
      };
      if (idleSinceMs !== null) {
        const record = await sources.record(conversationId);
        // The app also counts from the end of a compaction, which is no work of the chat.
        chat.idleSinceMs = Math.min(idleSinceMs, record.stoppedMs ?? idleSinceMs);
        chat.stopId = record.stopId ?? String(idleSinceMs);
        // A command cannot outlive the process that started it, with or without an end notice.
        chat.commands = record.commands.filter((c) => c.startedMs >= processStartedMs);
        chat.nextTimerMs = record.nextTimerMs(query.nowMs);
        chat.ownTaskIds = record.ownTaskIds;
        chat.endedWithQuestion = record.endedWithQuestion;
        chat.pausedMs = record.pausedMs;
        chat.explained = record.explained;
      }
      chats.push(chat);
    }
    const owners = chats.filter((chat) => chat.ownTaskIds.length > 0);
    if (owners.length === 0) return { ok: true, value: { chats, tasks: [], asks: [] } };
    const taskIds = [...new Set(owners.flatMap((chat) => chat.ownTaskIds))];
    const conversationIds = owners.map((chat) => chat.conversationId);
    return {
      ok: true,
      value: { chats, ...(await sources.tasksAndAsks(taskIds, conversationIds)) },
    };
  } catch (error) {
    return failed("the chats and their tasks", error);
  }
}

export function listOf(values: readonly string[]): SQL {
  return sql.join(
    values.map((value) => sql`${value}`),
    sql`, `
  );
}

function conversationOf(actorId: unknown): string | null {
  const actor = String(actorId ?? "");
  return actor.startsWith(ACTOR_PREFIX) ? actor.slice(ACTOR_PREFIX.length) : null;
}

/** Three queries, whatever the number of tasks, in a transaction that cannot write. */
function readTasksAndAsks(
  taskIds: string[],
  conversationIds: string[]
): Promise<{ tasks: TaskReading[]; asks: AskReading[] }> {
  return withDatabase("the task lookup", (db) => queryTasksAndAsks(db, taskIds, conversationIds));
}

/** Runs `work` on a connection opened for it, and rejects when it takes too long. */
export async function withDatabase<T>(
  what: string,
  work: (db: PostgresJsDatabase) => Promise<T>
): Promise<T> {
  // Opened for each look: a connection does not survive an hour of sleep.
  const resolution = await within(
    resolvePersistenceProviderOrError(),
    DATABASE_TIMEOUT_MS,
    "opening the database"
  );
  if (!resolution.ok)
    throw new Error(`no database (${resolution.errorClass}: ${resolution.error})`);
  const { provider } = resolution;
  try {
    if (!isSqlCapable(provider)) throw new Error("this storage backend has no SQL");
    const db = await provider.getDatabaseConnection();
    if (!db) throw new Error("the database gave no connection");
    return await within(work(db), DATABASE_TIMEOUT_MS, what);
  } finally {
    // Not awaited: closing a dead connection can hang, and the answer is already there.
    provider.close().catch(() => undefined);
  }
}

async function queryTasksAndAsks(
  db: PostgresJsDatabase,
  taskIds: string[],
  conversationIds: string[]
): Promise<{ tasks: TaskReading[]; asks: AskReading[] }> {
  const terminal = listOf(TERMINAL_TASK_STATUS_VALUES);
  const ids = listOf(taskIds);
  const actors = listOf(conversationIds.map((id) => `${ACTOR_PREFIX}${id}`));
  const subjects = listOf(taskIds.map((id) => normalizeTaskSubjectId(id)));
  const taskQuery = sql`
    select t.id, t.title, t.status::text as status, t.kind, t.tags,
      left(coalesce(s.content, ''), ${SPEC_CHARS}::int) as spec,
      (select count(*) from task_relationships r join tasks d on d.id = r.to_task_id
        where r.from_task_id = t.id and r.type = 'depends'
          and d.status::text not in (${terminal})) as deps,
      (select count(*) from task_relationships r join tasks c on c.id = r.from_task_id
        where r.to_task_id = t.id and r.type = 'parent'
          and c.status::text not in (${terminal})) as children
    from tasks t left join task_specs s on s.task_id = t.id
    where t.id in (${ids}) and t.status::text not in (${terminal})
    limit ${MAX_ROWS}::int`;
  // The latest claim of a chat on each task; claims of tools without a chat do not count.
  const claimQuery = sql`
    select distinct on (subject_id) subject_id, actor_id from presence_claims
    where subject_kind = 'task' and subject_id in (${subjects}) and actor_id like '%:conv:%'
    order by subject_id, last_refreshed_at desc
    limit ${MAX_ROWS}::int`;
  // Commits and reviews make asks of their own, which a machine answers.
  const askQuery = sql`
    select parent_task_id, title, question, filed_by_agent_id from asks
    where state not in ('responded', 'closed', 'cancelled', 'expired')
      and kind <> 'quality.review' and title not like 'Commit authorization:%'
      and (parent_task_id in (${ids}) or filed_by_agent_id in (${actors}))
    limit ${MAX_ROWS}::int`;
  return db.transaction(async (tx) => {
    await tx.execute(sql`set transaction read only`);
    await tx.execute(sql`set local statement_timeout = '30s'`);
    const taskRows = [...(await tx.execute(taskQuery))] as Row[];
    const claimRows = [...(await tx.execute(claimQuery))] as Row[];
    const askRows = [...(await tx.execute(askQuery))] as Row[];
    if ([taskRows, claimRows, askRows].some((rows) => rows.length >= MAX_ROWS))
      throw new Error(`more than ${MAX_ROWS} rows, so the answer would be incomplete`);
    const claims = new Map(
      claimRows.map((row) => [String(row.subject_id), conversationOf(row.actor_id)])
    );
    return {
      tasks: taskRows.map((row) => ({
        id: String(row.id),
        title: String(row.title ?? ""),
        status: String(row.status),
        kind: String(row.kind ?? ""),
        tags: String(row.tags ?? ""),
        spec: String(row.spec ?? ""),
        lastClaimedBy: claims.get(normalizeTaskSubjectId(row.id)) ?? null,
        openDependencies: Number(row.deps),
        openChildren: Number(row.children),
      })),
      asks: askRows.map((row) => ({
        taskId: typeof row.parent_task_id === "string" ? row.parent_task_id : null,
        text: `${String(row.title ?? "")}\n${String(row.question ?? "")}`,
        filedBy: conversationOf(row.filed_by_agent_id),
      })),
    };
  });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export type CommandRunner = (args: string[]) => Promise<{ code: number; out: string; err: string }>;

export const runCommand: CommandRunner = async (args) => {
  const child = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", timeout: COMMAND_TIMEOUT_MS });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, out, err };
};

/**
 * Open issues of the alert for a failing main (`scripts/ci/main-watch-alert.ts`), in the
 * repository of the current folder. The REST list and not `gh issue list --label`, whose
 * search index lags behind new issues.
 */
export async function readMainRedIssues(
  run: CommandRunner = runCommand
): Promise<Reading<MainRedIssue[]>> {
  try {
    const { code, out, err } = await run([
      "gh",
      "api",
      "repos/{owner}/{repo}/issues?state=open&labels=main-red&per_page=100",
      "--jq",
      ".[] | select(.pull_request == null) | {number, title, url: .html_url} | @json",
    ]);
    if (code !== 0)
      return {
        ok: false,
        reason: `gh ended with ${code}: ${safeTruncate(err.trim(), 200, "head")}`,
      };
    const issues = out
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as MainRedIssue);
    return { ok: true, value: issues };
  } catch (error) {
    return failed("the open issues", error);
  }
}

// ---------------------------------------------------------------------------
// Reviewer
// ---------------------------------------------------------------------------

const FALLBACK_EVENT = "reviewer_route_fallback";

/** The same event is logged for both. The words are those of `subscription-limit-error.ts`. */
function causeOf(error: string): ReviewerFallback["cause"] {
  if (/\bsubscription usage unavailable\b/.test(error)) return "usage";
  return /\b(?:did not accept the sign-in|refused access)\b/.test(error) ? "sign-in" : "unknown";
}

/** A log file; tests pass their own. */
export interface LogSource {
  changedMs: () => Promise<number>;
  lines: () => AsyncIterable<string>;
}

export function fileLog(path: string): LogSource {
  return {
    changedMs: async () => (await stat(path)).mtimeMs,
    lines: () => readJsonlLines(path),
  };
}

export const REVIEWER_CLUSTER = "local-minsky";

/** A retained segment keeps the original stream identity and position across overlapping reads. */
interface RetainedLog {
  cluster: typeof REVIEWER_CLUSTER;
  /** Only a reader that established continuous coverage of the requested interval can set this. */
  complete: boolean;
  records: () => AsyncIterable<{ source: string; offset: number; text: string }>;
}

const provider = (name: unknown): name is string =>
  name === "openai" || name === "anthropic" || name === "google";

/** Accept native JSON, timestamped kubectl output and complete CRI records. */
function reviewerLine(text: string): { atMs: number; fallback?: ReviewerFallback } | undefined {
  const prefix = /^(\d{4}-\S+Z) (?:stdout F |stderr F )?/.exec(text);
  const row = parseTranscriptLine(text.slice(prefix?.[0].length ?? 0));
  if (!row) return undefined;
  const atMs = prefix?.[1] ? Date.parse(prefix[1]) : lineTimeMs(row);
  if (atMs === undefined || !Number.isFinite(atMs)) return undefined;
  if (row.event !== FALLBACK_EVENT) return { atMs };
  const { exhaustedProvider: from, nextProvider: to, error } = row;
  if (!provider(from) || (to !== null && !provider(to)) || typeof error !== "string") {
    return undefined;
  }
  return { atMs, fallback: { atMs, from, to, cause: causeOf(error) } };
}

// The tray runs services/reviewer/scripts/local-start.ts. Only its known startup messages
// precede the Reviewer's JSON on stdout. A torn record still invalidates the reading.
function nativeStartup(line: string): boolean {
  return (
    line === "Resolving local reviewer config:" ||
    /^ {2}(database|app\/installation id|private key|webhook secret|retrigger token): [^{}]+$/.test(
      line
    ) ||
    /^Starting: bun run src\/server\.ts \(port \d+\)$/.test(line)
  );
}

/** Keep the cursor and any exhaustion decision behind the same coverage check. */
export async function readReviewerFallbacks(
  log: LogSource | RetainedLog,
  sinceMs: number,
  nowMs: number,
  intervalMs: number = DEFAULT_WATCH_CONFIG.intervalMs
): Promise<Reading<ReviewerFallback[]> & { coverage: string }> {
  // A missed look widens the event window. It cannot make an old log fresh again.
  const freshSinceMs = Math.max(sinceMs, nowMs - intervalMs);
  const cluster = "cluster" in log;
  const range = reviewerWindow(cluster ? log.cluster : "native", sinceMs, nowMs);
  const observed: Array<{ fallback: ReviewerFallback; source: string; offset: number }> = [];
  let first = Infinity;
  let last = -Infinity;
  let partial = false;
  let nativeGap = false;
  let boundedTear = false;
  let outOfOrder = false;

  function observe(text: string, source: string, offset: number) {
    const parsed = reviewerLine(text);
    if (!parsed) {
      if (cluster || last >= sinceMs) partial = true;
      else nativeGap = true;
      return;
    }
    const { atMs, fallback } = parsed;
    // Only an ordered native prefix ending strictly before the requested
    // interval can bound an undated tear. Keep conflicting segments partial.
    if (atMs < last) outOfOrder = true;
    if (nativeGap) {
      if (atMs >= sinceMs) partial = true;
      boundedTear = true;
      nativeGap = false;
    }
    first = Math.min(first, atMs);
    last = Math.max(last, atMs);
    if (fallback && sinceMs < atMs && atMs <= nowMs) observed.push({ fallback, source, offset });
  }

  let gap: string | undefined;
  try {
    if (cluster) {
      const seen = new Map<string, string>();
      for await (const { source, offset, text } of log.records()) {
        const key = `${source}:${offset}`;
        if (seen.has(key)) {
          if (seen.get(key) !== text) partial = true;
          continue;
        }
        seen.set(key, text);
        observe(text, source, offset);
      }
    } else {
      const changed = await log.changedMs();
      let offset = 0;
      for await (const line of log.lines()) {
        if (!nativeStartup(line)) observe(line, "native", offset);
        offset++;
      }
      if (changed < freshSinceMs) gap = "stale";
    }
    if (partial || nativeGap || (boundedTear && outOfOrder))
      gap = "partial (malformed or conflicting records)";
    else if (!Number.isFinite(first)) gap ??= "missing records";
    else if (last < freshSinceMs) gap = "stale";
    else if (first > sinceMs) gap = "partial (retention starts after the window began)";
    else if (cluster && !log.complete) gap = "partial (rotation coverage unknown)";
  } catch {
    // intentional-swallow: never publish a log payload, path or command error in the report
    gap = Number.isFinite(first) ? "partial (read failed)" : "missing or inaccessible";
  }

  // An offset breaks ties only within one stream. Ambiguous order must never trigger an ask.
  observed.sort((a, b) => a.fallback.atMs - b.fallback.atMs || a.offset - b.offset);
  const latest = observed.at(-1);
  if (
    latest &&
    observed.some(
      ({ fallback, source }) =>
        source !== latest.source &&
        fallback.atMs === latest.fallback.atMs &&
        fallback.to !== latest.fallback.to
    )
  ) {
    gap ??= "partial (last fallback order unknown)";
  }

  const span = Number.isFinite(first)
    ? `records ${new Date(first).toISOString()} to ${new Date(last).toISOString()}`
    : "no readable records";
  const coverage = `${range}, ${span}, ${observed.length} observed fallbacks`;
  if (gap) return { ok: false, coverage, reason: `${coverage}, ${gap}` };
  return { ok: true, coverage, value: observed.map(({ fallback }) => fallback) };
}

export function reviewerWindow(source: string, sinceMs: number, nowMs: number): string {
  return `${source} ${new Date(sinceMs).toISOString()} to ${new Date(nowMs).toISOString()}`;
}

// ---------------------------------------------------------------------------
// The coordinating chat
// ---------------------------------------------------------------------------

/** Whether the principal typed one of these transcript lines after `sinceMs`. */
export async function hasPrincipalTypedSince(
  lines: AsyncIterable<Row>,
  sinceMs: number
): Promise<boolean> {
  let typed = false;
  // Read to the end even after a hit: the reader checks at the end that the file held still.
  for await (const line of lines)
    typed ||= (lineTimeMs(line) ?? 0) > sinceMs && isTypedByPrincipal(line);
  return typed;
}

async function usagesOf(lines: AsyncIterable<Row>, reader: TurnUsageReader): Promise<void> {
  for await (const line of lines) reader.read(line);
}

/** What the watch cost in model turns: its reports in the coordinating chat, and the wakes. */
export async function readNightUsage(
  coordinatorId: string,
  nightStartMs: number,
  sent: readonly SentMessage[],
  linesOf: (conversationId: string) => AsyncIterable<Row>
): Promise<Reading<NightUsage>> {
  const inNight = (line: Row): boolean => (lineTimeMs(line) ?? 0) >= nightStartMs;
  try {
    const commands = new WatchCommands();
    const relays = new TurnUsageReader((line) => (inNight(line) ? commands.endedBy(line) : null));
    for await (const line of linesOf(coordinatorId)) {
      commands.read(line);
      relays.read(line);
    }
    const byChat = new Map<string, Map<string, TurnUsage>>();
    for (const { conversationId } of sent) {
      if (conversationId === null || conversationId === coordinatorId) continue;
      if (byChat.has(conversationId)) continue;
      const wakes = new TurnUsageReader((line) =>
        inNight(line) ? (/\[hourly-watch (\d+)\]/.exec(incomingText(line))?.[1] ?? null) : null
      );
      await usagesOf(linesOf(conversationId), wakes);
      byChat.set(conversationId, wakes.result());
    }
    const woken = sent.map(({ n, conversationId }): WokenTurn => {
      if (conversationId === null) return { n, state: "unknown" };
      if (conversationId === coordinatorId) return { n, state: "own" };
      const usage = byChat.get(conversationId)?.get(String(n));
      return usage ? { n, state: "arrived", usage } : { n, state: "missing" };
    });
    return { ok: true, value: { relay: [...relays.result().values()], woken } };
  } catch (error) {
    return failed("the transcripts", error);
  }
}

/** Knows which background commands of a chat ran this watch, and which line ended one. */
class WatchCommands {
  private readonly uses = new Set<string>();
  private readonly ids = new Set<string>();

  read(line: Row): void {
    const content = (line.message as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content)) return;
    for (const block of content as Row[]) {
      const command = (block.input as { command?: unknown } | undefined)?.command;
      if (block.type === "tool_use" && /\bhourly-watch\.ts\b/.test(String(command ?? "")))
        this.uses.add(String(block.id));
      const started = (line.toolUseResult as { backgroundTaskId?: unknown } | undefined)
        ?.backgroundTaskId;
      if (block.type === "tool_result" && this.uses.has(String(block.tool_use_id)) && started)
        this.ids.add(String(started));
    }
  }

  endedBy(line: Row): string | null {
    const text = incomingText(line);
    if (!text.includes("<task-notification>") || !text.includes("<status>")) return null;
    const id = /<task-id>([^<]+)<\/task-id>/.exec(text)?.[1];
    return id !== undefined && this.ids.has(id) ? id : null;
  }
}
