// What a turn WROTE, read out of its own tool calls: files, task specs, memories.
//
// Used by `retrospective-completeness-detector.ts` (mt#6093). A retrospective
// may stand in a file, a task or a memory instead of the chat, and counts when
// the closing message links it. This module finds those texts and answers
// whether a message links one.
//
// The text comes from the TOOL INPUT, never from disk or the database: a write
// call carries what it wrote. So this is a pure function of the transcript — no
// I/O on the prompt path, and the same turn always reads the same.
//
// Reach, stated per channel:
//   - files: `Write` / `Edit` / the session file tools, and a shell
//     here-document (`cat > path <<EOF`), with a variable assigned in the same
//     command resolved;
//   - tasks: `tasks_create`, `tasks_spec_patch`, `tasks_spec_search_replace`,
//     `tasks_edit`;
//   - memories: `memory_create`, `memory_patch`, `memory_update`.
// NOT seen: a file a subagent or a script wrote, a file copied or moved into
// place, and a shell write in any other form (`printf >`, `tee` without a
// here-document, an editor).

import { safeTruncate } from "@minsky/shared/safe-truncate";
import { extractToolResultText } from "./transcript";
import type { TranscriptLine } from "./transcript";

export interface WrittenArtifact {
  kind: "file" | "task" | "memory";
  /** A path for a file; `mt#N` for a task; `mem#N` (else the uuid) for a memory. */
  ref: string;
  /**
   * Every id the target answers to, when it has more than one: a memory is
   * written by its uuid or its `mem#N` and cited by either, so both link it.
   */
  aliases?: string[];
  /** Everything the turn wrote to it, joined in order. */
  text: string;
}

/** How much of a tool result is kept to find a created id in. */
const RESULT_HEAD_CHARS = 4000;

/** Longest tool input examined. A larger one is skipped, not truncated. */
const MAX_INPUT_CHARS = 400_000;

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

/** Strip an MCP server prefix: `mcp__minsky__tasks_create` -> `tasks_create`. */
function bareToolName(name: string): string {
  const idx = name.lastIndexOf("__");
  return name.startsWith("mcp__") && idx >= 0 ? name.slice(idx + 2) : name;
}

// ---------------------------------------------------------------------------
// Shell here-documents
// ---------------------------------------------------------------------------

const SHELL_WORD = String.raw`"[^"\n]*"|'[^'\n]*'|[^\s<>|;&]+`;
const ASSIGNMENT = new RegExp(String.raw`(?:^|[;\n&])\s*([A-Za-z_]\w*)=(${SHELL_WORD})`, "g");
/** `cat > path <<EOF`, `cat >> path <<'EOF'`, `tee path <<EOF`. */
const WRITE_THEN_DOC = new RegExp(
  String.raw`\b(?:cat\s*>{1,2}|tee\s+(?:-a\s+)?)\s*(${SHELL_WORD})\s*<<-?\s*["']?(\w+)["']?[^\n]*\n`,
  "g"
);
/** `cat <<EOF > path`. */
const DOC_THEN_WRITE = new RegExp(
  String.raw`\bcat\s*<<-?\s*["']?(\w+)["']?\s*>{1,2}\s*(${SHELL_WORD})[^\n]*\n`,
  "g"
);

function unquote(word: string): string {
  const first = word[0];
  if ((first === '"' || first === "'") && word.endsWith(first) && word.length >= 2) {
    return word.slice(1, -1);
  }
  return word;
}

function expandVariables(word: string, vars: Map<string, string>): string {
  return word.replace(/\$\{(\w+)\}|\$(\w+)/g, (whole, braced?: string, bare?: string) => {
    const value = vars.get(braced ?? bare ?? "");
    return value === undefined ? whole : value;
  });
}

function bodyUntil(command: string, from: number, delimiter: string): string | undefined {
  const lines = command.slice(from).split("\n");
  const end = lines.findIndex((line) => line.trim() === delimiter);
  return end < 0 ? undefined : lines.slice(0, end).join("\n");
}

/**
 * Every here-document a shell command writes to a file, with the path's
 * variables resolved where the same command assigns them.
 */
export function extractHeredocWrites(command: string): Array<{ path: string; text: string }> {
  if (typeof command !== "string" || !command.includes("<<")) return [];

  const vars = new Map<string, string>();
  for (const m of command.matchAll(ASSIGNMENT)) {
    const name = m[1];
    const raw = m[2];
    if (name && raw && !raw.startsWith("'")) vars.set(name, expandVariables(unquote(raw), vars));
    else if (name && raw) vars.set(name, unquote(raw));
  }

  const found: Array<{ at: number; path: string; text: string }> = [];
  const take = (m: RegExpMatchArray, word: string | undefined, delimiter: string | undefined) => {
    if (!word || !delimiter || m.index === undefined) return;
    const text = bodyUntil(command, m.index + m[0].length, delimiter);
    if (text === undefined) return;
    const path = word.startsWith("'") ? unquote(word) : expandVariables(unquote(word), vars);
    found.push({ at: m.index, path, text });
  };
  for (const m of command.matchAll(WRITE_THEN_DOC)) take(m, m[1], m[2]);
  for (const m of command.matchAll(DOC_THEN_WRITE)) take(m, m[2], m[1]);

  return found.sort((a, b) => a.at - b.at).map(({ path, text }) => ({ path, text }));
}

// ---------------------------------------------------------------------------
// Tool calls -> artifacts
// ---------------------------------------------------------------------------

const FILE_WRITE_TOOLS = new Set([
  "Write",
  "Edit",
  "session_write_file",
  "session_search_replace",
  "session_edit_file",
]);
const SHELL_TOOLS = new Set(["Bash", "session_exec"]);
const TASK_WRITE_TOOLS = new Set([
  "tasks_create",
  "tasks_spec_patch",
  "tasks_spec_search_replace",
  "tasks_edit",
]);
const MEMORY_WRITE_TOOLS = new Set(["memory_create", "memory_patch", "memory_update"]);

/** The text fields a write call can carry, across the tools above. */
const TEXT_FIELDS = ["content", "new_string", "replace", "text", "spec", "specContent"] as const;

function writtenText(input: Record<string, unknown>): string | undefined {
  const parts = TEXT_FIELDS.map((field) => str(input[field])).filter(
    (value): value is string => value !== undefined
  );
  return parts.length > 0 ? parts.join("\n") : undefined;
}

interface ToolUse {
  id: string | undefined;
  name: string;
  input: Record<string, unknown>;
}

function toolUsesOf(turnLines: TranscriptLine[]): {
  uses: ToolUse[];
  results: Map<string, string>;
} {
  const uses: ToolUse[] = [];
  const results = new Map<string, string>();
  const push = (id: unknown, name: unknown, input: unknown): void => {
    if (typeof name !== "string" || !input || typeof input !== "object") return;
    uses.push({ id: str(id), name: bareToolName(name), input: input as Record<string, unknown> });
  };
  for (const line of turnLines) {
    if (line.type === "tool_use") {
      push((line as Record<string, unknown>)["id"], line.name ?? line.tool_name, line.input);
    }
    const content = line.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content as Array<Record<string, unknown> | null>) {
      if (!block) continue;
      if (block["type"] === "tool_use") push(block["id"], block["name"], block["input"]);
      if (block["type"] === "tool_result" && typeof block["tool_use_id"] === "string") {
        const text = extractToolResultText(block["content"]);
        // Only an id is ever read out of a result, and it stands at its start.
        if (text) results.set(block["tool_use_id"], safeTruncate(text, RESULT_HEAD_CHARS, "head"));
      }
    }
  }
  return { uses, results };
}

/** A JSON field of a tool result, also where the result is JSON inside a string. */
const resultField = (name: string, value: string): RegExp =>
  new RegExp(`\\\\?"${name}\\\\?"\\s*:\\s*\\\\?"(${value})`);
const RESULT_SHORT_ID = resultField("shortId", "mem#\\d+");
const RESULT_UUID = resultField("id", "[0-9a-f-]{36}");

/**
 * Both ids of a written memory, as far as the call shows them. The short
 * number is taken from the result's own `shortId` field; a bare `mem#N`
 * anywhere in the result is trusted only for a create, which has no id of its
 * own to go by — a patched memory's text may cite other memories.
 */
function memoryIds(
  given: string | undefined,
  result: string
): { short: string | undefined; uuid: string | undefined } {
  const givenShort = given !== undefined && /^mem#\d+$/.test(given) ? given : undefined;
  const givenOther = given !== undefined && givenShort === undefined ? given : undefined;
  const short =
    givenShort ??
    RESULT_SHORT_ID.exec(result)?.[1] ??
    (given === undefined ? /\bmem#\d+\b/.exec(result)?.[0] : undefined);
  const uuid = givenOther ?? RESULT_UUID.exec(result)?.[1];
  return { short, uuid };
}

/**
 * Files, task specs and memories the turn wrote, one entry per target, in the
 * order first written. Never throws; a call it cannot read is skipped.
 */
export function collectWrittenArtifacts(turnLines: TranscriptLine[]): WrittenArtifact[] {
  const { uses, results } = toolUsesOf(turnLines);
  const byRef = new Map<string, WrittenArtifact>();
  const add = (
    kind: WrittenArtifact["kind"],
    ref: string | undefined,
    text: string | undefined,
    ids: string[] = []
  ) => {
    if (!ref || !text) return;
    const key = `${kind}:${ref}`;
    const existing = byRef.get(key);
    const aliases = [...new Set([...(existing?.aliases ?? []), ...ids])];
    const more = aliases.length > 1 ? { aliases } : {};
    if (existing) Object.assign(existing, { text: `${existing.text}\n${text}` }, more);
    else byRef.set(key, { kind, ref, text, ...more });
  };

  for (const use of uses) {
    const { name, input } = use;
    const result = use.id ? results.get(use.id) : undefined;

    if (FILE_WRITE_TOOLS.has(name)) {
      const text = writtenText(input);
      if (text && text.length <= MAX_INPUT_CHARS)
        add("file", str(input["file_path"]) ?? str(input["path"]), text);
    } else if (SHELL_TOOLS.has(name)) {
      const command = str(input["command"]);
      if (command && command.length <= MAX_INPUT_CHARS) {
        for (const write of extractHeredocWrites(command)) add("file", write.path, write.text);
      }
    } else if (TASK_WRITE_TOOLS.has(name)) {
      const id = str(input["taskId"]) ?? /\bmt#\d+\b/.exec(result ?? "")?.[0];
      add("task", id, writtenText(input));
    } else if (MEMORY_WRITE_TOOLS.has(name)) {
      const { short, uuid } = memoryIds(str(input["id"]), result ?? "");
      add(
        "memory",
        short ?? uuid,
        writtenText(input),
        [short, uuid].filter((id): id is string => id !== undefined)
      );
    }
  }
  return [...byRef.values()];
}

// ---------------------------------------------------------------------------
// Linking
// ---------------------------------------------------------------------------

/** Shortest file name accepted as a link by itself; a shorter one is too common a word. */
const MIN_LINKING_BASENAME_CHARS = 6;

/**
 * Does `message` tell a reader where `artifact` is? A file counts by its full
 * path or its file name; a task or memory by any of its ids, plain or
 * percent-encoded.
 */
export function isLinked(artifact: WrittenArtifact, message: string): boolean {
  if (!message) return false;
  if (artifact.kind === "file") {
    if (message.includes(artifact.ref)) return true;
    const base = artifact.ref.split("/").pop() ?? "";
    return (
      base.length >= MIN_LINKING_BASENAME_CHARS && base.includes(".") && message.includes(base)
    );
  }
  return [artifact.ref, ...(artifact.aliases ?? [])].some((id) => citesId(id, message));
}

function citesId(id: string, message: string): boolean {
  const m = /^(mt|mem)#(\d+)$/.exec(id);
  if (!m) return message.includes(id);
  return new RegExp(`\\b${m[1]}(?:#|%23)${m[2]}(?!\\d)`).test(message);
}
