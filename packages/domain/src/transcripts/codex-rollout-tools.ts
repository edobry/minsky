import { scrubValueDeep } from "./credential-scrubber";
import { parseJsonlLine, readField } from "./transcript-line-fields";
import type { RawTurnLine } from "./transcript-source";

const FUNCTION = "function_call";
const CUSTOM = "custom_tool_call";
const RESULT = "tool_result";
const USE = "tool_use";
const UNKNOWN = "unknown";
const SUCCESS = "success";
const ERROR = "error";
const RETURN = "codex_tool_output";
const CALL_ID = "call_id";
const CODEX_TYPE = "codex_type";

function label(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value === value.trim()
    ? value
    : undefined;
}

// The storage scrubber handles credential-shaped strings. Also mask explicit
// password fields in tool JSON before turning them into searchable projections.
function filtered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(filtered);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      /password|passwd|passphrase/i.test(key) ? "[REDACTED]" : filtered(item),
    ])
  );
}

function visible(value: unknown): unknown {
  if (typeof value !== "string") return filtered(value);
  const json = parseJsonlLine(value);
  if (!json) return value;
  const clean = filtered(json);
  return Bun.deepEquals(json, clean) ? value : JSON.stringify(clean);
}

// Only top-level outcome fields are evidence. Text such as "ok", the presence
// of output, or a completed call record does not establish a successful result.
function outcomeOf(payload: unknown) {
  const evidence: Record<string, unknown> = {};
  const votes = new Set<string>();
  for (const key of ["is_error", SUCCESS, "status", "exit_code"]) {
    const value = readField(payload, key);
    if (value === undefined) continue;
    if (typeof value === "boolean" || typeof value === "string" || typeof value === "number")
      evidence[key] = value;
    if (key === "is_error" && typeof value === "boolean") votes.add(value ? ERROR : SUCCESS);
    else if (key === SUCCESS && typeof value === "boolean") votes.add(value ? SUCCESS : ERROR);
    else if (key === "exit_code" && Number.isSafeInteger(value))
      votes.add(value === 0 ? SUCCESS : ERROR);
    else if (key === "status" && value === SUCCESS) votes.add(SUCCESS);
    else if (key === "status" && (value === ERROR || value === "failed")) votes.add(ERROR);
    else votes.add(UNKNOWN);
  }
  const outcome = votes.size === 1 ? [...votes][0] : UNKNOWN;
  return { outcome, evidence };
}

/** Storage only. Keep item IDs separate from the call ID and the synthetic line UUID. */
export function suppliedTool(payload: unknown): RawTurnLine | undefined {
  const type = readField(payload, "type");
  const id = label(readField(payload, CALL_ID));
  const rawName = readField(payload, "name");
  const name = label(rawName);
  const item = label(readField(payload, "id"));
  const source = { codex_type: type, ...(item ? { codex_item_id: item } : {}) };
  if (type === FUNCTION || type === CUSTOM) {
    const raw = readField(payload, type === FUNCTION ? "arguments" : "input");
    const input = type === FUNCTION && typeof raw === "string" ? parseJsonlLine(raw) : raw;
    const valid =
      name &&
      (type === FUNCTION
        ? !!input && typeof input === "object" && !Array.isArray(input)
        : typeof input === "string");
    // A malformed repeated call must still invalidate a possible match by ID.
    if (!valid && !id) return undefined;
    const block = valid
      ? { ...source, type: USE, ...(id ? { id } : {}), name, input: visible(input) }
      : { ...source, type: "codex_invalid_call", call_id: id };
    return { type: "assistant", message: { content: [block] } };
  }
  if (!id || (type !== "function_call_output" && type !== "custom_tool_call_output"))
    return undefined;
  const output = readField(payload, "output");
  const valid = output !== undefined && output !== null && (rawName === undefined || !!name);
  const block = {
    ...source,
    type: RETURN,
    call_id: id,
    ...(name ? { name } : {}),
    ...(valid ? { content: visible(output), ...outcomeOf(payload) } : { outcome: UNKNOWN }),
  };
  return { type: "user", origin: { kind: RESULT }, message: { content: [block] } };
}

/**
 * Link after removing copied continuation prefixes. Never use adjacency, item
 * IDs or fabricated IDs. The event adapter treats a linked result without
 * is_error as success, so retain uncertain outputs as Codex evidence only.
 * All blocks below were freshly allocated by suppliedTool.
 */
export function linkToolResults(lines: RawTurnLine[], reserved: ReadonlySet<string>) {
  const groups = new Map<string, Record<string, unknown>[]>();
  for (const line of lines) {
    const content = readField(line.message, "content");
    if (!Array.isArray(content)) continue;
    const block = content[0] as Record<string, unknown> | undefined;
    if (!block?.[CODEX_TYPE]) continue;
    const id = label(block.type === USE ? block.id : block[CALL_ID]);
    if (!id || reserved.has(id)) continue;
    const group = groups.get(id) ?? [];
    group.push(block);
    groups.set(id, group);
  }
  for (const [id, group] of groups) {
    const [call, result] = group;
    if (group.length !== 2 || call?.type !== USE || result?.type !== RETURN) continue;
    if (
      result[CODEX_TYPE] !== `${call[CODEX_TYPE]}_output` ||
      (result.name && result.name !== call.name)
    )
      continue;
    if (result.outcome !== SUCCESS && result.outcome !== ERROR) continue;
    // Don't manufacture a common identifier through downstream scrubbing.
    if (!/^[a-zA-Z0-9_.:-]+$/.test(id) || scrubValueDeep(id).redactions.length) continue;
    result.type = RESULT;
    result.tool_use_id = id;
    result.is_error = result.outcome === ERROR;
  }
}
