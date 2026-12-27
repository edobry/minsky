import { z } from "zod";
import { createFileAccumulator, dedupeMessages, weighMessage } from "../capacity/transcript-usage";
import { priceFor } from "../capacity/transcript-usage-prices";
import type { FeedbackTask, Launch, WorkerReading } from "./task-sizing-feedback";

const implementer = "implementer";
const role = z.literal(implementer);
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

function parse(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    // intentional-swallow: a malformed record invalidates the measurement
    return null;
  }
}

/** Inspect just the header before loading the body. Reject main, fork and non-implementation work. */
export function codexIdentity(line: string) {
  const parsed = metadata.safeParse(parse(line));
  if (!parsed.success) return null;
  const { id, timestamp, parent_thread_id: owner, source } = parsed.data.payload;
  const started = Date.parse(timestamp);
  if (
    owner !== source.subagent.thread_spawn.parent_thread_id ||
    owner === id ||
    !Number.isFinite(started)
  )
    return null;
  return { id, owner, started };
}

const count = z.int().nonnegative();
const charge = z.object({
  response_id: z.string().min(1),
  model: z.string().regex(/^(?:gpt-\d+(?:\.\d+)?|codex|o\d+)(?:-[a-z0-9]{1,10}){0,3}$/),
  usage: z.object({
    input_tokens: count,
    output_tokens: count,
    cached_input_tokens: count,
    total_tokens: count,
  }),
  thread_token_usage: z.object({ total_tokens: count }),
});
const uuid = /\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi;

interface CodexWorker {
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
}

function recordReferences(worker: CodexWorker, call: Record<string, unknown>) {
  const args =
    call.type === "custom_tool_call"
      ? call.input
      : call.type === "function_call"
        ? call.arguments
        : undefined;
  if (typeof args !== "string") return;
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
        tasks: new Set(),
        tokens: 0,
        cached: 0,
        model: null,
        complete: false,
      };
      continue;
    }
    const item = parse(line);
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
        active = true;
        finished = false;
      }
      if (data.type === "task_complete" && active) {
        const at = Date.parse(String(item.timestamp));
        worker.ended = Number.isFinite(at) && at >= worker.started ? at : null;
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
    if (!active) invalid = true;
    const parsed = charge.safeParse(data);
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
  worker.complete = finished && !invalid && !!worker.model && worker.tokens > 0;
  return worker;
}

/** Inferred attribution. A task number in a prompt or a creator link on its
 * own is insufficient. The child must actually reference one workspace in tool
 * inputs, name its task and descend from the corresponding creator. */
export function linkCodexWorkers(
  tasks: FeedbackTask[],
  parsed: (CodexWorker | null)[]
): WorkerReading[] {
  const readings: WorkerReading[] = [];
  const seen = new Set<string>();
  for (const worker of parsed) {
    if (!worker || seen.has(worker.id)) continue;
    seen.add(worker.id);
    const matched = tasks.flatMap((t) =>
      t.workspaces.filter((w) => worker.ids.has(w.id)).map((w) => ({ taskId: t.taskId, ...w }))
    );
    const ambiguous = worker.tasks.size !== 1 || new Set(matched.map((m) => m.id)).size > 1;
    for (const m of matched) {
      if (m.owner !== worker.owner || worker.started < m.started || !worker.tasks.has(m.taskId))
        continue;
      const measured = worker.complete && !ambiguous;
      readings.push({
        taskId: m.taskId,
        source: "codex",
        started: worker.started,
        ended: worker.complete ? worker.ended : null,
        model: worker.model,
        state: ambiguous ? "ambiguous" : measured ? "complete" : "incomplete",
        tokens: measured ? worker.tokens : null,
        cached: measured ? worker.cached : null,
        weighted: null,
      });
    }
  }
  return readings;
}

/** Direct attribution from the named invocation. Worker files may be resumed.
 * Restrict the recount to the first recorded window for each invocation. */
export function readClaudeWorker(
  taskId: string,
  launch: Launch,
  lines: Iterable<string> | null
): WorkerReading {
  const { agent, parent, started, ended } = launch;
  const result: WorkerReading = {
    taskId,
    source: "claude",
    started,
    ended,
    state: "missing",
    model: null,
    tokens: null,
    cached: null,
    weighted: null,
  };
  if (!agent || !parent || lines === null) return result;
  result.state = "incomplete";
  if (ended === null || ended < started) return result;
  const file = createFileAccumulator();
  for (const line of lines) {
    if (!line.trim()) continue;
    const row = parse(line);
    if (!row) return result;
    if (row.type !== "assistant") continue;
    const timestamp = Date.parse(String(row.timestamp));
    if (!Number.isFinite(timestamp)) return result;
    if (timestamp < started || timestamp > ended) continue;
    if (row.sessionId !== parent || row.agentId !== agent) return { ...result, state: "ambiguous" };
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
