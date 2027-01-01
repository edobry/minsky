#!/usr/bin/env bun
// PreToolUse hook: block advancing a task to READY (`tasks_status_set`), binding a session to
// it (`session_start`), or one-call-dispatching an EXISTING task (`tasks_dispatch` with a
// `taskId`, mt#2657) when that task's spec was never surfaced in-session — the "task-hijack"
// bind/advance seam (mt#2515, Seam 1 of mt#2511).
//
// mt#2657 note: `tasks_dispatch` in existing-task mode performs the same advance (walks status
// to READY) and bind (starts a session) internally, IN-PROCESS — as a single harness tool call,
// it would otherwise be invisible to this hook (which is keyed on tool name from a PreToolUse
// event, one per top-level tool call). Guarding `tasks_dispatch` directly is how the one-call
// path composes this guard rather than bypassing it. New-task mode (`title`, no `taskId`) is not
// guarded — there is no pre-existing spec to have skipped reading.
//
// mt#4551 — the ask seam, and why it ADVISES where the three above DENY.
//
// The three tools above are ACTIONS ON a task. `asks_create` / `asks_edit` are
// a RECOMMENDATION ABOUT one: the payload names a task id and the principal
// reads it as a work candidate. The same premise fails there — the session
// never engaged the task's content — with a different remedy, so this leg
// emits `additionalContext` and does not block.
//
// It is advisory rather than deny because the failure modes are asymmetric. An
// unread reference costs a re-read; a denied `asks_create` can strand an
// escalation, including a `severity: "incident"` one, which is the only
// channel that reaches the principal's phone. A flip is operator-reserved per
// ADR-032.
//
// Originating incident (2026-08-25): ask#10163's first revision led with
// "Build the cheap-model triage pilot (mt#3473)", described as approved and
// never built. mt#3473's own spec had recorded, since 2026-08-01, that the
// pilot was measured and killed — 8 of 16 "trivial" pushes carried a real
// BLOCKING finding — and its last line reads "do not implement the
// Summary/Success Criteria above as written". The filing conversation
// (`cbafdfe3-…`) made 20 spec-surfacing reads across 14 distinct task ids;
// mt#3473 was not among them. A status field says where a task sits in the
// lifecycle. Only its body says whether it is still worth doing.
//
// Why the READ and not the verdict: reading the verdict back out of spec prose
// was measured at planning and rejected. A fixed phrase set (`do not
// implement`, `do not build`, `CLOSED as falsified`, …), fences and code spans
// elided, fires on 94 of 897 active tasks with roughly one true positive — it
// cannot separate a verdict on the whole task from a live directive inside one
// ("Out of scope … do not implement"), and 32 of the 94 sit on a line naming a
// DIFFERENT task. That is ADR-024's paraphrase axis, and mt#4168's "key on the
// TOOL CALL, never on a phrase set" is the correction this leg applies. The
// read is machine-recorded, so this leg has no matcher to tune. The residual —
// an agent that reads a falsified spec and recommends it anyway — is mt#4561.
//
// Originating incident: mt#2191 session 935e6a4c (2026-05-31). A Slidev-deck
// publishing session bound itself to the unrelated naming task mt#2191,
// advanced it TODO -> PLANNING -> READY, and shipped the deck under it — without
// EVER calling `tasks_spec_get mt#2191`. The spec was read once, after the
// merge, after DONE; the false DONE is irreversible.
//
// Detection: scan the FULL session transcript for a `tasks_spec_get` (or a
// `tasks_get` with `includeSpec: true`) tool_use whose taskId matches the task
// being advanced/bound. Scanning ALL lines (not a turn slice) sidesteps the
// role=user tool_result turn-boundary hazard (mt#2255 / memory a3e60471: a turn
// slice keyed on user-role lines silently drops earlier tool calls).
//
// Same-transcript authorship credit (mt#2814): a spec-surfacing READ is not
// the only way this session can have engaged a task's identity and content.
// Writing the spec is at least as strong a signal — `tasks_create` (with a
// spec body), `tasks_spec_patch`, and `tasks_spec_search_replace` all require
// the caller to name the target task id and supply content addressed to it.
// `specWasAuthored()` credits these the same as a read. Partial-edit decision
// (spec's open question, resolved here): ANY same-transcript spec_patch /
// search_replace call targeting the task counts, with NO minimum edit size or
// patch-count threshold — see specWasAuthored()'s docstring and
// docs/architecture/hooks/bind-advance-spec-read-guard.md for the rationale.
// Cross-session authorship does NOT count: the same
// resolveTranscriptCandidates() tree-scoping that already isolates the
// spec-READ check to this session's conversation tree isolates the
// spec-AUTHORED check the same way — a prior session's transcript file is
// never a candidate for the CURRENT session's scan.
//
// Subagent-aware resolution (mt#2637): for a background-Agent-dispatched
// subagent, the harness passes `transcript_path` pointing at the PARENT
// session's top-level transcript while the subagent's own tool calls are
// recorded under `<session-dir>/subagents/agent-<agentId>.jsonl` — so the scan
// walks resolveTranscriptCandidates() (given path + per-agent file + sibling
// agent files) instead of the single given file. A spec read (or same-
// transcript authorship) anywhere in the session's conversation tree counts;
// a tree with NO read/authorship still denies.
//
// Fail-open: any error — or a missing transcript — allows the call (exit 0).
// Override: MINSKY_SKIP_SPEC_READ_CHECK=1.
//
// @see mt#2511 — parent (task-hijack guard); mt#2514 — Seam 2 (merge-time)
// @see mt#2637 — subagent transcript_path false-positive fix
// @see mt#2814 — same-transcript spec-authorship credit (this change)
// @see mt#979 — subsumed (this hook adds the spec-read detection mt#979 deemed "too brittle")
// @see .claude/hooks/check-guessed-session-path.ts — PreToolUse deny-class template
// @see .claude/hooks/transcript.ts — parseTranscript / findToolUseInputs /
//      findCreatedResourceIds / resolveTranscriptCandidates

import { COMMAND_TOOL_NAMES, readInput } from "./types";
import { isTruthyEnvValue } from "@minsky/shared/env-flag";
import type { ToolHookInput, HookOutput } from "./types";
import { BIND_ADVANCE_SEAM_STATUS } from "../../packages/domain/src/tasks/workflows";
import {
  parseTranscript,
  readTranscriptSnapshot,
  discoverTranscriptCandidates,
  findToolUseInputs,
  findCreatedResourceIds,
  findToolCallsWithResults,
  resolveTranscriptCandidates,
  type TranscriptLine,
} from "./transcript";
import { recordFireLogEntry } from "./fire-log";
import { splitPipeline, splitTopLevel } from "./command-shape";
import {
  firstPositional,
  hasAnyFlag,
  minskyArgvOf,
  readManifest,
  resolveCommandNode,
  type ManifestNode,
} from "./detect-cli-mcp-substitution";

/** This guard's fire-log identifier (mt#2889, evaluation-loop Phase 1 completion). */
const GUARD_NAME = "check-task-spec-read";

// ---------------------------------------------------------------------------
// Public API / constants
// ---------------------------------------------------------------------------

/** Override env var: set to "1"/"true"/"yes" to allow advancing/binding an unread task. */
export const OVERRIDE_ENV_VAR = "MINSKY_SKIP_SPEC_READ_CHECK";

/** Tools whose result surfaces a task's spec body into the transcript. */
export const SPEC_GET_TOOL = "mcp__minsky__tasks_spec_get";
export const TASKS_GET_TOOL = "mcp__minsky__tasks_get";

/**
 * Tools whose CALL is same-transcript spec AUTHORSHIP, credited as
 * read-equivalent (mt#2814). `tasks_create`'s target id is not in its own
 * input (the backend mints it) — its result is correlated via
 * {@link findCreatedResourceIds}; the spec-patch tools carry `taskId`
 * directly in their input, like the read-detection tools above.
 */
export const TASKS_CREATE_TOOL = "mcp__minsky__tasks_create";
export const SPEC_PATCH_TOOL = "mcp__minsky__tasks_spec_patch";
export const SPEC_SEARCH_REPLACE_TOOL = "mcp__minsky__tasks_spec_search_replace";

/**
 * A `tasks_edit` carrying a spec-writing operation — `specContent`, `spec`, or
 * `specFile` (the set `edit-commands.ts` treats as `hasSpecOperation`) — is the
 * full-spec-replacement authoring path (`tasks_spec_patch`'s fail-closed
 * message points callers here). Credited as read-equivalent (mt#2558), gated on
 * a non-empty spec-writing field so a status/kind/title/tags-only edit is NOT
 * counted.
 */
export const TASKS_EDIT_TOOL = "mcp__minsky__tasks_edit";

/** Guarded tools. */
export const STATUS_SET_TOOL = "mcp__minsky__tasks_status_set";
export const SESSION_START_TOOL = "mcp__minsky__session_start";
/** One-call dispatch (mt#2657) — guarded only in existing-task mode (a `taskId` is present). */
export const DISPATCH_TOOL = "mcp__minsky__tasks_dispatch";

/**
 * Advisory-only surfaces (mt#4551): an ask RECOMMENDS a task rather than acting
 * on one, so an unread reference here warns and never denies. See the header
 * for why the asymmetry runs this way.
 */
export const ASKS_CREATE_TOOL = "mcp__minsky__asks_create";
export const ASKS_EDIT_TOOL = "mcp__minsky__asks_edit";

// ---------------------------------------------------------------------------
// Pure helpers (exported for testing)
// ---------------------------------------------------------------------------

/**
 * Normalise a task id for comparison: lowercase, then strip every
 * non-alphanumeric character. `mt#2515` / `MT#2515` / `mt-2515` / `mt_2515` /
 * `mt2515` all collapse to `mt2515` (so a branch-style `mt-2515` compares equal
 * to a tool-arg `mt#2515`). Returns "" for a non-string / empty id.
 */
export function normalizeTaskId(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * The normalised target task id this tool call would advance/bind, or "" if the
 * tool isn't guarded or carries no resolvable id. For `tasks_status_set` the
 * guard fires ONLY on the READY transition (the bind/advance seam) — other
 * transitions return "" and pass.
 */
export function resolveTargetTaskId(toolName: string, toolInput: Record<string, unknown>): string {
  if (toolName === STATUS_SET_TOOL) {
    // mt#3010: the seam status is now the registry's single-authority
    // BIND_ADVANCE_SEAM_STATUS constant, not a hardcoded "READY" literal.
    if (String(toolInput["status"] ?? "").toUpperCase() !== BIND_ADVANCE_SEAM_STATUS) return "";
    return normalizeTaskId(toolInput["taskId"]);
  }
  if (toolName === SESSION_START_TOOL) {
    return normalizeTaskId(toolInput["task"] ?? toolInput["taskId"]);
  }
  if (toolName === DISPATCH_TOOL) {
    // Existing-task mode only (`taskId` present). New-task mode (`title`, no `taskId`) creates
    // a fresh task with no prior spec to have skipped — not guarded.
    return normalizeTaskId(toolInput["taskId"]);
  }
  return "";
}

// Match only direct, literal reads. Strings in messages, computed scripts and unrelated
// commands are not evidence. Require exactly one result after the runtime header.
// The WHOLE script must be the read: only an optional terminal semicolon and whitespace may
// follow, and the id's opening and closing quote must be the same character (group 2 is the id).
const DIRECT_READ =
  /^\s*text\(\s*\(\s*await\s+tools\.mcp__minsky__tasks_spec_get\(\s*\{\s*taskId\s*:\s*(["'])((?:mt|md)#\d+)\1\s*(?:,\s*page\s*:\s*([1-9]\d*)\s*)?\}\s*\)\s*\)\.content\[0\]\.text\s*\)\s*;?\s*$/;
const CLI_READ =
  /^\s*text\(\s*await\s+tools\.exec_command\(\s*\{\s*cmd\s*:\s*"minsky tasks spec get '((?:mt|md)#\d+)' --json"\s*\}\s*\)\s*\)\s*;?\s*$/;

interface SpecAnswer {
  success?: unknown;
  taskId?: unknown;
  task?: { id?: unknown };
  section?: unknown;
  content?: unknown;
  page?: { number: number; total: number; sha256: unknown };
}

/** The fields this check reads of Codex's entry for one inner call. */
interface InnerCall {
  type?: unknown;
  server?: unknown;
  tool?: unknown;
  status?: unknown;
  arguments?: Record<string, unknown>;
  result?: { isError?: unknown; content?: Array<{ text?: unknown }> } | null;
}

interface RequestedSpec {
  id: string;
  cli: boolean;
  page?: number;
  requestedAt: number;
}

interface PartialSpec {
  sha256: string;
  total: number;
  parts: string[];
  receivedAt: number;
}

interface SpecReply {
  receivedAt: number;
  tool: unknown;
  output: unknown;
}

// Index before granting any credit. Another call or reply with the same id, even later in
// the conversation, makes that pair ambiguous. An output without a preceding call also fails.
function uniqueReplies(lines: TranscriptLine[]) {
  const calls = new Map<string, unknown>();
  const replies = new Map<string, SpecReply | null>();
  for (const [receivedAt, line] of lines.entries()) {
    if (line.type !== "response_item") continue;
    const payload = line.payload;
    const id = payload?.call_id;
    if (!payload || typeof id !== "string" || !id) continue;
    if (payload.type === "custom_tool_call") {
      if (calls.has(id)) replies.set(id, null);
      calls.set(id, payload.name);
    } else if (payload.type === "custom_tool_call_output") {
      replies.set(
        id,
        !calls.has(id) || replies.has(id)
          ? null
          : { receivedAt, tool: calls.get(id), output: payload.output }
      );
    }
  }
  return replies;
}

// A display omission can still be valid JSON. Paged reads instead verify the original digest,
// so they also work on a specification discussing the omission marker itself.
const OMITTED = /…\s*\d+ tokens? truncated\s*…|\[omitted \d+ text items? \.\.\.\]/;

// Only two observations are conclusive. Any other path leaves the request unresolved.
type ReadEvidence = { kind: "prefix" } | { kind: "complete"; content: string };

function verifiedBody(
  read: RequestedSpec,
  reply: SpecReply | null | undefined,
  partial: Map<string, PartialSpec>
): ReadEvidence | undefined {
  // An invalid next page breaks the sequence. Hold only pieces actually returned, never
  // allocate storage based on the declared total.
  const previous = read.page === 1 ? undefined : partial.get(read.id);
  if (read.page !== undefined) partial.delete(read.id);
  if (!reply || (previous && previous.receivedAt >= read.requestedAt)) return;
  const { output, receivedAt } = reply;
  if (!Array.isArray(output) || output.length !== 2) return;
  const [header, body] = output;
  if (
    header?.type !== "input_text" ||
    typeof header.text !== "string" ||
    !header.text.startsWith("Script completed\n") ||
    body?.type !== "input_text" ||
    typeof body.text !== "string"
  )
    return;
  try {
    const response = JSON.parse(body.text);
    if (read.cli && (response?.exit_code !== 0 || typeof response.output !== "string")) return;
    const spec = read.cli ? JSON.parse(response.output) : response;
    return verifiedSpec(read, spec, receivedAt, previous, partial);
  } catch {
    // intentional-swallow: malformed or truncated output cannot prove a read.
    return;
  }
}

/**
 * What a parsed answer to `read` proves: a whole spec, the next page of one revision, or nothing.
 * `previous` holds the pages before it, and `partial` keeps the sequence that goes on.
 */
function verifiedSpec(
  read: Pick<RequestedSpec, "id" | "page">,
  spec: SpecAnswer | null | undefined,
  receivedAt: number,
  previous: PartialSpec | undefined,
  partial: Map<string, PartialSpec>
): ReadEvidence | undefined {
  if (
    spec?.success !== true ||
    spec.taskId !== read.id ||
    spec.task?.id !== read.id ||
    spec.section !== undefined ||
    typeof spec.content !== "string" ||
    !spec.content.length
  )
    return;
  if (read.page === undefined) {
    if (spec.page === undefined && !OMITTED.test(spec.content)) {
      return { kind: "complete", content: spec.content };
    }
    return;
  }
  const page = spec.page;
  if (
    !page ||
    !Number.isSafeInteger(page.total) ||
    page.number !== read.page ||
    page.number > page.total ||
    typeof page.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(page.sha256)
  )
    return;
  const sequence: PartialSpec = previous ?? {
    sha256: page.sha256,
    total: page.total,
    parts: [],
    receivedAt,
  };
  if (
    sequence.total !== page.total ||
    sequence.sha256 !== page.sha256 ||
    sequence.parts.length + 1 !== read.page
  )
    return;
  sequence.parts.push(spec.content);
  if (sequence.parts.length < sequence.total) {
    partial.set(read.id, { ...sequence, receivedAt });
    return { kind: "prefix" };
  }
  const full = sequence.parts.join("");
  if (new Bun.CryptoHasher("sha256").update(full).digest("hex") === sequence.sha256) {
    return { kind: "complete", content: full };
  }
}

// Beside a script's output, Codex records every inner call as an entry of its own: the tool, its
// arguments and its answer, however the script is written. The entry proves the read. It does not
// prove that the model saw it, so the same text must stand whole in what a script then showed.
const MCP_SERVER = "minsky";
const INNER_READS = new Map(
  [SPEC_GET_TOOL, TASKS_GET_TOOL].map((name) => [name.replace(`mcp__${MCP_SERVER}__`, ""), name])
);
// A script shows an answer as it is, or puts it into JSON once or twice more.
const JSON_DEPTH = 3;
const JSON_STRING = /"[^"\\]*(?:\\.[^"\\]*)*"/g;
// Outputs after the call in which its text is looked for. A chat has thousands of outputs, and this
// runs before the guarded call.
const SHOWN_WITHIN = 20;

interface InnerRead {
  id: string;
  page?: number;
  /** Absent when the call failed or its answer is no JSON object. */
  spec?: SpecAnswer;
}

/** The request for a whole spec, or for one page of it, that LINE records, and its answer if it has one. */
function innerRead(line: TranscriptLine): InnerRead | undefined {
  if (line.type !== "event_msg" || line.payload?.type !== "item_completed") return;
  const item = line.payload.item as InnerCall | null | undefined;
  if (item?.type !== "McpToolCall" || item.server !== MCP_SERVER) return;
  const tool = INNER_READS.get(String(item.tool));
  const { taskId, page, section, includeSpec } = item.arguments ?? {};
  if (!tool || typeof taskId !== "string" || section !== undefined) return;
  if (tool === TASKS_GET_TOOL && includeSpec !== true) return;
  const request = { id: taskId, page: page === undefined ? undefined : Number(page) };
  const parts = item.result?.content;
  if (item.status !== "completed" || item.result?.isError === true) return request;
  if (parts?.length !== 1 || typeof parts[0]?.text !== "string") return request;
  try {
    const answer: unknown = JSON.parse(parts[0].text);
    if (typeof answer !== "object" || answer === null || Array.isArray(answer)) return request;
    const spec =
      tool === TASKS_GET_TOOL && "spec" in answer ? { ...answer, content: answer.spec } : answer;
    return { ...request, spec };
  } catch {
    // intentional-swallow: an answer that is not JSON is no spec.
    return request;
  }
}

/** Whether TEXT holds `content` whole: as it is, or in a JSON string, or in one inside that. */
function holds(text: string, content: string, depth = JSON_DEPTH): boolean {
  if (text.includes(content)) return true;
  if (depth === 0) return false;
  for (const [literal] of text.matchAll(JSON_STRING)) {
    if (literal.length < content.length) continue;
    try {
      if (holds(JSON.parse(literal), content, depth - 1)) return true;
    } catch {
      // intentional-swallow: quotes in ordinary text are no JSON string.
    }
  }
  return false;
}

/** Whether a part of one of the next outputs after line `at` holds `content` whole. */
function wasShown(
  content: string,
  at: number,
  shown: Array<{ receivedAt: number; texts: string[] }>
) {
  const next = shown.findIndex((output) => output.receivedAt > at);
  if (next < 0) return false;
  return shown
    .slice(next, next + SHOWN_WITHIN)
    .some((output) => output.texts.some((text) => holds(text, content)));
}

/** The text that each script showed the model, in order. */
function shownTexts(replies: Map<string, SpecReply | null>) {
  return [...replies.values()]
    .flatMap((reply) => {
      if (reply?.tool !== "exec" || !Array.isArray(reply.output)) return [];
      // The first part is Codex's own status line, not something the script printed.
      const texts = reply.output
        .slice(1)
        .flatMap((part) =>
          part?.type === "input_text" && typeof part.text === "string" ? [part.text] : []
        );
      return [{ receivedAt: reply.receivedAt, texts }];
    })
    .sort((a, b) => a.receivedAt - b.receivedAt);
}

/**
 * A whole read or all verified pages of one revision in this transcript, proven by the output of
 * an exact script or by the entry of an inner call whose text was shown. Both
 * advisories and every guarded action consume exactly the same completed bodies.
 */
export function codexSpecReads(lines: TranscriptLine[]): Array<{ id: string; content: string }> {
  return inspectCodexSpecReads(lines).reads;
}

function inspectCodexSpecReads(lines: TranscriptLine[]) {
  const unresolved = new Set<string>();
  const reads: Array<{ id: string; content: string }> = [];
  const replies = uniqueReplies(lines);
  const partial = new Map<string, PartialSpec>();
  const shown = shownTexts(replies);
  // The entries of an exact script are read too, so they keep page sequences of their own.
  const inner = new Map<string, PartialSpec>();
  const credit = (id: string, content: string) => {
    if (!reads.some((read) => read.id === id && read.content === content))
      reads.push({ id, content });
  };
  // Walk requests, not just replies. A failed or unanswered page must break the sequence.
  for (const [requestedAt, line] of lines.entries()) {
    const read = innerRead(line);
    if (read) {
      const previous = read.page === 1 ? undefined : inner.get(read.id);
      if (read.page !== undefined) inner.delete(read.id);
      const content = read.spec?.content;
      if (typeof content !== "string" || !wasShown(content, requestedAt, shown)) continue;
      const evidence = verifiedSpec(read, read.spec, requestedAt, previous, inner);
      // Without credit the task stays unread. It is not unresolved: the model was not shown the text.
      if (evidence?.kind === "complete" && evidence.content.trim()) {
        credit(normalizeTaskId(read.id), evidence.content);
      }
      continue;
    }
    if (line.type !== "response_item") continue;
    const payload = line.payload;
    if (
      payload?.type !== "custom_tool_call" ||
      payload.name !== "exec" ||
      typeof payload.input !== "string"
    )
      continue;
    const direct = DIRECT_READ.exec(payload.input);
    const id = direct ? direct[2] : CLI_READ.exec(payload.input)?.[1];
    if (!id) continue;
    const page = direct?.[3] === undefined ? undefined : Number(direct[3]);
    const reply =
      payload.status === "completed" && typeof payload.call_id === "string"
        ? replies.get(payload.call_id)
        : undefined;
    const evidence = verifiedBody({ id, page, cli: !direct, requestedAt }, reply, partial);
    const target = normalizeTaskId(id);
    if (evidence?.kind === "prefix") continue;
    if (!evidence?.content.trim()) unresolved.add(target);
    else credit(target, evidence.content);
  }
  return { reads, unresolved };
}

/**
 * True iff the transcript contains a spec-surfacing tool_use for `targetId`
 * (already normalised): a `tasks_spec_get` for the task, OR a `tasks_get` with
 * `includeSpec: true` for the task.
 */
export function specWasSurfaced(lines: TranscriptLine[], targetId: string): boolean {
  return observedSpecRead(lines, targetId) === "verified";
}

function observedSpecRead(
  lines: TranscriptLine[],
  targetId: string
): "verified" | "missing" | "unknown" {
  if (!targetId) return "unknown";
  for (const input of findToolUseInputs(lines, SPEC_GET_TOOL)) {
    // A single page request never proves delivery of an entire spec.
    if ("page" in input) continue;
    if (normalizeTaskId(input["taskId"]) === targetId) return "verified";
  }
  for (const input of findToolUseInputs(lines, TASKS_GET_TOOL)) {
    if (input["includeSpec"] === true && normalizeTaskId(input["taskId"]) === targetId) {
      return "verified";
    }
  }
  // The CLI spelling of the same two reads (mt#4380), checked last so the MCP path stays free.
  const { reads, unresolved } = inspectCodexSpecReads(lines);
  if (
    reads.some((read) => read.id === targetId) ||
    cliEngagementInTranscript(lines, targetId, "read")
  )
    return "verified";
  return unresolved.has(targetId) ? "unknown" : "missing";
}

// ---------------------------------------------------------------------------
// The CLI evidence channel (mt#4380)
// ---------------------------------------------------------------------------
//
// Minsky exposes the same commands through two surfaces, and every predicate above names MCP tools
// only — so a session that read and amended a spec through `minsky tasks spec get` / `minsky tasks
// edit --spec-file` looked identical to one that never opened the task, and was DENIED at
// `session_start`. That is the class mt#4536 calls "blocks WRONGLY", and this guard was its sole
// confirmed member: it is the only CLI-blind guard whose discharge evidence comes from prior
// tool-call records rather than from the call being guarded.
//
// The fix is on the EVIDENCE side, not the enforcement side. This guard already FIRES correctly —
// it runs on `session_start`, sees the call, and reaches its decision. Widening its
// `.claude/settings.json` matcher onto `Bash` (mt#4536's prescription for the REGISTRATION-blind
// guards, which never run at all for a CLI call) would be the wrong repair here and an expensive
// one: this module reads the transcript to decide, so it would pay a full transcript parse on every
// bash call in the session. Nothing about the matcher changes.
//
// Commands are resolved through `src/generated/completion-manifest.json`'s `commandId` stamp
// (mt#4144), the same oracle `cli-mcp-substitution` uses — never a hand-rolled command-string
// pattern. The manifest is generated from the shared command registry, so the accepted spellings
// and their flags cannot drift from the CLI. Reading the shared registry in-process was rejected by
// mt#4144's audit — it would force the hook domain-bootstrap (config init plus a DB-capable
// provider resolve) on every call. Reading the generated JSON keeps this module off the domain
// layer entirely; do NOT reintroduce that identifier here, even in prose, because
// hook-module-inventory.test.ts classifies a module as persistence-reaching by a bare substring
// match on the file text and would file this guard under ADR-026 tier 1 on the strength of a
// comment. It is a committed build artifact, NOT a sweeper-written cache — the
// Thin-hooks RFC (Accepted 2026-08-11) is retiring those four pipelines and this must not add a
// fifth.
//
// Not governed by ADR-024's ladder: its rungs scope to matching trigger PHRASES in the agent's own
// prose, and a parsed command string resolved against a generated oracle has no paraphrase axis.
// Same boundary `detect-cli-mcp-substitution.ts` records for itself, which mt#4595 is writing into
// ADR-024 directly.

/**
 * CLI command ids that surface a spec body, mapped to the flags REQUIRED for them to do so (null =
 * the command always surfaces it). `tasks.get` mirrors the MCP side's `includeSpec: true` gate: a
 * bare `minsky tasks get <id>` prints metadata and is not a spec read, exactly as a `tasks_get`
 * without `includeSpec` is not.
 */
const CLI_SPEC_READ_COMMANDS = new Map<string, readonly string[] | null>([
  ["tasks.spec.get", null],
  ["tasks.get", ["--include-spec"]],
]);

/**
 * `tasks edit`'s spec-writing flags — the CLI spelling of the `specContent` / `spec` / `specFile`
 * set `edit-commands.ts` treats as `hasSpecOperation`. `--spec` is boolean (it opens the spec for
 * an interactive edit); the other two take a value. A metadata-only edit (`--kind`, `--title`,
 * `--tag`) carries none of these and is NOT authorship, mirroring {@link editHasSpecContent}.
 */
const CLI_SPEC_EDIT_COMMAND = "tasks.edit";
const CLI_SPEC_WRITE_FLAGS = ["--spec", "--spec-file", "--spec-content"] as const;

/**
 * Lazily-read manifest, memoised for the process. `readManifest` returns null on ANY failure, and
 * that null is cached deliberately: a guard invocation is short-lived, and re-reading a missing or
 * unparseable file once per candidate transcript buys nothing. A null degrades this channel to
 * silence — the guard falls back to exactly its pre-mt#4380 MCP-only evidence, which preserves the
 * fail-safe direction (it can under-credit, never over-credit).
 */
let cachedManifest: ManifestNode | null | undefined;
function manifestOnce(): ManifestNode | null {
  if (cachedManifest === undefined) cachedManifest = readManifest();
  return cachedManifest;
}

/** A spec engagement recovered from one shell command string, with its task id normalised. */
export interface CliSpecEngagement {
  kind: "read" | "authored";
  taskId: string;
}

/**
 * Every spec read or spec authorship a shell command string carries, across `&&`/`;` segments and
 * pipeline stages. Pure: takes the manifest rather than reading it, so both directions are
 * testable — that a CLI read of the TARGET is credited, and that a CLI read of a DIFFERENT task is
 * not (mem#812: a widened relation's inverse is where the old behaviour survives).
 *
 * A command with no recoverable task id yields nothing. That is the safe direction — the guard
 * denies, exactly as it does today, rather than crediting an engagement with a task nobody named.
 */
export function cliSpecEngagements(command: string, manifest: ManifestNode): CliSpecEngagement[] {
  const engagements: CliSpecEngagement[] = [];

  for (const segment of splitTopLevel(command)) {
    for (const stage of splitPipeline(segment)) {
      const argv = minskyArgvOf(stage);
      if (!argv) continue;

      const { node, rest } = resolveCommandNode(manifest, argv);
      const commandId = node.commandId;
      if (!commandId) continue;

      const taskId = normalizeTaskId(firstPositional(node, rest));
      if (!taskId) continue;

      if (CLI_SPEC_READ_COMMANDS.has(commandId)) {
        if (commandId === "tasks.spec.get" && hasAnyFlag(rest, ["--page"])) continue;
        const required = CLI_SPEC_READ_COMMANDS.get(commandId) ?? null;
        if (required === null || hasAnyFlag(rest, required)) {
          engagements.push({ kind: "read", taskId });
        }
        continue;
      }

      if (commandId === CLI_SPEC_EDIT_COMMAND && hasAnyFlag(rest, CLI_SPEC_WRITE_FLAGS)) {
        engagements.push({ kind: "authored", taskId });
      }
    }
  }

  return engagements;
}

/**
 * True iff the transcript carries a CLI invocation of the given `kind` for `targetId`. Scanned only
 * after the MCP predicates miss, so the common case never touches the manifest or the disk.
 */
function cliEngagementInTranscript(
  lines: TranscriptLine[],
  targetId: string,
  kind: CliSpecEngagement["kind"]
): boolean {
  if (!targetId) return false;
  const manifest = manifestOnce();
  if (!manifest) return false;

  for (const toolName of COMMAND_TOOL_NAMES) {
    for (const input of findToolUseInputs(lines, toolName)) {
      const command = input["command"];
      if (typeof command !== "string" || command.trim() === "") continue;
      for (const engagement of cliSpecEngagements(command, manifest)) {
        if (engagement.kind === kind && engagement.taskId === targetId) return true;
      }
    }
  }
  return false;
}

/**
 * True iff a `tasks_edit` input carries a non-empty spec-writing operation
 * (`specContent` / `spec` / `specFile`) — the same set `edit-commands.ts`'s
 * `hasSpecOperation` recognizes. A status/kind/title/tags-only edit carries
 * none of these and is not spec authorship (mt#2558).
 */
function editHasSpecContent(input: Record<string, unknown>): boolean {
  return [input["specContent"], input["spec"], input["specFile"]].some(
    (v) => typeof v === "string" && v.trim() !== ""
  );
}

/**
 * True iff `targetId` was AUTHORED in this transcript — a same-transcript
 * spec-WRITING action credited as read-equivalent (mt#2814): a
 * {@link TASKS_CREATE_TOOL} call that supplied a non-empty `spec` body AND
 * whose CORRELATED RESULT both explicitly confirms success and reports the
 * created task's id as `targetId`, OR a {@link SPEC_PATCH_TOOL} /
 * {@link SPEC_SEARCH_REPLACE_TOOL} call whose `taskId` input matches
 * `targetId`.
 *
 * Server-side confirmation (PR #1982 review): the `tasks_create` credit does
 * NOT rely on the call's local `spec` input alone as proof a spec was
 * persisted — that input is merely what the CALLER asked for, not
 * confirmation the domain layer accepted it. The gate also requires
 * `result.success === true` in the correlated tool_result JSON. This is the
 * strongest server-side signal actually available: the success response
 * (`createSuccessResponse({ taskId, task, ... })`) does not echo the spec
 * content back, so exact-content confirmation isn't obtainable from the
 * transcript — but the domain command (`TasksCreateCommand.execute`) only
 * ever reaches its success path AFTER `createTaskFromTitleAndSpec` persists
 * the spec; any failure (including the empty-spec `ValidationError`) throws
 * before a taskId is minted, so a result reporting BOTH `success === true`
 * AND a matching `taskId` is not obtainable except via a real, accepted
 * creation.
 *
 * Partial-edit decision (mt#2814, spec's open question — see
 * docs/architecture/hooks/bind-advance-spec-read-guard.md for the full
 * rationale): ANY same-transcript spec_patch/search_replace call targeting
 * the task counts, with no minimum edit size and no patch-count threshold.
 * This guard's purpose is task-hijack prevention (the session never engaged
 * the CORRECT task's identity at all, per the mt#2191 originating incident) —
 * not read-completeness enforcement, which is `/plan-task`'s concern. A
 * patch/search-replace call requires the caller to name the target task id
 * and supply content addressed to it; that is itself unambiguous identity
 * engagement regardless of the edit's size, so a trivial one-line fix counts
 * exactly like a full-spec create.
 */
export function specWasAuthored(lines: TranscriptLine[], targetId: string): boolean {
  if (!targetId) return false;

  for (const input of findToolUseInputs(lines, SPEC_PATCH_TOOL)) {
    if (normalizeTaskId(input["taskId"]) === targetId) return true;
  }
  for (const input of findToolUseInputs(lines, SPEC_SEARCH_REPLACE_TOOL)) {
    if (normalizeTaskId(input["taskId"]) === targetId) return true;
  }

  // A same-transcript tasks_edit that rewrites the spec (specContent / spec /
  // specFile) is authorship too — the full-replacement path spec_patch points
  // to (mt#2558). Gated on a spec-writing field so a metadata-only edit
  // (status/kind/title/tags) does not count.
  for (const input of findToolUseInputs(lines, TASKS_EDIT_TOOL)) {
    if (normalizeTaskId(input["taskId"]) === targetId && editHasSpecContent(input)) return true;
  }

  for (const { input, createdId, result } of findCreatedResourceIds(
    lines,
    TASKS_CREATE_TOOL,
    "taskId"
  )) {
    const spec = input["spec"];
    if (typeof spec !== "string" || spec.trim() === "") continue;
    if (createdId === undefined || normalizeTaskId(createdId) !== targetId) continue;
    if (result?.["success"] !== true) continue;
    return true;
  }

  // `minsky tasks edit <id> --spec-file|--spec-content|--spec` (mt#4380), checked last for the
  // same reason as the read path. `tasks create` is deliberately NOT credited here: the MCP credit
  // correlates the minted id out of the tool RESULT, and recovering it from CLI stdout is a
  // different mechanism from the manifest resolver — named as a residual in the spec, not solved.
  return cliEngagementInTranscript(lines, targetId, "authored");
}

/**
 * True iff ANY transcript in the session's conversation tree — the given
 * transcript_path, the dispatching agent's own per-agent file, or a sibling
 * subagent file (see {@link resolveTranscriptCandidates}) — contains a
 * spec-surfacing tool_use (a READ, {@link specWasSurfaced}) OR a same-
 * transcript spec-authorship action (a WRITE, {@link specWasAuthored},
 * mt#2814) for `targetId`. Candidates are scanned in order and short-circuit
 * on the first hit, so the extra files are only read on the would-deny path
 * (mt#2637). Because candidates are scoped to THIS session's conversation
 * tree, authorship recorded in a DIFFERENT session's transcript is never a
 * candidate here — cross-session authorship does not satisfy the check.
 */
export function specWasSurfacedInAnyTranscript(
  transcriptPath: string,
  agentId: string | undefined,
  targetId: string
): boolean {
  return specReadStatus(transcriptPath, agentId, targetId) === "verified";
}

/** Both negative outcomes still deny. Only a readable record can identify the missing read. */
export function specReadStatus(
  transcriptPath: string,
  agentId: string | undefined,
  targetId: string,
  read = readTranscriptSnapshot,
  list?: (dir: string) => string[]
): "verified" | "missing" | "unknown" {
  const discovery = discoverTranscriptCandidates(transcriptPath, agentId, list);
  let readable = discovery.complete;
  for (const candidate of discovery.candidates) {
    const { lines, complete } = read(candidate);
    const observed = observedSpecRead(lines, targetId);
    if (observed === "verified" || specWasAuthored(lines, targetId)) return "verified";
    if (!complete || !lines.length || observed === "unknown") readable = false;
  }
  return readable ? "missing" : "unknown";
}

// ---------------------------------------------------------------------------
// The ask seam (mt#4551) — advisory only
// ---------------------------------------------------------------------------

/**
 * Task references in an ask payload, in the two id namespaces the task backends
 * mint (`mt#` / `md#`) and the alternate spellings {@link normalizeTaskId}
 * already collapses.
 *
 * Two branches, because they carry different ambiguity:
 *
 * - **Separated** (`mt#3473`, `mt-3473`, `mt_3473`) — the delimiter makes it
 *   unambiguous, so any digit count matches. The hyphen form is how a branch
 *   name spells it (`task/mt-3473`) and shows up in asks that quote one.
 * - **Bare** (`mt3473`) — needs a **three-digit floor**, and that floor is
 *   measured rather than chosen. Over the 10,201 asks in the corpus there are
 *   323 bare-form matches: 308 are `mt` + 4 digits, 10 are `mt` + 3, 1 is `md` +
 *   3, and **all 4 of the `md` + 1-digit matches are literally `md5` / `MD5`** —
 *   the hash algorithm, a pure false positive. Real task ids run 1 to 4 digits
 *   with exactly ONE task at or below 2, so the floor drops the entire observed
 *   false-positive class and costs coverage of a single task's bare spelling.
 *
 * PR #3327 R1 (BLOCKING) caught the original `#`-only pattern. Its magnitude
 * claim — "many real asks will silently bypass the advisory" — measured at **9
 * of 7,938 asks (0.11%)** missed ENTIRELY, because an alternate spelling nearly
 * always co-occurs with a `#` form in the same payload. The finding is real
 * anyway on the PARTIAL-miss axis it did not name: 77 asks carry a hyphen form
 * and 177 a bare form, and in those the un-matched id may be the unread one.
 *
 * Deliberately NOT fence- or code-span-aware, unlike the guidance detectors: a
 * backticked `mt#3473` in an ask is a real reference to a real task, not a
 * quotation of one. There is no paraphrase axis here to elide around — an id
 * either appears or it does not.
 */
const TASK_REF_RE = /\b(?:mt|md)(?:[#\-_]\d+|\d{3,})\b/gi;

/**
 * Ceiling on distinct references extracted from one ask.
 *
 * Bounds the transcript work, which is what makes this leg cheap: the scan
 * below parses each candidate transcript ONCE and tests every pending id
 * against it, so the cost is O(transcripts), not O(transcripts x ids). The cap
 * is a backstop against a pathological payload rather than a tuning knob — the
 * largest real ask in the corpus carries six.
 */
export const MAX_ASK_TASK_REFS = 20;

/**
 * Every distinct task id an ask payload names, in first-seen order, in the raw
 * spelling it was written with (so the advisory quotes the operator's own text
 * back).
 *
 * Reads exactly three places, per this task's Success Criterion 1: the
 * `question`, each option's `label` and `description`, and each `contextRefs`
 * entry's `ref`. `parentTaskId` is deliberately NOT read — it names the task an
 * ask was filed FROM, which the filing session has almost always just been
 * working, so including it would fire on the ordinary case rather than the
 * recommending one.
 *
 * A `contextRefs` entry may be a bare string or an object; both are handled,
 * and an entry's `kind` is not consulted — an id that matches the pattern is a
 * task reference whatever the entry claims to be.
 */
export function extractAskTaskIds(toolInput: Record<string, unknown>): string[] {
  /** normalised id -> the raw spelling first seen for it. */
  const seen = new Map<string, string>();

  const harvest = (value: unknown): void => {
    if (typeof value !== "string") return;
    for (const match of value.matchAll(TASK_REF_RE)) {
      const raw = match[0];
      const normalized = normalizeTaskId(raw);
      if (!normalized || seen.has(normalized)) continue;
      if (seen.size >= MAX_ASK_TASK_REFS) return;
      seen.set(normalized, raw);
    }
  };

  harvest(toolInput["question"]);

  const options = toolInput["options"];
  if (Array.isArray(options)) {
    for (const option of options) {
      if (option === null || typeof option !== "object") continue;
      const record = option as Record<string, unknown>;
      harvest(record["label"]);
      harvest(record["description"]);
    }
  }

  const contextRefs = toolInput["contextRefs"];
  if (Array.isArray(contextRefs)) {
    for (const entry of contextRefs) {
      if (typeof entry === "string") {
        harvest(entry);
        continue;
      }
      if (entry === null || typeof entry !== "object") continue;
      harvest((entry as Record<string, unknown>)["ref"]);
    }
  }

  return [...seen.values()];
}

/**
 * The subset of `rawIds` whose specs were neither READ nor AUTHORED anywhere in
 * the session's conversation tree — returned in the raw spelling the ask used.
 *
 * Structured as one pass over the transcripts rather than one call to
 * {@link specWasSurfacedInAnyTranscript} per id: that helper re-parses every
 * candidate file for each id it is asked about, which for a six-reference ask
 * would be six full parses of the same transcript. Here each candidate is
 * parsed once and every still-pending id is tested against it, and the loop
 * stops early once nothing is pending.
 */
export function unreadAskTaskIds(
  transcriptPath: string,
  agentId: string | undefined,
  rawIds: readonly string[]
): string[] {
  /** normalised id -> raw spelling, drained as each id is credited. */
  const pending = new Map<string, string>();
  for (const raw of rawIds) {
    const normalized = normalizeTaskId(raw);
    if (normalized) pending.set(normalized, raw);
  }
  if (pending.size === 0) return [];

  for (const candidate of resolveTranscriptCandidates(transcriptPath, agentId)) {
    if (pending.size === 0) break;
    const lines = parseTranscript(candidate);
    for (const normalized of [...pending.keys()]) {
      if (specWasSurfaced(lines, normalized) || specWasAuthored(lines, normalized)) {
        pending.delete(normalized);
      }
    }
  }

  return [...pending.values()];
}

/**
 * Build the advisory for an ask naming task ids this session never opened.
 *
 * Emitted as `additionalContext` with NO `permissionDecision`, so the call
 * proceeds — see the header for why this leg does not deny.
 */
export function buildAskAdvisoryReason(toolName: string, unreadIds: readonly string[]): string {
  const action =
    toolName === ASKS_EDIT_TOOL ? "editing an ask that names" : "filing an ask that names";
  const one = unreadIds.length === 1;
  return [
    `[check-task-spec-read] ADVISORY — you are ${action} ${unreadIds.join(", ")}, but this`,
    `session has never read or authored ${one ? "that task's spec" : "those tasks' specs"}.`,
    "",
    `An ask is a RECOMMENDATION the principal acts on. A task's STATUS says where it sits in the`,
    `lifecycle; only its BODY says whether it is still worth doing — a spec can carry a measured`,
    `falsification while the status still reads as available (mt#3473 / ask#10163, where a killed`,
    `pilot led a principal-facing ask as its top option).`,
    "",
    `Call mcp__minsky__tasks_spec_get on ${one ? "it" : "each"} before the principal acts on this ask.`,
    `If the body contradicts the recommendation, revise the ask rather than filing it as written.`,
    "",
    `Advisory only — this call is NOT blocked. Override: ${OVERRIDE_ENV_VAR}=1.`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// The falsified-premise leg (mt#4561) — advisory only
// ---------------------------------------------------------------------------
//
// The residual the leg above names in its own header: an agent that DOES read a
// falsified spec, misses the verdict in ~150 lines of prose, and recommends it
// anyway. The two legs partition one transcript scan and neither subsumes the
// other — mt#4551 fires when the spec was NOT surfaced, this one fires when it
// WAS and carries the banner. The case mt#4551 gives up is the case where its
// own check passes.
//
// Why a BANNER and not a phrase set. Reading a verdict back out of spec prose
// was measured over 897 active specs and rejected: a fixed phrase set fires on
// 94 with roughly one true positive, and 32 of those sit on a line naming a
// DIFFERENT task. That is ADR-024's paraphrase axis. This leg reads a literal
// token that `/plan-task`'s own gap-report branch EMITS at the moment the
// verdict is known — the emitter already knows the answer, so nothing is
// inferred. Same class as `require-duplicate-check-record.ts`: a literal form,
// no similarity metric, no rung on ADR-024's ladder.
//
// Position is load-bearing, not cosmetic. The banner is only honoured in the
// spec's TOP BLOCK — everything before the first `##` heading — which is what
// makes the two hard false-positive classes structurally impossible rather than
// tuned away: a spec DISCUSSING another task's falsification does so in its
// body (the 32 cross-task fires), and a spec quoting the banner does so in a
// fence. Fence elision is applied anyway as defence in depth.

/**
 * The literal token `/plan-task` Step 4 emits when it records gate (o) as
 * failing. Uppercase and multi-word so it cannot collide with ordinary prose;
 * defined here ONCE and referenced by the skill text rather than restated, so
 * the emitter and the reader cannot drift apart.
 */
export const FALSIFIED_BANNER_TOKEN = "PROBLEM STATEMENT FALSIFIED";

/**
 * The spec body out of a `tasks_spec_get` / `tasks_get` result.
 *
 * The MCP result is a JSON envelope carrying the spec under `content`; the CLI
 * surface returns the body directly. Both are accepted, and an unparseable body
 * falls through to the raw text rather than throwing — this is a hook, and a
 * malformed result must not take the guard down.
 */
export function extractSpecBody(resultText: string): string {
  if (!resultText) return "";
  try {
    const parsed: unknown = JSON.parse(resultText);
    if (parsed && typeof parsed === "object") {
      const content = (parsed as Record<string, unknown>)["content"];
      if (typeof content === "string") return content;
    }
  } catch {
    // Not JSON — the CLI spelling returns the body directly. Fall through.
  }
  return resultText;
}

/**
 * Whether a spec's TOP BLOCK carries the falsified banner.
 *
 * "Top block" is everything before the first `##` heading. A spec that mentions
 * the token anywhere below that — discussing another task, quoting the
 * convention, or describing this mechanism — is out of position and does not
 * fire. Fenced blocks are elided first so a spec quoting the banner inside a
 * fence at the very top does not fire either.
 */
export function specCarriesFalsifiedBanner(specBody: string): boolean {
  if (!specBody) return false;

  const headingIndex = specBody.search(/^##\s/m);
  // Not a display truncation: the cut point is a regex match on `^##` at a line
  // boundary, so it can only ever fall immediately after a newline. A surrogate
  // pair cannot straddle that position, and safeTruncate would move the cut off
  // the heading, which is the one thing this slice has to preserve.
  // eslint-disable-next-line custom/no-unsafe-string-truncation
  const topBlock = headingIndex === -1 ? specBody : specBody.slice(0, headingIndex);

  // Elide fenced blocks before matching (AT4's negative control).
  const withoutFences = topBlock.replace(/```[\s\S]*?```/g, "");

  return withoutFences.includes(FALSIFIED_BANNER_TOKEN);
}

/**
 * Of the ids an ask names, those whose spec THIS SESSION ALREADY READ carries
 * the falsified banner.
 *
 * Reads the transcript rather than re-fetching: if the session surfaced the
 * spec, its text is already in the result the read produced, so this leg adds
 * no IO to the scan {@link unreadAskTaskIds} already performs. A hook cannot
 * reach the task store without the domain bootstrap this module deliberately
 * stays off (see the CLI-evidence section above), so the transcript is not
 * merely the cheap channel — it is the available one.
 */
export function falsifiedAskTaskIds(
  transcriptPath: string,
  agentId: string | undefined,
  rawIds: readonly string[]
): string[] {
  /** normalised id -> raw spelling, for ids not yet found falsified. */
  const pending = new Map<string, string>();
  for (const raw of rawIds) {
    const normalized = normalizeTaskId(raw);
    if (normalized) pending.set(normalized, raw);
  }
  if (pending.size === 0) return [];

  const flagged: string[] = [];

  for (const candidate of resolveTranscriptCandidates(transcriptPath, agentId)) {
    if (pending.size === 0) break;
    const lines = parseTranscript(candidate);
    // The Codex surface: same validated reads `specWasSurfaced` credits, so the two advisory
    // legs cannot disagree about whether the spec was read.
    for (const read of codexSpecReads(lines)) {
      const raw = pending.get(read.id);
      if (raw === undefined) continue;
      if (specCarriesFalsifiedBanner(read.content)) {
        flagged.push(raw);
        pending.delete(read.id);
      }
    }
    for (const call of findToolCallsWithResults(lines)) {
      if (pending.size === 0) break;
      // A call with no correlated result carries no body to read. NOT the same
      // as a body with no banner — see findToolCallsWithResults' hasResult.
      if (!call.hasResult) continue;

      // The MCP surface.
      if (call.toolName === SPEC_GET_TOOL || call.toolName === TASKS_GET_TOOL) {
        if (call.toolName === SPEC_GET_TOOL && "page" in call.input) continue;
        const normalized = normalizeTaskId(call.input["taskId"]);
        if (!normalized) continue;
        const raw = pending.get(normalized);
        if (raw === undefined) continue;

        if (specCarriesFalsifiedBanner(extractSpecBody(call.resultText))) {
          flagged.push(raw);
          pending.delete(normalized);
        }
        continue;
      }

      // The CLI surface (mt#4380 parity, PR #3410 R1). Minsky exposes the same
      // read through two surfaces, and `specWasSurfaced` already credits both —
      // so scanning only the MCP shape would let this leg go silent on exactly
      // the sessions its sibling had just credited as having READ the spec. The
      // false negative is invisible: the id is dropped from `unread`, so neither
      // leg says anything.
      if (!(COMMAND_TOOL_NAMES as readonly string[]).includes(call.toolName)) continue;
      const command = call.input["command"];
      if (typeof command !== "string" || command.trim() === "") continue;
      const manifest = manifestOnce();
      if (!manifest) continue;

      for (const engagement of cliSpecEngagements(command, manifest)) {
        if (engagement.kind !== "read") continue;
        const raw = pending.get(engagement.taskId);
        if (raw === undefined) continue;

        if (specCarriesFalsifiedBanner(extractSpecBody(call.resultText))) {
          flagged.push(raw);
          pending.delete(engagement.taskId);
        }
      }
    }
  }

  return flagged;
}

/**
 * Build the advisory for an ask naming a task whose spec carries the banner.
 *
 * Emitted as `additionalContext` with NO `permissionDecision`, matching the
 * sibling leg: the verdict may be stale, or the ask may be ABOUT re-opening the
 * premise, and denying either would be worse than the miss.
 */
export function buildFalsifiedAdvisoryReason(
  toolName: string,
  falsifiedIds: readonly string[]
): string {
  const action =
    toolName === ASKS_EDIT_TOOL ? "editing an ask that names" : "filing an ask that names";
  const one = falsifiedIds.length === 1;
  return [
    `[check-task-spec-read] ADVISORY — you are ${action} ${falsifiedIds.join(", ")}, and`,
    `${one ? "its spec carries" : "their specs carry"} a recorded FALSIFIED PROBLEM STATEMENT.`,
    "",
    `A planning pass ran gate (o) against ${one ? "that task" : "those tasks"} and could NOT`,
    `reproduce the cause the spec asserts. The status field still says where it sits in the`,
    `lifecycle; the banner says the premise underneath it is dead. Recommending it as written is`,
    `the mt#3473 / ask#10163 failure — a killed pilot led a principal-facing ask as its top option.`,
    "",
    `Re-read the top of ${one ? "that spec" : "each spec"} and the gap report it points at. If the`,
    `recommendation depends on the falsified premise, revise or drop it; if the ask is precisely`,
    `about re-establishing the premise, say so in the question so the principal can see that.`,
    "",
    `Advisory only — this call is NOT blocked. Override: ${OVERRIDE_ENV_VAR}=1.`,
  ].join("\n");
}

/** Build the denial-reason message naming the action, the task, and the fix. */
export function buildDenialReason(
  toolName: string,
  rawTaskId: unknown,
  status: "missing" | "unknown" = "unknown"
): string {
  const id = typeof rawTaskId === "string" && rawTaskId.length > 0 ? rawTaskId : "<unknown>";
  const action =
    toolName === SESSION_START_TOOL
      ? `binding a session to ${id}`
      : toolName === DISPATCH_TOOL
        ? `one-call-dispatching ${id}`
        : `advancing ${id} to READY`;
  const knownMissing = status === "missing" && /^(mt|md)#\d+$/.test(id);
  const missingRead = toolName === STATUS_SET_TOOL && knownMissing;
  return [
    ...(missingRead
      ? ["[READY_SPEC_READ] Missing recorded spec read before READY. This grants no permission."]
      : []),
    `You are ${action}, but the guard could not verify a read or authorship of ${id}'s spec`,
    `(no tasks_spec_get / tasks_get includeSpec, and no same-transcript tasks_create-with-spec /`,
    `tasks_spec_patch / tasks_spec_search_replace / tasks_edit-with-specContent/spec/specFile, for it`,
    `anywhere in the session's conversation`,
    `tree — parent and dispatched-agent transcripts). This is`,
    `the "task-hijack" bind/advance seam (mt#2511 / mt#2191): advancing or binding a task you`,
    `never engaged risks shipping unrelated work under its number and auto-completing it.`,
    "",
    `To verify the task, call mcp__minsky__tasks_spec_get taskId:"${id}" and confirm:`,
    ...(/^(mt|md)#\d+$/.test(id)
      ? [
          `In Codex, run this as a separate exec call to record the full result:\ntext((await tools.mcp__minsky__tasks_spec_get({taskId:"${id}"})).content[0].text)`,
          "For a long or clipped spec, run this first, without an output directive:",
          `text((await tools.mcp__minsky__tasks_spec_get({taskId:"${id}",page:1})).content[0].text)`,
          "Repeat in separate exec calls for pages 2 through page.total in order. Check that",
          "every page has the same sha256. Restart at 1 if the text changes or a page is lost.",
        ]
      : []),
    "  - the spec is read in full",
    "  - any file:line references in it are verified against the current codebase",
    "  - the implementation approach is sketched and ambiguities resolved",
    "  - scope concerns / blockers are noted in the spec or flagged to the user",
    "",
    "Compare the full read with the current specification. Check ownership and any blockers.",
    ...(missingRead || (toolName === SESSION_START_TOOL && knownMissing)
      ? [
          "After the full read, verify nothing was written, no other effect occurred and authority remains valid and unspent.",
          "With unchanged scope, retry without asking and rerun every original check on fresh facts.",
          "Stop on permission denial or doubt. Diagnose repeated failures.",
        ]
      : [
          "Reconcile the attempted action and verify the full read before proceeding.",
          "Do not repeat a dispatch or infer authority from this message.",
        ]),
    "An override requires separate permission, even if reading the spec is genuinely unnecessary:",
    `set ${OVERRIDE_ENV_VAR}=1.`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Entry point (fail-open: any error allows the call)
// ---------------------------------------------------------------------------

/**
 * Entrypoint body, wrapped in an `async function` (mt#2889 PR #2012 CI fix,
 * mt#2900) rather than left as a bare top-level `if (import.meta.main) {
 * ... }` block — matching the established convention every OTHER guard with
 * multi-step narrowing uses. A bare top-level block is not a function body,
 * so `return` is invalid there; CI's `tsconfig.hooks.json` typecheck (tsgo,
 * a native-preview compiler) also does not narrow `transcriptPath` from its
 * nullable type after a bare (non-`return`ed) call to a locally-defined
 * `never`-returning closure the way it does after an explicit `return` —
 * wrapping in a real function makes `return recordAndExit(...)` both valid
 * AND the correctly-narrowing form.
 */
async function main(): Promise<void> {
  const startMs = Date.now();
  let sessionId: string | undefined;
  let toolNameForLog: string | undefined;
  // mt#2889 (evaluation-loop Phase 1 completion): fire-log every evaluation,
  // exactly once per invocation regardless of which early-return fires
  // (not-guarded / non-READY / no-transcript / spec-surfaced / denied).
  /**
   * mt#3920 — `outcome` is clean-run evidence for guard-health's recovery join, and only
   * the two exits downstream of the transcript scan may claim it. The override exit, the
   * unresolvable-target-id exit and the absent-`transcript_path` exit are all left UNSET:
   * none of them ran the scan, and none of them broke — the harness simply did not hand
   * this guard something to check. The catch is `crashed`: the only way to reach it is
   * `readInput()` itself throwing, which is a genuine failed evaluation that fails open.
   */
  const recordAndExit = (decision: "allow" | "deny", outcome?: "decided" | "crashed"): never => {
    recordFireLogEntry({
      guardName: GUARD_NAME,
      event: "PreToolUse",
      decision,
      ...(outcome !== undefined ? { guardOutcome: outcome } : {}),
      durationMs: Date.now() - startMs,
      toolName: toolNameForLog,
      sessionId,
    });
    process.exit(0);
  };

  try {
    const overrideVal = process.env[OVERRIDE_ENV_VAR];
    const isOverride = isTruthyEnvValue(overrideVal);

    const input = await readInput<ToolHookInput>();
    sessionId = input.session_id;
    toolNameForLog = input.tool_name;

    if (isOverride) {
      process.stdout.write(
        `[check-task-spec-read] OVERRIDE: ack=${overrideVal} tool=${input.tool_name} session=${input.session_id ?? "unknown"} ts=${new Date().toISOString()}\n`
      );
      return recordAndExit("allow");
    }

    const toolName = input.tool_name;
    const toolInput = input.tool_input ?? {};

    // The ask seam (mt#4551). Returns from inside this block on every path —
    // an ask is never a bind/advance action, so it must not fall through to
    // the deny logic below.
    if (toolName === ASKS_CREATE_TOOL || toolName === ASKS_EDIT_TOOL) {
      const askIds = extractAskTaskIds(toolInput);
      // An ask naming no task does no transcript work at all.
      if (askIds.length === 0) return recordAndExit("allow");

      const askTranscriptPath = input.transcript_path;
      // Same fail-open as the deny path: nothing to scan, nothing to claim.
      if (!askTranscriptPath) return recordAndExit("allow");

      const unread = unreadAskTaskIds(askTranscriptPath, input.agent_id, askIds);

      // The falsified-premise leg (mt#4561). Scoped to the ids the session DID
      // read — an unread id is the sibling leg's case, and advising both about
      // the same id would be telling the agent to read a spec it is
      // simultaneously being told the contents of. The two sets are disjoint by
      // construction, which is why both can be reported without triage.
      const unreadSet = new Set(unread.map((raw) => normalizeTaskId(raw)));
      const readIds = askIds.filter((raw) => !unreadSet.has(normalizeTaskId(raw)));
      const falsified =
        readIds.length > 0 ? falsifiedAskTaskIds(askTranscriptPath, input.agent_id, readIds) : [];

      if (unread.length === 0 && falsified.length === 0) {
        return recordAndExit("allow", "decided");
      }

      // `additionalContext` with NO `permissionDecision` — the advisory shape
      // (`check-branch-fresh.ts` emits its warnings the same way). Written with
      // `process.stdout.write` rather than `writeOutput` to match this file's
      // own existing output call; the two differ only in `emitHookFiredOnDeny`,
      // which is a no-op for a non-deny payload.
      const sections: string[] = [];
      if (unread.length > 0) sections.push(buildAskAdvisoryReason(toolName, unread));
      if (falsified.length > 0) sections.push(buildFalsifiedAdvisoryReason(toolName, falsified));

      const advisory: HookOutput = {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          additionalContext: sections.join("\n\n"),
        },
      };
      process.stdout.write(`${JSON.stringify(advisory)}\n`);
      return recordAndExit("allow", "decided");
    }

    const targetId = resolveTargetTaskId(toolName, toolInput);
    // not guarded / non-READY transition / no resolvable id
    if (!targetId) return recordAndExit("allow");

    const transcriptPath = input.transcript_path;
    // can't verify without a transcript — fail-open. `return` (not a bare
    // call) narrows `transcriptPath` from `string | undefined` to `string`
    // for `specWasSurfacedInAnyTranscript` below — CI's tsconfig.hooks.json
    // typecheck (tsgo, mt#2900) doesn't perform this narrowing off a bare
    // (non-`return`ed) never-returning expression statement.
    if (!transcriptPath) return recordAndExit("allow");

    const status = specReadStatus(transcriptPath, input.agent_id, targetId);
    if (status === "verified") {
      return recordAndExit("allow", "decided");
    }

    const rawTaskId =
      toolName === SESSION_START_TOOL
        ? (toolInput["task"] ?? toolInput["taskId"])
        : toolInput["taskId"];
    const output: HookOutput = {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: buildDenialReason(toolName, rawTaskId, status),
      },
    };
    process.stdout.write(`${JSON.stringify(output)}\n`);
    return recordAndExit("deny", "decided");
  } catch (err) {
    process.stderr.write(
      `[check-task-spec-read] fail-open: ${err instanceof Error ? err.message : String(err)}\n`
    );
    // mt#2889 PR #2012 R1 NON-BLOCKING #6: this catch's fire-log record can
    // carry toolName/sessionId ONLY when `readInput()` (line ~302) already
    // succeeded before a LATER step threw — but no such later step exists in
    // this guard's body: sessionId/toolNameForLog are assigned on the very
    // next two lines after a successful readInput() call, with no
    // throwable operation in between. So the only way this catch block
    // fires is `readInput()` itself throwing (malformed stdin / JSON parse
    // failure) — there is no partial `input` object to extract context
    // from in that case; the error message on stderr above is the only
    // available diagnostic. Skipping the "populate what exists" advice
    // here deliberately, since there is genuinely nothing to populate.
    // mt#3920: `crashed` — a failed evaluation that fails open, the case the marker
    // exists to keep out of guard-health's recovery join.
    return recordAndExit("allow", "crashed");
  }
}

if (import.meta.main) {
  await main();
}
