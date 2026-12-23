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

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import matter from "gray-matter";
import { readTextFileSync } from "@minsky/shared/fs";
import { getMinskyStateDirWithOverride } from "@minsky/shared/paths";
import { parseAgentId } from "../agent-identity/format";
import { parseGlobsField } from "../rules/glob-matcher";
import { defaultScopedRuleLoader, toWorkspacePath, type ScopedRuleLoader } from "./scoped-rules";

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
 * How long a shown rule is remembered for a known conversation. The server
 * cannot see that a conversation was condensed, and a worker reports its
 * parent's id, so the memory has to end by itself.
 */
export const SCOPED_RULE_CONVERSATION_TTL_MS = 4 * 60 * 60 * 1000;
/** Without a conversation id: once per workspace and hour. */
export const SCOPED_RULE_UNKNOWN_CALLER_TTL_MS = 60 * 60 * 1000;

/** While this file exists in Minsky's state folder, no rule is delivered. */
export const SCOPED_RULE_SWITCH_FILE = "scoped-rule-delivery.off";

const RULES_DIR = ".claude/rules";
const SHOWN_DIR = "scoped-rules-shown";
const RULE_CACHE_MS = 5_000;
const SENTENCE_MAX_CHARS = 200;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

const BLOCK_NOTE =
  "Project rules for files matching the listed paths. Shown once per conversation and " +
  "workspace. They are not part of any file: follow them, do not copy them into a file.";
const OMITTED_NOTE =
  "Not shown in full. Read it with session_read_file at this path before changing a matching file.";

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
  /** The server-resolved caller id, when there is one. */
  caller: string | undefined;
  /** `full` for a read or a write; `pointer` for a search. */
  mode: ShownLevel;
}

export interface ScopedRuleDeliveryDeps {
  loader: ScopedRuleLoader;
  store: ShownStore;
  now: () => number;
  disabled: () => boolean;
}

export interface ScopedRuleDelivery {
  /** The rules to add to this answer, or `null`. Never throws. */
  deliver(request: ScopedRuleRequest): ScopedRulesBlock | null;
}

interface LoadedRule {
  name: string;
  file: string;
  patterns: string[];
  globs: Bun.Glob[];
  body: string;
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
function memoryOf(caller: string | undefined, sessionDir: string): { key: string; ttl: number } {
  const parsed = caller ? parseAgentId(caller) : null;
  if (caller && parsed?.scope === "conv") {
    return { key: `${caller}|${sessionDir}`, ttl: SCOPED_RULE_CONVERSATION_TTL_MS };
  }
  return { key: `workspace|${sessionDir}`, ttl: SCOPED_RULE_UNKNOWN_CALLER_TTL_MS };
}

export function createScopedRuleDelivery(deps: ScopedRuleDeliveryDeps): ScopedRuleDelivery {
  const cache = new Map<string, { at: number; rules: LoadedRule[] }>();

  function loadRules(sessionDir: string): LoadedRule[] {
    const cached = cache.get(sessionDir);
    if (cached && deps.now() - cached.at < RULE_CACHE_MS) return cached.rules;

    const rules: LoadedRule[] = [];
    for (const file of deps.loader.listRuleFiles(sessionDir) ?? []) {
      try {
        // The options object turns off gray-matter's content cache (see scoped-rules.ts).
        const parsed = matter(deps.loader.readRuleFile(sessionDir, file), {});
        const patterns = parseGlobsField(parsed.data["paths"]);
        if (patterns.length === 0) continue;
        rules.push({
          name: file.replace(/\.md$/, ""),
          file,
          patterns,
          globs: patterns.map((pattern) => new Bun.Glob(pattern)),
          body: parsed.content.trim(),
        });
      } catch {
        // intentional-swallow: one unreadable rule must not cost the others, or the read
      }
    }
    cache.set(sessionDir, { at: deps.now(), rules });
    return rules;
  }

  function deliverUnguarded(request: ScopedRuleRequest): ScopedRulesBlock | null {
    if (deps.disabled()) return null;
    const files = request.files
      .map((file) => toWorkspacePath(request.sessionDir, file))
      .filter((file): file is string => file !== null);
    if (files.length === 0) return null;

    const matching = loadRules(request.sessionDir).filter((rule) =>
      files.some((file) => rule.globs.some((glob) => glob.match(file)))
    );
    if (matching.length === 0) return null;

    const { key, ttl } = memoryOf(request.caller, request.sessionDir);
    const now = deps.now();
    const live: ShownEntries = {};
    for (const [name, entry] of Object.entries(deps.store.get(key))) {
      if (now - entry.at <= ttl) live[name] = entry;
    }

    const delivered: DeliveredRule[] = [];
    for (const rule of matching) {
      const seen = live[rule.name]?.level;
      if (seen === "full" || (seen === "pointer" && request.mode === "pointer")) continue;
      const base = {
        name: rule.name,
        path: `${RULES_DIR}/${rule.file}`,
        appliesTo: rule.patterns,
      };
      const whole = request.mode === "full" && rule.body.length <= SCOPED_RULE_CHAR_LIMIT;
      delivered.push(
        whole
          ? { ...base, content: rule.body }
          : { ...base, summary: firstSentence(rule.body), omitted: OMITTED_NOTE }
      );
      live[rule.name] = { at: now, level: request.mode };
    }
    if (delivered.length === 0) return null;

    // Remembered before the answer leaves: a store that cannot write shows nothing,
    // so a broken disk can never repeat every rule on every call.
    deps.store.put(key, live);
    return { note: BLOCK_NOTE, rules: delivered };
  }

  return {
    deliver(request) {
      try {
        return deliverUnguarded(request);
      } catch {
        // intentional-swallow: a rule is an addition; the file tool's own answer stands
        return null;
      }
    },
  };
}

export function createMemoryShownStore(): ShownStore {
  const entries = new Map<string, ShownEntries>();
  return {
    get: (key) => ({ ...(entries.get(key) ?? {}) }),
    put: (key, value) => void entries.set(key, { ...value }),
  };
}

/**
 * One small JSON file per conversation and workspace under the state folder, so
 * a server restart does not show everything again. No database is involved.
 * Files not written for a day are removed.
 */
export function createFileShownStore(
  dir: string = join(getMinskyStateDirWithOverride(), SHOWN_DIR),
  now: () => number = Date.now
): ShownStore {
  const maxAgeMs = 6 * SCOPED_RULE_CONVERSATION_TTL_MS;
  let lastSweep = 0;
  const fileOf = (key: string) =>
    join(dir, `${createHash("sha256").update(key).digest("hex").slice(0, 32)}.json`);

  function sweep(): void {
    if (now() - lastSweep < SWEEP_INTERVAL_MS) return;
    lastSweep = now();
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      try {
        if (now() - statSync(path).mtimeMs > maxAgeMs) unlinkSync(path);
      } catch {
        // intentional-swallow: another process may have removed it first
      }
    }
  }

  return {
    get(key) {
      const path = fileOf(key);
      if (!existsSync(path)) return {};
      const parsed: unknown = JSON.parse(readTextFileSync(path));
      return parsed !== null && typeof parsed === "object" ? (parsed as ShownEntries) : {};
    },
    put(key, entries) {
      mkdirSync(dir, { recursive: true });
      const path = fileOf(key);
      const temp = `${path}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify(entries));
      renameSync(temp, path);
      sweep();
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
  });
  return shared;
}
