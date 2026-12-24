#!/usr/bin/env bun
// Stop-event guard: one hold when a chat stops while an ask it filed is open and no
// background wait for that ask is running (mt#6323).
//
// An answered ask wakes a stopped chat only through the wait command that `asks_create` hands
// back. Starting it was left to the chat, which three times in three days judged that it did
// not need to. This check asks the chat nothing: it reads the ask table (which asks of this
// chat are open, with the operator, of a kind the chat acts on) and the Stop input's
// `background_tasks` (whether a wait for each is running), and names the command to start.
//
// `decideUnwaitedAsks` is the whole decision. It takes the Stop input, the transcript, the
// ask lookup, the earlier holds and the clock as arguments, so the replay over recorded chats
// (scripts/replay-unwaited-ask-check.ts) runs exactly the code that runs live.
//
// A hold is `additionalContext` on Stop: Claude Code then continues the turn once and hands
// the text to the chat. "Could not look" is never a hold; it is logged as such.
//
// Mechanism, limits, measurements: docs/architecture/hooks/turn-end-unwaited-ask-check.md

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getCauseChain } from "@minsky/domain/errors/index";
import { getMinskyStateDirWithOverride } from "@minsky/shared/paths";
import type { blockingWaitDigest } from "../../packages/domain/src/ask/blocking-wait";
import type { SqlCapablePersistenceProvider } from "../../packages/domain/src/persistence/types";
import { logEvaluationRecord, runWithDeadline } from "./dispatcher";
import { describeProviderResolutionFailure, ensureHookDomainBootstrap } from "./domain-bootstrap";
import type { DispatchContext, GuardOutcome } from "./registry";
import { findToolCallsWithResults, type TranscriptLine } from "./transcript";
import type { StopHookInput } from "./types";

export const GUARD_NAME = "turn-end-unwaited-ask-check";
/** The evaluation log gets every stop looked at, the calibration log all but the silent ones. */
const EVALUATION_LOG_NAME = "unwaited-ask";

/** On: the check holds the turn. Off, it decides and logs only. */
export const HOLD_ENABLED: boolean = true;

/** Everything the lookup does, connection included, has to fit in here. */
export const LOOKUP_DEADLINE_MS = 2_500;
/** Most asks named in one hold; the rest are counted. */
export const MAX_NAMED_ASKS = 5;
/**
 * Most holds for one ask in one chat within {@link HOLD_WINDOW_MS}. A wait that cannot stay up
 * (the command fails where the chat runs it) would otherwise hold every stop without end. A
 * hold counts for every ask it covers, the ones it only counts as "more" included, so a chat
 * with many open asks is held three times and not three times for each five of them.
 */
export const MAX_HOLDS_PER_ASK = 3;
/** A wait without a receipt ends by itself after this long (`asks wait-for-response`). */
const BOUNDED_WAIT_SECONDS = 1_800;
/** Rounds of such a wait in one background command: two days. */
const BOUNDED_WAIT_ROUNDS = 96;
export const HOLD_WINDOW_MS = 12 * 60 * 60_000;
/** Beyond this the older half of the store is dropped. */
export const MAX_STORED_HOLDS = 1_000;

/** Kinds whose answer the asking chat acts on. `coordination.notify` only informs. */
export const ACTED_ON_KINDS: ReadonlySet<string> = new Set([
  "authorization.approve",
  "direction.decide",
  "capability.escalate",
  "stuck.unblock",
  "information.retrieve",
]);
const OPEN_STATE = "suspended";
const OPERATOR = "operator";
/** The key of the receipt in an ask's metadata (`BLOCKING_WAIT_KEY` in the domain). */
const RECEIPT_KEY = "blockingWaitDigest";

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

/** The Stop input as Claude Code 2.1.353 and later send it. */
export interface UnwaitedAskStopInput extends StopHookInput {
  background_tasks?: unknown;
}

/** An ask as the lookup returns it. The decision filters; the lookup only narrows. */
export interface AskRow {
  id: string;
  shortId: string;
  kind: string;
  title: string;
  state: string;
  routingTarget: string;
  filedByAgentId: string;
  createdAt: string;
  /** Whether the receipt this chat's record holds can still take the answer. */
  receiptUsable: boolean;
}

export interface UnwaitedAskRequest {
  conversationId: string;
  /** Ask id to the receipt this chat's record shows for it. Never logged. */
  waiterIds: Record<string, string>;
}

export type UnwaitedAskLookupResult = { ok: true; asks: AskRow[] } | { ok: false; error: string };
export type UnwaitedAskLookup = (request: UnwaitedAskRequest) => Promise<UnwaitedAskLookupResult>;

export interface HoldRecord {
  at: number;
  conversationId: string;
  askIds: string[];
}

export type UnwaitedAskOutcome = "hold" | "silent" | "limit" | "could-not-look";

export interface NamedAsk {
  id: string;
  shortId: string;
  /** The command to start in the background. */
  command: string;
  /** Whether the answer this wait reports can be claimed with the chat's receipt. */
  claimable: boolean;
}

export interface UnwaitedAskDecision {
  outcome: UnwaitedAskOutcome;
  /** Why, in a fixed word or an error text. */
  detail: string;
  /** The asks a hold names, oldest first. */
  asks: NamedAsk[];
  /** Open asks without a wait beyond those named. */
  more: number;
  /** Every ask this hold counts for: the named ones and the "more". */
  coveredIds?: string[];
  /** Open asks without a wait for which this chat's record holds no usable receipt. */
  withoutReceipt?: string[];
  text?: string;
}

// ---------------------------------------------------------------------------
// What is running, and what this chat's record holds
// ---------------------------------------------------------------------------

/** One wait and its arguments, up to the end of that command. */
const WAIT_CALL_RE = /\basks wait-for-response\b([^;|&\n)]*)/g;
/** Options of the wait whose value is the next word, which is then not the ask. */
const VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "--waiter-id",
  "--timeout-seconds",
  "--interval-seconds",
]);
const RUNNING = "running";

/** The words of one wait that can be its ask: no options and no option values. */
function askWords(args: string): string[] {
  const words: string[] = [];
  let skipNext = false;
  for (const raw of args.split(/\s+/)) {
    const word = raw.replace(/^["']|["']$/g, "").toLowerCase();
    if (word === "") continue;
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (word.startsWith("-")) skipNext = VALUE_OPTIONS.has(word);
    else words.push(word);
  }
  return words;
}

/**
 * The asks that running background commands wait for, by the id each command names; undefined
 * when the field is not a list. A wait counts wherever it stands in a command, also inside a
 * loop, and wherever the id stands among its arguments: a wrong "no wait" would hold a chat
 * that is being woken already.
 *
 * Claude Code documents the list as the tasks in flight, each with a `status`, and does not
 * list the values of `status`. An entry that carries one counts only when it says `running`;
 * an entry without one counts.
 */
export function waitedAskTargets(entries: unknown): string[] | undefined {
  if (!Array.isArray(entries)) return undefined;
  const targets: string[] = [];
  for (const entry of entries) {
    const { command, status } = (entry ?? {}) as { command?: unknown; status?: unknown };
    if (typeof command !== "string") continue;
    if (typeof status === "string" && status.toLowerCase() !== RUNNING) continue;
    for (const match of command.matchAll(WAIT_CALL_RE)) targets.push(...askWords(match[1] ?? ""));
  }
  return targets;
}

function isWaited(ask: AskRow, targets: string[]): boolean {
  const id = ask.id.toLowerCase();
  return targets.some(
    (target) =>
      target === id ||
      (ask.shortId !== "" && target === ask.shortId.toLowerCase()) ||
      (target.length >= 8 && id.startsWith(target))
  );
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const HANDED_WAIT_RE = new RegExp(
  `minsky tools asks wait-for-response (${UUID}) --waiter-id (${UUID}) --until-answered`,
  "g"
);

/** An asks tool of any server (`mcp__minsky__asks_create`, `asks.create`), and no `tasks_*` tool. */
const ASKS_TOOL_RE = /(?:^|__)asks[_.-]/;

/**
 * Ask id to the receipt of the wait command that an asks tool last handed this chat. Read from
 * the whole record, so it survives a compaction; a later command for the same ask replaces an
 * earlier one, as after an edit that issues a new receipt.
 */
export function readHandedReceipts(lines: TranscriptLine[]): Record<string, string> {
  const receipts: Record<string, string> = {};
  for (const call of findToolCallsWithResults(lines)) {
    if (!ASKS_TOOL_RE.test(call.toolName) || !call.resultText.includes("--until-answered"))
      continue;
    for (const match of call.resultText.matchAll(HANDED_WAIT_RE))
      if (match[1] && match[2]) receipts[match[1]] = match[2];
  }
  return receipts;
}

/** Built from the two ids and never copied from a tool result. */
function claimableWait(askId: string, waiterId: string): string {
  return `minsky tools asks wait-for-response ${askId} --waiter-id ${waiterId} --until-answered`;
}

/**
 * The wait for an ask whose receipt this chat cannot use. Such a wait ends by itself after
 * {@link BOUNDED_WAIT_SECONDS} and exits 0 whether or not the answer came, so one background
 * command repeats it until its output says that the ask was answered or has ended. Claude Code
 * wakes the chat when the whole command ends, so once. The rounds are counted: a wait that
 * fails at once ends the command after about half an hour instead of running for ever.
 */
function unclaimableWait(askId: string): string {
  return (
    `for n in $(seq ${BOUNDED_WAIT_ROUNDS}); do minsky tools asks wait-for-response ${askId} ` +
    `--timeout-seconds ${BOUNDED_WAIT_SECONDS} | grep -Eq '"(resolved|terminal)": *true' && break; ` +
    `sleep 20; done`
  );
}

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

export interface DecideParams {
  input: UnwaitedAskStopInput;
  lines: TranscriptLine[];
  lookup: UnwaitedAskLookup;
  /** Earlier holds of all chats. */
  holds: HoldRecord[];
  nowMs: number;
}

const quiet = (outcome: UnwaitedAskOutcome, detail: string): UnwaitedAskDecision => ({
  outcome,
  detail,
  asks: [],
  more: 0,
});

export async function decideUnwaitedAsks(params: DecideParams): Promise<UnwaitedAskDecision> {
  const { input, lines, lookup, holds, nowMs } = params;
  // The turn a Stop hook continued is never held again.
  if (input.stop_hook_active === true) return quiet("silent", "continued-turn");
  const targets = waitedAskTargets(input.background_tasks);
  if (!targets) return quiet("could-not-look", "no background_tasks list in the Stop input");
  // Without the chat's record nothing says which receipts it was handed.
  if (lines.length === 0) return quiet("could-not-look", "no transcript");

  const conversationId = input.session_id;
  const waiterIds = readHandedReceipts(lines);
  const found = await lookup({ conversationId, waiterIds });
  if (!found.ok) return quiet("could-not-look", found.error);

  const open = found.asks
    .filter(
      (ask) =>
        ask.state === OPEN_STATE &&
        ask.routingTarget === OPERATOR &&
        ACTED_ON_KINDS.has(ask.kind) &&
        conversationId !== "" &&
        ask.filedByAgentId.includes(conversationId)
    )
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  if (open.length === 0) return quiet("silent", "no-open-ask");
  const unwaited = open.filter((ask) => !isWaited(ask, targets));
  if (unwaited.length === 0) return quiet("silent", "all-waited");

  // The receipt this chat's record shows, when the ask still stores the value made from it.
  const receiptOf = (ask: AskRow): string | undefined =>
    ask.receiptUsable ? waiterIds[ask.id] : undefined;
  const withoutReceipt = unwaited
    .filter((ask) => !receiptOf(ask))
    .map((ask) => ask.shortId || ask.id);

  const recent = holds.filter(
    (hold) => hold.conversationId === conversationId && hold.at > nowMs - HOLD_WINDOW_MS
  );
  const heldTimes = (askId: string): number =>
    recent.filter((hold) => hold.askIds.includes(askId)).length;
  const due = unwaited.filter((ask) => heldTimes(ask.id) < MAX_HOLDS_PER_ASK);
  if (due.length === 0) return { ...quiet("limit", "held-before"), withoutReceipt };

  const asks = due.slice(0, MAX_NAMED_ASKS).map((ask): NamedAsk => {
    const waiterId = receiptOf(ask);
    return {
      id: ask.id,
      shortId: ask.shortId,
      command: waiterId ? claimableWait(ask.id, waiterId) : unclaimableWait(ask.id),
      claimable: waiterId !== undefined,
    };
  });
  const more = due.length - asks.length;
  return {
    outcome: "hold",
    detail: "open-ask-without-wait",
    asks,
    more,
    coveredIds: due.map((ask) => ask.id),
    withoutReceipt,
    text: renderHold(asks, more),
  };
}

// ---------------------------------------------------------------------------
// The text
// ---------------------------------------------------------------------------

const NO_RECEIPT = "no receipt";

/** The hold: what is open, the command for each, then what to do. No title: the id names it. */
export function renderHold(asks: NamedAsk[], more: number): string {
  const lines = asks.map(
    (ask) =>
      `  - ${ask.shortId || ask.id}${ask.claimable ? "" : ` (${NO_RECEIPT})`}: ${ask.command}`
  );
  if (more > 0) lines.push(`  - …and ${more} more`);
  const unclaimable = asks.some((ask) => !ask.claimable)
    ? ` Do not act on an Ask marked "${NO_RECEIPT}": its loop only tells you when it is ` +
      `answered and cannot be claimed. Then read the Ask by id for reporting only; act only ` +
      `after a successful claim or separate explicit operator confirmation. With its ` +
      `receipt, use the claimable command instead.`
    : "";
  return (
    `[${GUARD_NAME}] An ask you filed is open and no wait runs for it, so its answer will not wake this chat.\n\n` +
    `${lines.join("\n")}\n\n` +
    `Start each command once with Bash and run_in_background: true, then end the turn.${unclaimable} ` +
    `Cancel an ask you no longer need. Never file one again.`
  );
}

/**
 * The longest text this check can produce: five asks (the cap), each with the longer of the
 * two commands and its mark, the sentence about them, and the "…and N more" line. Ids and
 * commands have a fixed length.
 */
export function renderWorstCase(): string {
  const asks = Array.from({ length: MAX_NAMED_ASKS }, (_unused, index): NamedAsk => {
    const id = `00000000-0000-4000-8000-00000000000${index}`;
    const [claimable, unclaimable] = [claimableWait(id, id), unclaimableWait(id)];
    const longer = unclaimable.length >= claimable.length;
    return {
      id,
      shortId: `ask#1234567${index}`,
      command: longer ? unclaimable : claimable,
      claimable: !longer,
    };
  });
  return renderHold(asks, 99);
}

// ---------------------------------------------------------------------------
// The database
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;
type Db = { execute(query: unknown): Promise<unknown> };
/** The domain's own receipt function, so that this check and the wait command cannot disagree. */
export type DigestFn = typeof blockingWaitDigest;

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const optional = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/** A jsonb column as the driver gives it, or parsed when it came as text. */
function json(value: unknown): unknown {
  if (typeof value !== "string") return value ?? undefined;
  try {
    return JSON.parse(value) ?? undefined;
  } catch {
    // intentional-swallow: an unreadable value makes the receipt unusable, which is the safe side
    return undefined;
  }
}

/**
 * One row of the query in {@link readOpenAsks} as an {@link AskRow}. The receipt is usable when
 * the ask still stores exactly the value made from this chat's receipt and the ask's present
 * wording: an edit, a claim, or a receipt of another ask all make it differ.
 */
export function toAskRow(row: Row, waiterId: string | undefined, digest: DigestFn): AskRow {
  const stored = text(row["receipt"]);
  const expected =
    waiterId && stored
      ? digest(waiterId, {
          kind: text(row["kind"]),
          title: text(row["title"]),
          question: text(row["question"]),
          parentTaskId: optional(row["parent_task_id"]),
          parentSessionId: optional(row["parent_session_id"]),
          options: json(row["options"]),
          contextRefs: json(row["context_refs"]),
        } as Parameters<DigestFn>[1])
      : undefined;
  const created = row["created_at"];
  return {
    id: text(row["id"]),
    shortId: text(row["short_id"]),
    kind: text(row["kind"]),
    title: text(row["title"]),
    state: text(row["state"]),
    routingTarget: text(row["routing_target"]),
    filedByAgentId: text(row["filed_by_agent_id"]),
    createdAt: created instanceof Date ? created.toISOString() : text(created),
    receiptUsable: expected !== undefined && expected === stored,
  };
}

/** Reads the ask table directly, as the wait command does, so it works while the server restarts. */
async function readOpenAsks(request: UnwaitedAskRequest): Promise<UnwaitedAskLookupResult> {
  const boot = await ensureHookDomainBootstrap();
  if (!boot.ok) return { ok: false, error: `domain bootstrap failed: ${boot.error}` };
  const { resolvePersistenceProviderOrError } = await import(
    "../../packages/domain/src/persistence/factory"
  );
  const resolution = await resolvePersistenceProviderOrError();
  if (!resolution.ok) return { ok: false, error: describeProviderResolutionFailure(resolution) };
  const { provider } = resolution;
  if (!provider.capabilities.sql || typeof provider.getDatabaseConnection !== "function")
    return { ok: false, error: "provider is not SQL-capable" };
  const db = (await (
    provider as SqlCapablePersistenceProvider
  ).getDatabaseConnection()) as Db | null;
  if (!db) return { ok: false, error: "no database connection" };

  const { sql } = await import("drizzle-orm");
  const { blockingWaitDigest } = await import("../../packages/domain/src/ask/blocking-wait");
  // The kinds are part of the query, so that the limit counts only asks the chat acts on.
  const kinds = sql.join(
    [...ACTED_ON_KINDS].map((kind) => sql`${kind}`),
    sql`, `
  );
  const rows = await db.execute(sql`
    select id::text as id, short_id, kind, title, question, state, routing_target,
      filed_by_agent_id, parent_task_id, parent_session_id, options, context_refs,
      metadata->>${RECEIPT_KEY} as receipt, created_at
    from asks
    where state = ${OPEN_STATE} and routing_target = ${OPERATOR}
      and kind in (${kinds})
      and filed_by_agent_id like ${`%${request.conversationId}%`}
    order by created_at asc
    limit 50
  `);
  const list = Array.isArray(rows) ? (rows as Row[]) : [];
  return {
    ok: true,
    asks: list.map((row) => toAskRow(row, request.waiterIds[text(row["id"])], blockingWaitDigest)),
  };
}

function lastCause(err: unknown): string {
  return getCauseChain(err).at(-1) ?? String(err);
}

/** {@link readOpenAsks} within {@link LOOKUP_DEADLINE_MS}; every failure becomes a value. */
export async function lookupUnwaitedAsks(
  request: UnwaitedAskRequest,
  read: UnwaitedAskLookup = readOpenAsks,
  deadlineMs: number = LOOKUP_DEADLINE_MS
): Promise<UnwaitedAskLookupResult> {
  const work = read(request).catch(
    // The outer message of a database error is the whole query; the last cause says why.
    (err): UnwaitedAskLookupResult => ({ ok: false, error: lastCause(err) })
  );
  const raced = await runWithDeadline(work, deadlineMs);
  return raced.timedOut
    ? { ok: false, error: `lookup took longer than ${deadlineMs} ms` }
    : raced.value;
}

// ---------------------------------------------------------------------------
// The store of earlier holds
// ---------------------------------------------------------------------------

/** The four file calls the store needs, so that a test can hand it others. */
export interface StoreFs {
  readFileSync(path: string, encoding: "utf8"): string;
  appendFileSync(path: string, data: string): void;
  writeFileSync(path: string, data: string): void;
  mkdirSync(path: string, options: { recursive: true }): unknown;
}

export interface HoldStore {
  /** Throws when the store exists and cannot be read. */
  read(): HoldRecord[];
  add(hold: HoldRecord): void;
}

/**
 * Earlier holds, shared by all chats on this machine. `read` throws rather than reporting
 * nothing: without its history a hold could repeat without end, so the caller must not hold.
 */
export function fileHoldStore(
  dir: string = join(getMinskyStateDirWithOverride(), "turn-end-unwaited-ask"),
  fs: StoreFs = { readFileSync, appendFileSync, writeFileSync, mkdirSync }
): HoldStore {
  const path = join(dir, "holds.jsonl");
  const lines = (): string[] => {
    try {
      return fs.readFileSync(path, "utf8").split("\n").filter(Boolean);
    } catch (err) {
      if ((err as { code?: string }).code === "ENOENT") return [];
      throw err;
    }
  };
  return {
    read() {
      const holds: HoldRecord[] = [];
      for (const line of lines()) {
        try {
          holds.push(JSON.parse(line) as HoldRecord);
        } catch {
          // intentional-swallow: a line cut off by a crash is one lost hold, not a broken store
          continue;
        }
      }
      return holds;
    },
    add(hold) {
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(path, `${JSON.stringify(hold)}\n`);
      const all = lines();
      if (all.length > MAX_STORED_HOLDS)
        fs.writeFileSync(path, `${all.slice(-MAX_STORED_HOLDS / 2).join("\n")}\n`);
    },
  };
}

// ---------------------------------------------------------------------------
// The guard
// ---------------------------------------------------------------------------

export interface UnwaitedAskDeps {
  lookup: UnwaitedAskLookup;
  store: HoldStore;
  holdEnabled: boolean;
  entrypoint: string | undefined;
  nowMs: number;
  logEvaluation: (record: Record<string, unknown>, cwd: string) => void;
}

function defaultDeps(): UnwaitedAskDeps {
  return {
    lookup: lookupUnwaitedAsks,
    store: fileHoldStore(),
    holdEnabled: HOLD_ENABLED,
    entrypoint: process.env["CLAUDE_CODE_ENTRYPOINT"],
    nowMs: Date.now(),
    logEvaluation: (record, cwd) =>
      logEvaluationRecord(EVALUATION_LOG_NAME, record, { fallbackCwd: cwd }),
  };
}

/** Guard-dispatcher entry point (GuardModule contract). */
export async function run(
  input: UnwaitedAskStopInput,
  ctx: Pick<DispatchContext, "transcriptLines">,
  overrides: Partial<UnwaitedAskDeps> = {}
): Promise<GuardOutcome | null> {
  const deps = { ...defaultDeps(), ...overrides };
  // A worker ends with SubagentStop, and a run without a person has nobody to wait for.
  if (input.agent_id || deps.entrypoint === "sdk-cli") return null;

  const started = Date.now();
  let decision: UnwaitedAskDecision;
  try {
    const { lookup, nowMs, store } = deps;
    decision = await decideUnwaitedAsks({
      input,
      lines: ctx.transcriptLines ?? [],
      lookup,
      holds: input.stop_hook_active === true ? [] : store.read(),
      nowMs,
    });
    if (decision.outcome === "hold" && deps.holdEnabled) {
      // Stored before it is given: a hold that cannot be counted could repeat without end.
      store.add({
        at: nowMs,
        conversationId: input.session_id,
        askIds: decision.coveredIds ?? decision.asks.map((ask) => ask.id),
      });
    }
  } catch (err) {
    decision = quiet("could-not-look", lastCause(err));
  }

  const held = decision.outcome === "hold" && deps.holdEnabled;
  const record: Record<string, unknown> = {
    source: "live",
    channel: "stop",
    timestamp: new Date(deps.nowMs).toISOString(),
    session_id: input.session_id,
    stop_hook_active: input.stop_hook_active === true,
    outcome: decision.outcome,
    held,
    detail: decision.detail,
    // Ids only: no title, no question, no receipt.
    askIds: decision.asks.map((ask) => ask.shortId || ask.id),
    askUuids: decision.asks.map((ask) => ask.id),
    more: decision.more,
    withoutReceipt: decision.withoutReceipt ?? [],
    durationMs: Date.now() - started,
    entrypoint: deps.entrypoint,
    backgroundTasks: Array.isArray(input.background_tasks) ? input.background_tasks.length : null,
  };
  deps.logEvaluation(record, input.cwd);
  if (decision.outcome === "silent") return null;
  return { calibration: record, ...(held ? { additionalContext: decision.text } : {}) };
}
