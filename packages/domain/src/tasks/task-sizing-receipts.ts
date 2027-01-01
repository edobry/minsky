import { z } from "zod";
import { SYNTHETIC_MODEL_SENTINEL } from "../ai/dispatch-models";
import type { Launch } from "./task-sizing-feedback";
export const implementer = "implementer";

export function parseUsageLine(line: string): Record<string, unknown> | null {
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

const count = z.int().nonnegative();
export const codexCharge = z.object({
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
export type Json = Record<string, unknown>;
export const object = (value: unknown): Json | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined;

export const uuid = /\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi;
const taskNumber = /\bmt#\d+\b/g;
const operation =
  /^mcp__minsky__(?:session_\w+|tasks_(?:spec_\w+|status_\w+|get|edit)|validate_(?:typecheck|lint))$/;
const literalCall =
  /\btools\.(mcp__minsky__\w+)\s*\(\s*\{\s*["']?(sessionId|session|taskId|task)["']?\s*:\s*["']([^"'\s]+)["']/g;

export function claudeTargets(block: Json): string[] {
  const args = object(block.input);
  if (!args || typeof block.name !== "string" || !operation.test(block.name)) return [];
  return [args.task, args.taskId, args.session, args.sessionId].filter(
    (v): v is string => typeof v === "string"
  );
}

// Never evaluate code. Only recognize a literal addressed operation. Arbitrary
// references, task lists, comments and tool outputs don't establish a target.
export function codexTargets(call: Json, writesOnly = false): string[] {
  if (call.type === "function_call" && typeof call.arguments === "string") {
    if (writesOnly && !isWrite(String(call.name))) return [];
    return claudeTargets({ name: call.name, input: parseUsageLine(call.arguments) });
  }
  if (call.name !== "exec" || typeof call.input !== "string") return [];
  const args = call.input;
  const matches = [...args.matchAll(literalCall)];
  if (matches.length !== 1 || !operation.test(matches[0]?.[1] ?? "")) return [];
  if (writesOnly && !isWrite(matches[0]?.[1] ?? "")) return [];
  const target = matches[0]?.[3];
  if (
    !target ||
    !/^\s*(?:(?:const|let|var)\s+\w+\s*=\s*|text\(\s*\(?\s*)?await\s*$/.test(
      args.slice(0, matches[0]?.index)
    )
  )
    return [];
  if ((args.match(/\btools\./g) ?? []).length !== 1) return [];
  if (writesOnly) return [target];
  return [target, ...(args.match(taskNumber) ?? []), ...(args.match(uuid) ?? [])];
}

/** Additional literal addresses are a veto only. They can come after other
 * arguments or from a second call, neither of which proves work by itself. */
export function codexWriteReferences(call: Json) {
  if (call.name !== "exec" || typeof call.input !== "string") return [];
  const calls = call.input.matchAll(/\btools\.(mcp__minsky__\w+)\s*\(\s*\{([^{}]*)\}/g);
  const refs: string[] = [];
  for (const [, name, args] of calls) {
    if (!name || !args || !isWrite(name)) continue;
    const addresses = args.matchAll(
      /(?:^|,)\s*["']?(?:sessionId|session|taskId|task)["']?\s*:\s*["']([^"'\s]+)["']/g
    );
    for (const [, ref] of addresses) if (ref) refs.push(ref);
  }
  return refs;
}

function isWrite(name: string) {
  return /^mcp__minsky__session_(?:commit|write_file|search_replace|edit_file|pr_create)$/.test(
    name
  );
}

/** Only the harness can emit execution events. These carry resolved arguments
 * even for tool calls made through a variable or a helper. Inspect no output. */
export function execution(data: Json, thread: string, turn: string | undefined) {
  const item = object(data.item);
  if (
    !turn ||
    data.thread_id !== thread ||
    data.turn_id !== turn ||
    data.type !== "item_completed" ||
    item?.type !== "McpToolCall" ||
    item.server !== "minsky" ||
    typeof item.tool !== "string"
  )
    return;
  const name = `mcp__minsky__${item.tool}`;
  const refs = claudeTargets({ name, input: item.arguments });
  return {
    refs,
    scoped:
      /^(?:session_|validate_|tasks_(?:status_set|edit|spec_(?:edit|set|search_replace)))/.test(
        item.tool
      ),
    write: item.status === "completed" && isWrite(name),
    completed: item.status === "completed",
  };
}

// Claude Code emits this local error notice as an assistant snapshot.
// A missing or zero-usage response of any other kind still invalidates the run.
const zero = z.literal(0);
export const synthetic = z.object({
  isApiErrorMessage: z.literal(true),
  message: z.object({
    model: z.literal(SYNTHETIC_MODEL_SENTINEL),
    usage: z.object({
      input_tokens: zero,
      output_tokens: zero,
      cache_creation_input_tokens: zero,
      cache_read_input_tokens: zero,
      iterations: z.array(z.never()).length(0).nullish(),
      cache_creation: z
        .object({ ephemeral_1h_input_tokens: zero, ephemeral_5m_input_tokens: zero })
        .nullish(),
    }),
  }),
});

const spawnMeta = z.object({
  agentType: z.literal(implementer),
  toolUseId: z.string().min(1),
  finished: z.literal(true),
});
const userMessage = z.object({ content: z.string() });
const toolCall = z.object({
  type: z.literal("tool_use"),
  name: z.string(),
  input: z.record(z.string(), z.unknown()),
});

/** The spawn table supplies an assignment, not an execution or stop time.
 * Independently check the sidechain and its terminal handback. A second
 * instruction can be a resume with new scope, so never join across it. */
export function completedSpawn(
  taskId: string,
  launch: Launch,
  lines: string[],
  meta: string | null
) {
  const info = spawnMeta.safeParse(meta && parseUsageLine(meta));
  if (!info.success || info.data.toolUseId !== launch.spawnTool || !launch.workspace) return null;
  let assigned = false;
  let worked = false;
  let ended: number | null = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    const row = parseUsageLine(line);
    if (!row) return null;
    if (row.type !== "user" && row.type !== "assistant") continue;
    if (row.agentId !== launch.agent || row.sessionId !== launch.parent || row.isSidechain !== true)
      return null;
    const time = Date.parse(String(row.timestamp));
    if (!Number.isFinite(time) || time < launch.started) return null;
    if (row.type === "user") {
      const instruction = userMessage.safeParse(row.message);
      if (!instruction.success || row.isMeta === true) continue;
      const prompt = instruction.data.content;
      if (
        assigned ||
        !prompt.match(uuid)?.includes(launch.workspace) ||
        !prompt.match(/\bmt#\d+\b/g)?.includes(taskId)
      )
        return null;
      assigned = true;
      continue;
    }
    if (!assigned || (ended !== null && launch.ended === null)) return null;
    // Workers can hand back more than once. Only the stop for this exact
    // tool call can confirm the end when there is later assistant activity.
    ended = null;
    const msg = row.message as { content?: unknown } | undefined;
    if (!Array.isArray(msg?.content)) return null;
    for (const block of msg.content) {
      const call = toolCall.safeParse(block);
      if (!call.success) continue;
      const { name, input } = call.data;
      if (name === "SubagentHandback") ended = time;
      if (!name.startsWith("mcp__minsky__session_")) continue;
      for (const id of [input.sessionId, input.session]) {
        if (id == null) continue;
        if (id !== launch.workspace) return null;
        if (isWrite(name)) worked = true;
      }
      for (const task of [input.task, input.taskId]) {
        if (task == null) continue;
        if (task !== taskId) return null;
        if (isWrite(name)) worked = true;
      }
    }
  }
  if (!worked || ended === null || (launch.ended !== null && launch.ended < ended)) return null;
  return launch.ended ?? ended;
}

/** Even a correctly named invocation may perform work in several workspaces.
 * Older launches lack a workspace ID. A second distinct write is still observable. */
export function conflictingWrites(row: Json, taskId: string, workspaces: Set<string>) {
  const content = object(row.message)?.content;
  if (!Array.isArray(content)) return false;
  for (const item of content) {
    const block = object(item);
    if (block?.type !== "tool_use" || typeof block.name !== "string" || !isWrite(block.name))
      continue;
    const args = object(block.input);
    if (!args) return true;
    for (const id of [args.task, args.taskId]) {
      if (id != null && id !== taskId) return true;
    }
    for (const target of [args.sessionId, args.session]) {
      if (typeof target === "string") workspaces.add(target);
    }
  }
  return workspaces.size > 1;
}
