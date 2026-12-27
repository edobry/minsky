import { z } from "zod";
import { createFileAccumulator, dedupeMessages, weighMessage } from "../capacity/transcript-usage";
import { priceFor } from "../capacity/transcript-usage-prices";
import type { FeedbackTask, Launch, WorkerReading } from "./task-sizing-feedback";

import {
  parseUsageLine,
  codexCharge,
  codexTargets,
  codexWriteReferences,
  execution,
  uuid,
  object,
  implementer,
  synthetic,
  completedSpawn,
  conflictingWrites,
} from "./task-sizing-receipts";

const role = z.enum([implementer, "worker"]);
const metadata = z.object({
  type: z.literal("session_meta"),
  payload: z.object({
    id: z.uuid(),
    timestamp: z.string(),
    agent_role: role,
    parent_thread_id: z.uuid(),
    source: z.object({
      subagent: z.object({
        thread_spawn: z.object({ parent_thread_id: z.uuid(), agent_role: role }),
      }),
    }),
  }),
});

/** Inspect just the header before loading the body. Reject main, fork and non-implementation work. */
export function codexIdentity(line: string) {
  const parsed = metadata.safeParse(parseUsageLine(line));
  if (!parsed.success) return null;
  const { id, timestamp, parent_thread_id: owner, source } = parsed.data.payload;
  const started = Date.parse(timestamp);
  if (
    owner !== source.subagent.thread_spawn.parent_thread_id ||
    parsed.data.payload.agent_role !== source.subagent.thread_spawn.agent_role ||
    owner === id ||
    !Number.isFinite(started)
  )
    return null;
  return { id, owner, started, role: parsed.data.payload.agent_role };
}

interface CodexWorker {
  role: z.infer<typeof role>;
  writes: Set<string>;
  resolvedWrites: Set<string>;
  addresses: Set<string>;
  id: string;
  owner: string;
  started: number;
  ended: number | null;
  ids: Set<string>;
  tasks: Set<string>;
  tokens: number;
  cached: number;
  model: string | null;
  complete: boolean;
  resumed: boolean;
}

function recordReferences(worker: CodexWorker, call: Record<string, unknown>) {
  const args =
    call.type === "custom_tool_call"
      ? call.input
      : call.type === "function_call"
        ? call.arguments
        : undefined;
  if (typeof args !== "string") return;
  for (const ref of codexTargets(call, true)) worker.writes.add(ref);
  for (const ref of codexWriteReferences(call)) worker.addresses.add(ref);
  for (const match of args.matchAll(uuid)) worker.ids.add(match[0].toLowerCase());
  for (const match of args.matchAll(/\bmt#\d+\b/g)) worker.tasks.add(match[0]);
}

/** Native receipts carry an owning thread and a response ID. Do not add the
 * cumulative event stream, cached input, reasoning output or inherited parent usage. */
export function parseCodexWorker(lines: Iterable<string>): CodexWorker | null {
  let worker: CodexWorker | undefined;
  const responses = new Map<string, string>();
  const models = new Set<string>();
  let invalid = false;
  let active = false;
  let started = false;
  let turn: string | undefined;
  let latestCharge = -Infinity;
  let finished = false;
  for (const line of lines) {
    if (!line.trim()) continue;
    if (!worker) {
      const identity = codexIdentity(line);
      if (!identity) return null;
      worker = {
        ...identity,
        ended: null,
        ids: new Set(),
        writes: new Set(),
        resolvedWrites: new Set(),
        addresses: new Set(),
        tasks: new Set(),
        tokens: 0,
        cached: 0,
        model: null,
        complete: false,
        resumed: false,
      };
      continue;
    }
    const item = parseUsageLine(line);
    if (!item) {
      invalid = true;
      continue;
    }
    const payload = item.payload;
    if (!payload || typeof payload !== "object") continue;
    const data = payload as Record<string, unknown>;
    if (item.type === "session_meta") invalid = true;
    if (item.type === "event_msg") {
      if (data.type === "task_started") {
        worker.ended = null;
        worker.resumed = started;
        started = true;
        turn = typeof data.turn_id === "string" ? data.turn_id : undefined;
        active = true;
        finished = false;
      }
      if (active && data.type === "item_completed") {
        const action = execution(data, worker.id, turn);
        if (action?.scoped) {
          for (const id of action.refs) {
            worker.addresses.add(id);
            if (action.write) worker.resolvedWrites.add(id);
          }
        }
      }
      if (data.type === "task_complete" && active) {
        const at = Date.parse(String(item.timestamp));
        // Older rollouts don't include a turn id on the completion. Never
        // let a conflicting or backdated completion certify a newer charge.
        const mismatch = data.turn_id != null && data.turn_id !== turn;
        if (mismatch || !Number.isFinite(at) || at < worker.started || at < latestCharge)
          invalid = true;
        worker.ended = !invalid ? at : null;
        finished = true;
        active = false;
      }
      if (data.type === "turn_aborted") {
        active = false;
        finished = false;
      }
    }
    if (active && item.type === "response_item") recordReferences(worker, data);
    if (item.type !== "token_usage_record" || data.thread_id !== worker.id) continue;
    const at = Date.parse(String(item.timestamp));
    if (!active || data.turn_id !== turn || !Number.isFinite(at) || at < worker.started)
      invalid = true;
    latestCharge = Math.max(latestCharge, at);
    const parsed = codexCharge.safeParse(data);
    if (!parsed.success) {
      invalid = true;
      continue;
    }
    const { model, usage, thread_token_usage: total, response_id: key } = parsed.data;
    const signature = JSON.stringify(parsed.data);
    if (responses.has(key)) {
      if (responses.get(key) !== signature) invalid = true;
      continue;
    }
    responses.set(key, signature);
    models.add(model);
    worker.tokens += usage.total_tokens;
    worker.cached += usage.cached_input_tokens;
    if (
      usage.input_tokens + usage.output_tokens !== usage.total_tokens ||
      usage.cached_input_tokens > usage.input_tokens ||
      worker.tokens !== total.total_tokens
    )
      invalid = true;
  }
  if (!worker) return null;
  worker.model = models.size === 1 ? ([...models][0] ?? null) : null;
  worker.complete = !worker.resumed && finished && !invalid && !!worker.model && worker.tokens > 0;
  return worker;
}

/** Inferred attribution. A task number in a prompt or a creator link on its
 * own is insufficient. The child must actually reference one workspace in tool
 * inputs, name its task and descend from the corresponding creator. */
export function linkCodexWorkers(
  tasks: FeedbackTask[],
  parsed: (CodexWorker | null)[],
  disputed: ReadonlySet<string> = new Set()
): Map<string, WorkerReading[]> {
  const byChild = new Map<string, WorkerReading[]>();
  const competitors = new Map<Launch, Set<string>>();
  const inferred = new Map<WorkerReading, Launch>();
  for (const worker of parsed) {
    if (!worker) continue;
    const readings = byChild.get(worker.id) ?? [];
    byChild.set(worker.id, readings);
    const matched = tasks.flatMap((t) =>
      t.workspaces
        .filter((w) => worker.ids.has(w.id) && worker.started <= (t.through ?? Infinity))
        .map((w) => ({ taskId: t.taskId, launches: t.launches, ...w }))
    );
    const multiple = new Set(matched.map((m) => m.id)).size > 1;
    for (const m of matched) {
      if (m.owner !== worker.owner || worker.started < m.started || !worker.tasks.has(m.taskId))
        continue;
      // A task in a spec or code example is weak evidence. Only the actual
      // execution of a write on this workspace can resolve extra mentions.
      // A conflicting execution counts even outside the report's date range.
      const executed = worker.resolvedWrites.has(m.id);
      // Resolved events can settle a prose reference, never a contradictory
      // write whose completion may be missing. Keep disputed copies out of
      // the totals even when just one of them names an in-scope workspace.
      const conflict = [...worker.addresses, ...worker.writes].some(
        (ref) => ref !== m.id && ref !== m.taskId
      );
      const ambiguous = multiple || conflict || (worker.tasks.size !== 1 && !executed);
      // "worker" is also used for investigations. Without a dedicated
      // implementation dispatch and actual work, leave it unassigned.
      const generic = worker.role !== implementer;
      const pending = m.launches.filter(
        (l) =>
          l.workspace === m.id &&
          l.started >= m.started &&
          l.started <= worker.started &&
          !l.parent &&
          !l.agent &&
          l.ended === null
      );
      const worked = [m.id, m.taskId].some(
        (ref) => worker.resolvedWrites.has(ref) || worker.writes.has(ref)
      );
      if (generic && (pending.length !== 1 || !worked)) continue;
      const dispatch = pending.length === 1 ? pending[0] : undefined;
      if (dispatch) {
        const claims = competitors.get(dispatch) ?? new Set<string>();
        claims.add(worker.id);
        competitors.set(dispatch, claims);
      }
      const existing = readings.find((r) => r.taskId === m.taskId);
      if (existing) {
        // Never let the order of the archives move a disputed attempt past
        // a later, successful one and thereby promote the retry to first.
        existing.started = Math.min(existing.started, worker.started);
        continue;
      }
      if (disputed.has(worker.id)) {
        readings.push({
          taskId: m.taskId,
          source: "codex",
          started: worker.started,
          ended: null,
          state: "ambiguous",
          model: null,
          tokens: null,
          cached: null,
          weighted: null,
        });
        continue;
      }
      const measured = worker.complete && !ambiguous;
      const reading: WorkerReading = {
        taskId: m.taskId,
        source: "codex",
        ...(generic && { attribution: "dispatch-workspace" as const }),
        ...(!generic && executed && worker.tasks.size > 1 && { attribution: "execution" as const }),
        started: worker.started,
        ended: worker.complete || worker.resumed ? worker.ended : null,
        model: worker.model,
        state: ambiguous
          ? "ambiguous"
          : worker.resumed && worker.ended !== null
            ? "resumed"
            : measured
              ? "complete"
              : "incomplete",
        tokens: measured ? worker.tokens : null,
        cached: measured ? worker.cached : null,
        weighted: null,
      };
      readings.push(reading);
      if (generic && dispatch) inferred.set(reading, dispatch);
    }
  }
  // A generic child is inferred from a dispatch. A competing child invalidates
  // that inference in both scan orders, even across active and archived files.
  for (const [reading, dispatch] of inferred) {
    if (competitors.get(dispatch)?.size === 1) continue;
    reading.state = "ambiguous";
    reading.tokens = null;
    reading.cached = null;
  }
  return byChild;
}

/** Direct attribution from the named invocation. Worker files may be resumed.
 * Restrict the recount to the first recorded window for each invocation. */
export function readClaudeWorker(
  taskId: string,
  launch: Launch,
  lines: Iterable<string> | null,
  meta: string | null = null
): WorkerReading {
  const { agent, parent, started } = launch;
  const input = lines === null ? null : Array.isArray(lines) ? lines : [...lines];
  const ended =
    launch.spawnTool != null ? completedSpawn(taskId, launch, input ?? [], meta) : launch.ended;
  const result: WorkerReading = {
    taskId,
    source: "claude",
    ...(launch.spawnTool != null && { attribution: "spawn" as const }),
    started,
    ended,
    state: "missing",
    model: null,
    tokens: null,
    cached: null,
    weighted: null,
  };
  if (!agent || !parent || input === null) return result;
  result.state = "incomplete";
  if (ended === null || ended < started) return result;
  const file = createFileAccumulator();
  const workspaces = new Set<string>(launch.workspace ? [launch.workspace] : []);
  for (const line of input) {
    if (!line.trim()) continue;
    const row = parseUsageLine(line);
    if (!row) return result;
    if (row.type !== "assistant") continue;
    const timestamp = Date.parse(String(row.timestamp));
    if (!Number.isFinite(timestamp)) return result;
    if (timestamp < started || timestamp > ended) continue;
    if (row.sessionId !== parent || row.agentId !== agent) return { ...result, state: "ambiguous" };
    if (row.isApiErrorMessage === true && synthetic.safeParse(row).success) continue;
    if (conflictingWrites(row, taskId, workspaces)) return { ...result, state: "ambiguous" };
    const id = object(row.message)?.id;
    if (typeof id !== "string" || !id) return result;
    file.push(line);
  }
  const data = file.finish();
  const messages = dedupeMessages([
    {
      ...data,
      id: agent,
      kind: "worker",
      order: 0,
      agentType: implementer,
      metaModel: null,
      metaFinished: true,
    },
  ]);
  if (
    !messages.length ||
    data.unreadableLines ||
    messages.length !== new Set(data.snapshots.map((m) => m.messageId)).size
  )
    return result;
  const models = new Set(messages.map((m) => m.model));
  const model = messages[0]?.model;
  if (!model || models.size !== 1 || !priceFor(model)) return result;
  let tokens = 0,
    weighted = 0,
    cached = 0;
  for (const message of messages) {
    const amount = weighMessage(message);
    if (amount === null) return result;
    tokens += message.input + message.output + message.cacheWrite + message.cacheRead;
    cached += message.cacheRead;
    weighted += amount;
  }
  return { ...result, state: "complete", model, tokens, cached, weighted };
}
