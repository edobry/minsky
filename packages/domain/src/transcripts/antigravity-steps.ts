/**
 * One conversation's supplied Antigravity transcript_full steps, app or CLI.
 * The observed fields are step_index, created_at, type, source, status, content,
 * tool_calls (name and args), model and tokens. The two sources can overlap.
 * Compare full JSON values within a conversation, including unprojected fields.
 * Object key order and whitespace are immaterial. Identical occurrences cannot
 * be distinguished from replay. Output order is first occurrence, not step_index.
 *
 * The optional origin/provenance.kind marks, explicit PEER/WORKER/HOOK sources,
 * step_id, call IDs and outcomes below are caller-supplied evidence conventions.
 * They are not assumed to be emitted by either harness. Supply only trusted
 * annotations. USER_EXPLICIT can start a worker, and text is never provenance.
 * GENERIC carries a potential result. No inference from adjacency or status.
 *
 * Reject missing types, non-JSON values, unsafe integers, duplicate members in
 * JSON lines and numeric tokens that cannot round-trip as JS numbers.
 * Already parsed objects cannot reveal prior rounding or discarded members. Whatever no member of
 * a step or call holds as it was goes to its `fields`: unknown names, values of another form, and
 * the list of calls when an entry of it could not be read.
 * Times and argument strings are opaque. No redaction or storage happens here.
 */
import { createHash } from "node:crypto";
import { parseJsonlLine } from "./transcript-line-fields";

type Fields = Record<string, unknown>;
type Role = "user" | "assistant" | "system" | "tool" | "unknown";
type Origin = Exclude<Role, "user"> | "human" | "peer" | "worker" | "hook";

export interface AntigravityCall {
  name: string;
  id?: string;
  conflictingIds?: string[];
  input?: unknown;
  status?: string;
  outcome?: unknown;
  /** Members of the entry that no other member holds as they were. */
  fields?: Fields;
}
type Result =
  | { linked: false; callId?: string; conflictingIds?: string[] }
  | { linked: true; callId: string; callStep: string; callIndex: number };

const PLANNER_RESPONSE = "PLANNER_RESPONSE";
const CHECKPOINT = "CHECKPOINT";

/** Look up model and time on the step. Null means missing or unusable, including on a final row. */
export interface AntigravityUsage {
  stepKey: string;
  type: typeof PLANNER_RESPONSE | typeof CHECKPOINT;
  completed: boolean;
  inputTokens: number | null;
  cacheReadTokens: number | null;
  outputTokens: number | null;
}

function tokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export interface AntigravityStep {
  key: string;
  type: string;
  role: Role;
  origin: Origin;
  stepIndex?: number;
  stepId?: string;
  id?: string;
  createdAt?: string;
  source?: string;
  status?: string;
  content?: unknown;
  outcome?: unknown;
  model?: unknown;
  tokens?: unknown;
  /** Fields of the record that no other member holds, under their own names. */
  fields?: Fields;
  calls: AntigravityCall[];
  /** Entries of `tool_calls` that could not be read. Absent when there are none. */
  unreadCalls?: number;
  result?: Result;
}

function object(value: unknown): value is Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function label(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

// Preserve null vs absent, nested member values and array order. Reject values
// outside the JSON data model instead of collapsing them onto a valid record.
function canonical(value: unknown): unknown {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" &&
      Number.isFinite(value) &&
      !Object.is(value, -0) &&
      (!Number.isInteger(value) || Number.isSafeInteger(value)))
  )
    return value;
  if (Array.isArray(value)) return Array.from(value, canonical);
  if (
    object(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  ) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])])
    );
  }
  throw new Error("Invalid step value");
}

// Compare decimal values without first rounding both sides through Number.
// Moving the decimal point changes only the power of ten, including in 1.0e-1.
function decimal(token: string): string {
  const [mantissa = "", exponent = "0"] = token.split(/[eE]/);
  const [whole = "", fraction = ""] = mantissa.split(".");
  const digits = `${whole}${fraction}`.replace(/^-?0*/, "");
  const sign = token.startsWith("-") ? "-" : "";
  if (!digits) return `${sign}0`;
  let end = digits.length;
  while (digits[end - 1] === "0") end--;
  const power = Number(exponent) - fraction.length + digits.length - end;
  return `${sign}${digits.slice(0, end)}e${power}`;
}

/** JSON.parse checks syntax. Inspect tokens in the original, valid line before
 * using its parsed fields: object construction hides duplicates and rounds numbers.
 * Consume strings whole so quoted braces, digits and escaped keys stay in context. */
function losslessLine(line: string) {
  const parsed = parseJsonlLine(line);
  if (!parsed) return null;
  const objects: Set<string>[] = [];
  const tokens = /("(?:[^"\\]|\\.)*")(\s*:)?|[{}]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  for (const [token, quoted, colon] of line.matchAll(tokens)) {
    if (token === "{") objects.push(new Set());
    else if (token === "}") objects.pop();
    else if (quoted) {
      if (!colon) continue;
      const names = objects.at(-1);
      const key: string = JSON.parse(quoted);
      if (!names || names.has(key)) return null;
      names.add(key);
    } else {
      const number = Number(token);
      if (!Number.isFinite(number) || decimal(token) !== decimal(String(number))) return null;
    }
  }
  return parsed;
}

function decode(record: unknown, conversationId: string) {
  try {
    const row = canonical(typeof record === "string" ? losslessLine(record) : record);
    if (!object(row) || !label(row.type)) return;
    const key = createHash("sha256")
      .update(JSON.stringify([conversationId, row]))
      .digest("hex");
    return { row, key, type: String(row.type) };
  } catch {
    // intentional-swallow: cyclic, excessively deep or non-JSON records count as malformed.
    return;
  }
}

function roleOf(type: string): Role {
  switch (type) {
    case "USER_INPUT":
      return "user";
    case "SYSTEM_MESSAGE":
      return "system";
    case PLANNER_RESPONSE:
      return "assistant";
    case "GENERIC":
      return "tool";
    default:
      return "unknown";
  }
}

function originOf(row: Fields, role: Role): Origin {
  if (role !== "user") return role;
  const marks = new Set<unknown>();
  for (const mark of [row.origin, row.provenance]) {
    if (mark !== undefined) marks.add(object(mark) ? mark.kind : undefined);
  }
  switch (row.source) {
    case undefined:
    case "USER_EXPLICIT":
      break;
    case "PEER":
      marks.add("peer");
      break;
    case "WORKER":
      marks.add("worker");
      break;
    case "HOOK":
      marks.add("hook");
      break;
    default:
      return "unknown";
  }
  const [only] = marks;
  if (marks.size !== 1) return "unknown";
  return only === "human" || only === "worker" || only === "peer" || only === "hook"
    ? only
    : "unknown";
}

const RESULT_KEYS = ["call_id", "tool_call_id"];
const CALL_KEYS = ["id", ...RESULT_KEYS];
/** What a record says that `held` does not say with the same value, under its own names. */
function leftOver(row: Fields, held: Fields): { fields?: Fields } {
  const left = Object.entries(row).filter(
    ([name, value]) => !Object.hasOwn(held, name) || held[name] !== value
  );
  return left.length > 0 ? { fields: Object.fromEntries(left) } : {};
}

/** Count every candidate, even on an unusable call, to avoid spurious uniqueness. */
function identifiers(row: Fields, keys: string[], counts: Map<string, number>) {
  const values = keys.filter((key) => Object.hasOwn(row, key)).map((key) => label(row[key]));
  const ids = [...new Set(values.filter((id) => id !== undefined))];
  for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
  if (ids.length === 1 && !values.includes(undefined)) return { id: ids[0] };
  return ids.length ? { conflictingIds: ids } : {};
}

function optional(row: Fields, key: string) {
  return Object.hasOwn(row, key) ? { [key]: row[key] } : {};
}

/**
 * The call each result answers, by step number. The files carry no call ID: Antigravity numbers
 * the results of an answer's calls right after the answer, in the order of the calls (true for all
 * 6,904 results on one computer, `agy` 1.6.4 and app 2.43.1, December 2026).
 *
 * This is weaker evidence than an ID, so it stays out of `result` and the caller decides whether
 * it is enough. A number that occurs twice ties nothing.
 */
export function callsOfResults(
  steps: readonly AntigravityStep[]
): Map<string, { callStep: string; callIndex: number }> {
  const seen = new Map<number, number>();
  for (const { stepIndex } of steps) {
    if (stepIndex !== undefined) seen.set(stepIndex, (seen.get(stepIndex) ?? 0) + 1);
  }
  const tied = new Map<string, { callStep: string; callIndex: number }>();
  let answer: AntigravityStep | undefined;
  for (const step of steps) {
    if (step.role !== "tool") {
      answer = step.role === "assistant" ? step : undefined;
      continue;
    }
    if (answer?.stepIndex === undefined || step.stepIndex === undefined) continue;
    // A missing entry shifts the places of the others.
    if (answer.unreadCalls) continue;
    if (seen.get(answer.stepIndex) !== 1 || seen.get(step.stepIndex) !== 1) continue;
    const callIndex = step.stepIndex - answer.stepIndex - 1;
    if (answer.calls[callIndex]) tied.set(step.key, { callStep: answer.key, callIndex });
  }
  return tied;
}

/** Pass the entire batch together so a later conflicting ID can invalidate a link. */
export function readAntigravitySteps(conversationId: string, records: Iterable<unknown>) {
  if (!label(conversationId)) throw new Error("Missing Antigravity conversation identity");
  const seen = new Set<string>();
  const steps: AntigravityStep[] = [];
  const usage: AntigravityUsage[] = [];
  const diagnostics = { malformed: 0, replayed: 0 };
  const callCounts = new Map<string, number>();
  const resultCounts = new Map<string, number>();
  const positions = new Map<string, { callStep: string; callIndex: number }>();
  for (const record of records) {
    const decoded = decode(record, conversationId);
    if (!decoded) {
      diagnostics.malformed++;
      continue;
    }
    const { row, key, type } = decoded;
    if (seen.has(key)) {
      diagnostics.replayed++;
      continue;
    }
    seen.add(key);
    if (type === PLANNER_RESPONSE || type === CHECKPOINT) {
      usage.push({
        stepKey: key,
        type,
        completed: row.status === "DONE",
        inputTokens: tokenCount(row.input_tokens),
        cacheReadTokens: tokenCount(row.cache_read_tokens),
        outputTokens: tokenCount(row.output_tokens),
      });
    }
    const role = roleOf(type);
    const calls: AntigravityCall[] = [];
    let unreadCalls = 0;
    if (Array.isArray(row.tool_calls)) {
      for (const item of row.tool_calls) {
        if (!object(item)) {
          unreadCalls++;
          continue;
        }
        const identity = identifiers(item, CALL_KEYS, callCounts);
        const name = label(item.name);
        if (!name) {
          unreadCalls++;
          continue;
        }
        if (identity.id && role === "assistant")
          positions.set(identity.id, { callStep: key, callIndex: calls.length });
        const status = label(item.status);
        calls.push({
          name,
          ...identity,
          ...(Object.hasOwn(item, "args") ? { input: item.args } : {}),
          ...(status ? { status } : {}),
          ...optional(item, "outcome"),
          ...leftOver(item, {
            ...{ name, status, args: item.args, outcome: item.outcome },
            ...Object.fromEntries(CALL_KEYS.map((key) => [key, identity.id])),
          }),
        });
      }
    }
    const step: AntigravityStep = {
      key,
      type,
      role,
      origin: originOf(row, role),
      calls,
      ...(unreadCalls ? { unreadCalls } : {}),
      stepIndex:
        typeof row.step_index === "number" &&
        Number.isSafeInteger(row.step_index) &&
        row.step_index >= 0
          ? row.step_index
          : undefined,
      stepId: label(row.step_id),
      id: label(row.id),
      createdAt: label(row.created_at),
      source: label(row.source),
      status: label(row.status),
      ...optional(row, "content"),
      ...optional(row, "model"),
      ...optional(row, "tokens"),
      ...optional(row, "outcome"),
    };
    let resultId: string | undefined;
    if (role === "tool") {
      const { id, ...rest } = identifiers(row, RESULT_KEYS, resultCounts);
      resultId = id;
      step.result = { linked: false, ...(id ? { callId: id } : {}), ...rest };
    }
    const held: Fields = {
      ...{ type, step_index: step.stepIndex, step_id: step.stepId, id: step.id },
      ...{ created_at: step.createdAt, source: step.source, status: step.status },
      ...{ content: row.content, model: row.model, tokens: row.tokens, outcome: row.outcome },
      ...Object.fromEntries(RESULT_KEYS.map((key) => [key, resultId])),
      // Each call holds what its entry said. An entry that could not be read leaves the list here.
      ...(Array.isArray(row.tool_calls) && !unreadCalls ? { tool_calls: row.tool_calls } : {}),
    };
    Object.assign(step, leftOver(row, held));
    steps.push(step);
  }
  for (const step of steps) {
    const id = step.result?.callId;
    if (!id || callCounts.get(id) !== 1 || resultCounts.get(id) !== 1) continue;
    const position = positions.get(id);
    if (position) step.result = { linked: true, callId: id, ...position };
  }
  return { steps, diagnostics, usage };
}
