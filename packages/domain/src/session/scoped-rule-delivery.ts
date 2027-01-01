/**
 * Path-scoped rules in the answers of the workspace file tools (mt#6159).
 *
 * Claude Code loads a `.claude/rules` file with `paths` only for its own file
 * tools, in the folder the chat started in. Agents edit workspaces through the
 * session file tools, where no such rule arrives. So the tool's answer carries
 * the rules that match the file, once per rule, conversation and workspace.
 *
 * Nothing here may make a read or an edit fail: `deliver` never throws.
 */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { log } from "@minsky/shared/logger";
import { getMinskyStateDirWithOverride } from "@minsky/shared/paths";
import { conversationIdFromAgentId, parseAgentId } from "../agent-identity/format";
import { FrontMatterRefusedError } from "../text/front-matter";
import { createRenewalSignals, type RenewedAt } from "./scoped-rule-renewal";
import { createFileShownStore } from "./scoped-rule-shown-store";

export { createFileShownStore, createMemoryShownStore } from "./scoped-rule-shown-store";
import {
  MANUAL_COMPILE_COMMAND,
  SESSION_COMPILE_LIMIT_MS,
  describeSkippedSource,
  startCompileOutputs,
  type CompileResult,
} from "../compile/run-checkout-compile";
import {
  RULES_DIR,
  RULE_SOURCES_DIR,
  defaultScopedRuleLoader,
  readScopedRule,
  scopedRulePath,
  toWorkspacePath,
  type ParsedScopedRule,
  type ScopedRuleLoader,
} from "./scoped-rules";

/** The tools whose answers carry rules. Registered names, as the server matches them. */
export const SCOPED_RULE_READ_TOOL = "session.read_file";
export const SCOPED_RULE_WRITE_TOOL = "session.write_file";
export const SCOPED_RULE_EDIT_TOOL = "session.edit_file";
export const SCOPED_RULE_REPLACE_TOOL = "session.search_replace";
export const SCOPED_RULE_SEARCH_TOOL = "session.grep_search";
export const SCOPED_RULE_TOOL_NAMES = [
  SCOPED_RULE_READ_TOOL,
  SCOPED_RULE_WRITE_TOOL,
  SCOPED_RULE_EDIT_TOOL,
  SCOPED_RULE_REPLACE_TOOL,
  SCOPED_RULE_SEARCH_TOOL,
] as const;

/** The field of a tool answer that holds the rules. Never part of `content`. */
export const SCOPED_RULES_FIELD = "scopedRules";

/**
 * A rule longer than this arrives as name, one sentence and path.
 *
 * Measured on the 50 pull requests merged before 2026-12-22 (#4321 to #4470),
 * taking each pull request's changed files as one conversation, against the 18
 * rules of that day: with no limit a conversation gets 63,097 characters at the
 * median and 115,636 at most, and the first read of one file up to 98,857. At
 * 8,000, 13 of the 18 rules still arrive whole, a conversation gets 27,427 at
 * the median and 40,848 at most, and the first read of one file at most 27,566.
 * The five rules above the limit are between 9,486 and 33,309 characters.
 */
export const SCOPED_RULE_CHAR_LIMIT = 8_000;

/**
 * How long a shown rule is remembered for a known conversation, when nothing
 * says earlier that it was lost. Two things do say so, and end the memory at
 * once: the conversation was condensed (`scoped-rule-renewal.ts`), and a
 * prompt for a worker was generated for the workspace (`workerStarting`).
 *
 * A worker cannot be told apart by the call: it reports its parent's
 * conversation id, and the only other thing Claude Code sends is an id per
 * call. So the time limit is for what the two signals do not cover: a worker
 * launched with a hand-written prompt, a worker's own context being condensed,
 * and a client without the hook. One hour, so that such an agent is without a
 * rule for an hour at most; before, at four hours, it was most of a task.
 */
export const SCOPED_RULE_CONVERSATION_TTL_MS = 60 * 60 * 1000;
/** Without a conversation id: once per workspace and hour. */
export const SCOPED_RULE_UNKNOWN_CALLER_TTL_MS = 60 * 60 * 1000;

/** While this file exists in Minsky's state folder, no rule is delivered. */
export const SCOPED_RULE_SWITCH_FILE = "scoped-rule-delivery.off";

const RULE_CACHE_MS = 5_000;
const SENTENCE_MAX_CHARS = 200;

const BLOCK_NOTE =
  "Project rules for files matching the listed paths. Shown once per conversation and " +
  "workspace, and again after the conversation was condensed or a worker was started. " +
  "They are not part of any file: follow them, do not copy them into a file.";
const OMITTED_NOTE =
  "Not shown in full. Read it with session_read_file at this path before changing a matching file.";

/**
 * How long after a failed attempt to generate a workspace's rules folder the next one starts.
 * The length of the compile's own limit, so a workspace whose compile fails costs at most one
 * compile process per minute however many files are read there. A compile of this repository
 * took 0.75 seconds when that limit was set.
 */
export const SCOPED_RULE_GENERATE_RETRY_MS = SESSION_COMPILE_LIMIT_MS;
/** How much of a failed compile's report an answer carries. */
const FAILURE_DETAIL_MAX_CHARS = 600;

// The notes go with the answer of a read, a write, an edit, a replace and a search alike, so
// they name no one of them: the change may already be made when the note is read.
const NOT_LOADED =
  `The rules tied to the files of this call could not be loaded: ${RULES_DIR}/ is not in this ` +
  `workspace or is not complete. It is generated from ${RULE_SOURCES_DIR}/.`;
const GENERATING_NOTE =
  `${NOT_LOADED} Minsky has started generating it (${MANUAL_COMPILE_COMMAND}). Read a ` +
  "matching file with session_read_file in a moment to get its rules. If this call already " +
  "changed a file, check that change against them.";
const failedNote = (detail: string) =>
  `${NOT_LOADED} Generating it failed: ${detail.slice(0, FAILURE_DETAIL_MAX_CHARS)}\n` +
  `Run in the workspace: ${MANUAL_COMPILE_COMMAND}. Until then, read the rules under ` +
  `${RULE_SOURCES_DIR}/ whose globs match a file before you change it. If this call already ` +
  "changed a file, check that change against them.";

export type ShownLevel = "pointer" | "full";
export type ShownEntries = Record<string, { at: number; level: ShownLevel }>;

/** Memory of what a conversation was already shown. */
export interface ShownStore {
  get(key: string): ShownEntries;
  put(key: string, entries: ShownEntries): void;
}

export interface DeliveredRule {
  name: string;
  /** Workspace-relative path of the rule file. */
  path: string;
  appliesTo: string[];
  content?: string;
  summary?: string;
  omitted?: string;
}

export interface ScopedRulesBlock {
  note: string;
  rules: DeliveredRule[];
}

export interface ScopedRuleRequest {
  /** Absolute path of the workspace. */
  sessionDir: string;
  /** Files the call touched, absolute or workspace-relative. */
  files: string[];
  /** Set by the adapter for an identified Codex caller. An absent view keeps normal delivery. */
  view?: "codex";
  /** The server-resolved caller id, when there is one. */
  caller: string | undefined;
  /** `full` for a read or a write; `pointer` for a search. */
  mode: ShownLevel;
  /**
   * How many characters of rule text this answer has room for. A rule that
   * does not fit arrives as a pointer now and whole with a later answer.
   */
  roomChars?: number;
}

export interface ScopedRuleDeliveryDeps {
  loader: ScopedRuleLoader;
  store: ShownStore;
  now: () => number;
  disabled: () => boolean;
  /** When the conversation was last condensed; 0 when unknown. */
  renewedAt?: RenewedAt;
  /**
   * How long a shown rule is remembered for a known conversation.
   * `SCOPED_RULE_CONVERSATION_TTL_MS` by default, for the reasons given there. A longer time needs
   * `renewedAt`: while that fails, the default counts.
   */
  conversationTtlMs?: number;
  /** What the block says above the rules. By default the lifetimes given here for Minsky's tools. */
  note?: string;
  /** What a rule is remembered by. By default its name, or its path for a Codex caller. */
  shownKey?: (rule: { name: string; path: string; body: string }) => string;
  /** Told what went wrong inside. The answer of the file tool stands either way. */
  onFault?: (error: unknown) => void;
  /**
   * Generates the workspace's files from `.minsky/` without blocking. Started when the rules
   * folder is absent and the loader says it would be generated; at most one at a time per
   * workspace, and after a failure not before `SCOPED_RULE_GENERATE_RETRY_MS`. Without it an
   * absent folder delivers nothing, as in a project without rules.
   */
  generateRules?: (sessionDir: string) => Promise<CompileResult>;
  /** Where a rule file refused for its front matter is named. The error log by default. */
  reportRefused?: (message: string) => void;
}

export interface ScopedRuleDelivery {
  /**
   * The rules to add to this answer, or `null`. A block with no rules says in its `note` that
   * the rules could not be loaded and why. Never throws.
   */
  deliver(request: ScopedRuleRequest): ScopedRulesBlock | null;
  /**
   * A worker is about to start in this workspace: whatever was shown there is
   * shown again, to whoever touches a matching file next. Never throws.
   */
  workerStarting(sessionDir: string): void;
}

interface LoadedRule extends ParsedScopedRule {
  name: string;
  path: string;
}

/** The first sentence of a rule's text, skipping headings, comments and tables. */
export function firstSentence(body: string): string {
  const line = body
    .split("\n")
    .map((text) => text.trim())
    .find((text) => text !== "" && !/^(#|<!--|\||---|```)/.test(text));
  if (!line) return "";
  const end = line.search(/[.!?](\s|$)/);
  const sentence = end === -1 ? line : line.slice(0, end + 1);
  return sentence.length > SENTENCE_MAX_CHARS
    ? `${sentence.slice(0, SENTENCE_MAX_CHARS)}…`
    : sentence;
}

/**
 * The memory key and its lifetime. Any id that names a conversation counts as
 * known; a process hash or no id falls back to the workspace alone.
 */
function memoryOf(
  caller: string | undefined,
  sessionDir: string,
  conversationTtlMs: number = SCOPED_RULE_CONVERSATION_TTL_MS
): { key: string; ttl: number; conversation: string | null } {
  const parsed = caller ? parseAgentId(caller) : null;
  if (caller && parsed?.scope === "conv") {
    return {
      key: `${caller}|${sessionDir}`,
      ttl: conversationTtlMs,
      conversation: conversationIdFromAgentId(caller),
    };
  }
  return {
    key: `workspace|${sessionDir}`,
    ttl: SCOPED_RULE_UNKNOWN_CALLER_TTL_MS,
    conversation: null,
  };
}

/** Removes the entries of a time-stamped cache that are older than `maxAgeMs`. */
export function dropExpired(
  cache: Map<string, { at: number }>,
  now: number,
  maxAgeMs: number
): void {
  for (const [key, entry] of cache) {
    if (now - entry.at >= maxAgeMs) cache.delete(key);
  }
}

// A shared daemon can serve both guides from one checkout. Compile attempts and worker
// starts still belong to the workspace, but the parsed rules and what was seen do not.
function viewKey(key: string, view: ScopedRuleRequest["view"]): string {
  return view === "codex" ? `codex|${key}` : key;
}

const WORKER_START_ENTRY = "start";
const workerStartKey = (sessionDir: string) => `worker-start|${sessionDir}`;

export function createScopedRuleDelivery(deps: ScopedRuleDeliveryDeps): ScopedRuleDelivery {
  interface CachedRules {
    at: number;
    rules: LoadedRule[];
    note: string;
  }
  const cache = new Map<string, CachedRules>();

  /** The latest moment after which nothing shown before still counts. */
  function renewedAt(sessionDir: string, conversation: string | null): number {
    const workerStart = deps.store.get(workerStartKey(sessionDir))[WORKER_START_ENTRY]?.at ?? 0;
    let signal = 0;
    try {
      signal = conversation && deps.renewedAt ? deps.renewedAt(conversation) : 0;
    } catch (error) {
      // Without the signal only time can end the memory, so a longer lifetime does not hold.
      signal = deps.now() - SCOPED_RULE_CONVERSATION_TTL_MS;
      deps.onFault?.(error);
    }
    return Math.max(workerStart, Number.isFinite(signal) ? signal : 0);
  }

  /**
   * A workspace whose rules folder is being generated, or could not be. Kept apart from `cache`:
   * a folder that is not there, or an attempt that failed, is never remembered as "no rules".
   */
  const attempts = new Map<
    string,
    {
      running: boolean;
      failedAt?: number;
      detail?: string;
      /**
       * The compile started here failed or was stopped and a folder is there: it may hold a part
       * of the rules. It is not read until a compile started here has ended well.
       *
       * Decided by this record and not by a look at the folder. The compile's report names the
       * sources it could not read, not the files a stopped compile did not get to write, and a
       * compile stopped by its time limit writes no report. Which sources get a file is the
       * compile's own selection (globs, `alwaysApply`, the declared targets); checking the
       * folder against the sources would repeat that selection here.
       */
      partial?: boolean;
    }
  >();

  function startGenerating(sessionDir: string, generate: (dir: string) => Promise<CompileResult>) {
    cache.delete(sessionDir);
    cache.delete(viewKey(sessionDir, "codex"));
    attempts.set(sessionDir, { running: true });
    const failed = (detail: string) => {
      let partial = true;
      try {
        partial = deps.loader.listRuleFiles(sessionDir) !== null;
      } catch {
        // intentional-swallow: a folder that cannot be listed is not read as complete
      }
      attempts.set(sessionDir, { running: false, failedAt: deps.now(), detail, partial });
    };
    const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
    let compile: Promise<CompileResult>;
    try {
      compile = generate(sessionDir);
    } catch (error) {
      // intentional-swallow: said in the answer, and tried again after the retry time
      failed(reasonOf(error));
      return;
    }
    compile
      .then((result) => {
        if (!result.ok) return failed(result.detail || "the compile reported no reason");
        // A compile that ended well and left no folder would otherwise be started on every read.
        if (deps.loader.listRuleFiles(sessionDir) === null) {
          const leftOut = (result.skipped ?? []).map(describeSkippedSource).join("; ");
          return failed(
            `the compile ended without an error and ${RULES_DIR}/ is still not there` +
              `${leftOut ? `; it left out: ${leftOut}` : ""}`
          );
        }
        attempts.delete(sessionDir);
      })
      .catch((error: unknown) => failed(reasonOf(error)));
  }

  /**
   * What an answer says while the rules folder is absent, is being written by a compile started
   * here, or was left by one that failed; `null` where no rules folder is expected.
   */
  function notLoadedBlock(sessionDir: string): ScopedRulesBlock | null {
    const generate = deps.generateRules;
    if (!generate) return null;
    const attempt = attempts.get(sessionDir);
    if (!attempt && deps.loader.rulesAreGenerated?.(sessionDir) !== true) return null;
    if (attempt?.running) return { note: GENERATING_NOTE, rules: [] };
    if (
      attempt?.failedAt !== undefined &&
      deps.now() - attempt.failedAt < SCOPED_RULE_GENERATE_RETRY_MS
    ) {
      return { note: failedNote(attempt.detail ?? ""), rules: [] };
    }
    startGenerating(sessionDir, generate);
    const started = attempts.get(sessionDir);
    return {
      note: started?.running === false ? failedNote(started.detail ?? "") : GENERATING_NOTE,
      rules: [],
    };
  }

  /** A short Codex guide can use sources even when Claude's output is incomplete. */
  function loadRules(sessionDir: string, view: ScopedRuleRequest["view"]): CachedRules | null {
    const key = viewKey(sessionDir, view);
    const cached = cache.get(key);
    if (cached && deps.now() - cached.at < RULE_CACHE_MS) return cached;

    // Never inspect a folder being written or left partially written. After a failure
    // without output, only a new Claude folder ends the retry delay, not a Codex source.
    const attempt = attempts.get(sessionDir);
    const incomplete =
      attempt &&
      (attempt.running || attempt.partial || deps.loader.listRuleFiles(sessionDir) === null);
    if (incomplete && view !== "codex") return null;

    const unread: string[] = [];
    const names = incomplete
      ? deps.loader.listCodexSources?.(sessionDir, unread)
      : deps.loader.listRuleFiles(sessionDir, unread, view);
    if (!names) return null;
    const rules: LoadedRule[] = [];
    for (const file of names) {
      try {
        const path = scopedRulePath(file);
        const rule = readScopedRule(deps.loader, sessionDir, file);
        if (rule.patterns.length === 0) continue;
        const name = typeof file === "string" ? file.replace(/\.mdc?$/, "") : file.id;
        rules.push({ name, path, ...rule });
      } catch (error) {
        // The cache must retain failed reads as well as failed directory probes.
        const path = scopedRulePath(file);
        unread.push(path);
        const reason = error instanceof Error ? error.message : String(error);
        deps.onFault?.(new Error(`${path}: ${reason}`, { cause: error }));
        if (error instanceof FrontMatterRefusedError) {
          (deps.reportRefused ?? ((message) => log.error(message)))(error.message);
        }
      }
    }
    // A workspace's rules are of use for five seconds: without this a server that
    // runs for weeks would keep the rule texts of every workspace it ever served.
    dropExpired(cache, deps.now(), RULE_CACHE_MS);
    const own = deps.note ?? BLOCK_NOTE;
    const note = unread.length ? `${own} Could not read: ${unread.join(", ")}` : own;
    const entry = { at: deps.now(), rules, note };
    // A source-only answer must not hide completed output on the next read.
    if (!incomplete) {
      cache.set(key, entry);
      if (attempt) attempts.delete(sessionDir);
    }
    return entry;
  }

  function deliverUnguarded(request: ScopedRuleRequest): ScopedRulesBlock | null {
    if (deps.disabled()) return null;
    const sessionDir = resolve(request.sessionDir);
    const files = request.files
      .map((file) => toWorkspacePath(sessionDir, file))
      .filter((file): file is string => file !== null);
    if (files.length === 0) return null;

    const loaded = loadRules(sessionDir, request.view);
    if (loaded === null) return notLoadedBlock(sessionDir);
    const matching = loaded.rules.filter((rule) => rule.matches(files));
    if (matching.length === 0) return null;

    const {
      key: memoryKey,
      ttl,
      conversation,
    } = memoryOf(request.caller, sessionDir, deps.conversationTtlMs);
    const key = viewKey(memoryKey, request.view);
    const now = deps.now();
    const shown = Object.entries(deps.store.get(key));
    // Asked only when something was shown: a first read costs no extra lookup.
    const renewed = shown.length === 0 ? 0 : renewedAt(sessionDir, conversation);
    const live: ShownEntries = {};
    for (const [name, entry] of shown) {
      if (now - entry.at <= ttl && entry.at > renewed) live[name] = entry;
    }

    let room = request.roomChars ?? Number.POSITIVE_INFINITY;
    const delivered: DeliveredRule[] = [];
    for (const rule of matching) {
      // Codex can see a source during compilation and a same-name handwritten override
      // afterward. Remember each path once, even when the rule names are identical.
      const shownKey = deps.shownKey?.(rule) ?? (request.view === "codex" ? rule.path : rule.name);
      const seen = live[shownKey]?.level;
      if (seen === "full") continue;
      const base = {
        name: rule.name,
        path: rule.path,
        appliesTo: rule.patterns,
      };
      const short = !rule.pointerOnly && rule.body.length <= SCOPED_RULE_CHAR_LIMIT;
      const whole = request.mode === "full" && short && rule.body.length <= room;
      // A pointer is final only for a rule that never arrives whole.
      const final = request.mode === "full" && (whole || !short);
      if (!final && seen === "pointer") continue;
      delivered.push(
        whole
          ? { ...base, content: rule.body }
          : { ...base, summary: firstSentence(rule.body), omitted: OMITTED_NOTE }
      );
      if (whole) room -= rule.body.length;
      live[shownKey] = { at: now, level: final ? "full" : "pointer" };
    }
    if (delivered.length === 0) return null;

    // Remembered before the answer leaves: a store that cannot write shows nothing,
    // so a broken disk can never repeat every rule on every call.
    deps.store.put(key, live);
    return { note: loaded.note, rules: delivered };
  }

  return {
    deliver(request) {
      try {
        return deliverUnguarded(request);
      } catch (error) {
        // intentional-swallow: a rule is an addition; the file tool's own answer stands
        deps.onFault?.(error);
        return null;
      }
    },
    workerStarting(sessionDir) {
      try {
        if (deps.disabled()) return;
        deps.store.put(workerStartKey(resolve(sessionDir)), {
          [WORKER_START_ENTRY]: { at: deps.now(), level: "full" },
        });
      } catch {
        // intentional-swallow: the prompt for the worker must not fail over this; the
        // time limit still ends the memory
      }
    },
  };
}

/** True while the switch file exists. Checked on every call, so no restart is needed. */
export function scopedRuleDeliveryDisabled(
  stateDir: string = getMinskyStateDirWithOverride()
): boolean {
  return existsSync(join(stateDir, SCOPED_RULE_SWITCH_FILE));
}

let shared: ScopedRuleDelivery | undefined;

/** The delivery the tools use: real rule files, the file store, the switch file. */
export function defaultScopedRuleDelivery(): ScopedRuleDelivery {
  shared ??= createScopedRuleDelivery({
    loader: defaultScopedRuleLoader,
    store: createFileShownStore(),
    now: Date.now,
    disabled: () => scopedRuleDeliveryDisabled(),
    renewedAt: createRenewalSignals(),
    generateRules: (sessionDir) => startCompileOutputs(sessionDir, SESSION_COMPILE_LIMIT_MS),
  });
  return shared;
}
