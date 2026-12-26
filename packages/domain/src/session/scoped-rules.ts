/**
 * Path-scoped rules for a dispatched worker (mt#5784).
 *
 * Minsky's file tools add a file's matching rules to their answer
 * (`scoped-rule-delivery.ts`): a long rule as a pointer only, a search as a
 * pointer only. The shell and `session_exec` bring none, native tools bring them
 * only in the checkout the chat started in, and Minsky's tools deliver no nested
 * CLAUDE.md. The generated prompt says so, keeps the check by hand for where no
 * rule comes, and names the rules and nested CLAUDE.md files that match the
 * dispatch's file list; bodies are not copied.
 */

import { existsSync, readdirSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import { readTextFileSync } from "@minsky/shared/fs";
import { MANUAL_COMPILE_COMMAND, isMinskySourceCheckout } from "../compile/run-checkout-compile";
import { extractRuleDefinitionFromMdc } from "../compile/rule-sources";
import { COMPILE_TARGET_ORDER, declaredCompileTargets } from "../compile/declared-targets";
import { shortTextSetting } from "../compile/short-text";
import { parseYamlText } from "../configuration/parse-config-text";
import { deriveRulePresets, resolveActiveRules, type RuleTierInfo } from "../rules/rule-selection";
import {
  isSelectionConfigured,
  projectConfigPath,
  ruleSelectionFromConfig,
} from "../rules/selection-resolution";
import {
  FILE_SPECIFIC_RULES_END,
  FILE_SPECIFIC_RULES_HEADING,
  MONOLITHIC_GENERATED_BANNER,
} from "../rules/compile/banner-constants";
import { matchesGlobPatterns, parseGlobsField } from "../rules/glob-matcher";
import { parseFrontMatter } from "../text/front-matter";

export const SCOPED_RULES_HEADER = "## Scoped Rules";

export const RULES_DIR = ".claude/rules";
/** Where the rules are written by hand; the compile generates `RULES_DIR` from it. */
export const RULE_SOURCES_DIR = ".minsky/rules";
const NESTED_GUIDE = "CLAUDE.md";

const GUIDE_FILE = "AGENTS.md";
const MDC_EXTENSION = ".mdc";
const SOURCE_NAME = /^[\w-][\w. -]*\.mdc$/;
const SOURCE_LINK_PREFIX = `- \`${RULE_SOURCES_DIR}/`;

/**
 * Only the compiler's own index opts a rule into delivery. Walking the whole
 * sources directory would bring back disabled rules and a foreign guide might
 * just be discussing the format. Accept flat file names, never paths from prose.
 */
function indexedSourceFiles(guide: string): string[] | null {
  const lines = guide.split(/\r?\n/);
  if (lines[0] !== MONOLITHIC_GENERATED_BANNER) return null;
  if (lines.findLast((line) => line.trim()) !== FILE_SPECIFIC_RULES_END) return null;
  const start = lines.lastIndexOf(FILE_SPECIFIC_RULES_HEADING);
  if (start < 0) return null;

  const names = new Set<string>();
  for (const line of lines.slice(start + 1)) {
    if (/^\s*#{1,6}(?:\s|$)/.test(line)) break;
    if (!line.startsWith(SOURCE_LINK_PREFIX) || !line.endsWith("`")) continue;
    const name = line.slice(SOURCE_LINK_PREFIX.length, -1);
    if (SOURCE_NAME.test(name)) names.add(name);
  }
  return names.size > 0 ? [...names].sort() : null;
}

export function scopedRulePath(name: string): string {
  return `${name.endsWith(MDC_EXTENSION) ? RULE_SOURCES_DIR : RULES_DIR}/${name}`;
}

/** Filesystem access for scoped rules. Tests inject an in-memory one. */
export interface ScopedRuleLoader {
  /**
   * Compiled Markdown names, or indexed .mdc names in a Codex-only project.
   * Returns null when neither exists. Throws for an unlistable compiled folder.
   */
  listRuleFiles(sessionDir: string): string[] | null;
  /** Raw text of one rule file. Throws when it cannot be read. */
  readRuleFile(sessionDir: string, name: string): string;
  fileExists(sessionDir: string, relativePath: string): boolean;
  /**
   * Whether an absent rules folder is one the workspace's compile would generate: the workspace
   * has rule sources and is a checkout where `bun run src/cli.ts compile` exists. Asked only when
   * the folder is absent. Without it, an absent folder means "this project has no rules", as in a
   * project that never had any.
   */
  rulesAreGenerated?(sessionDir: string): boolean;
}

/** The filesystem calls the loader makes. */
export interface ScopedRuleFs {
  existsSync(path: string): boolean;
  readdirSync(path: string): string[];
  readTextFileSync(path: string): string;
}

/**
 * Consumer workspaces can lack ignored outputs. Resolve the declared Codex selection
 * using data only. Never run a checkout command or load a project's rule modules.
 */
function selectedSourceFiles(fs: ScopedRuleFs, root: string, guide: string): string[] | null {
  const indexed = fs.existsSync(guide) ? indexedSourceFiles(fs.readTextFileSync(guide)) : undefined;
  if (indexed === null) return null; // Never infer ownership from config beside a foreign guide.
  const config = projectConfigPath(root);
  if (!fs.existsSync(config)) return indexed ?? null;
  const raw = parseYamlText(fs.readTextFileSync(config)) as Record<string, unknown>;
  const targets = declaredCompileTargets(raw);
  if (
    !targets?.includes("agents.md") ||
    targets.includes("claude-rules") ||
    targets.some((target) => !COMPILE_TARGET_ORDER.includes(target)) ||
    shortTextSetting(raw)
  )
    return null;

  const dir = join(root, RULE_SOURCES_DIR);
  const names = fs
    .readdirSync(dir)
    .filter((name) => SOURCE_NAME.test(name) && (!indexed || indexed.includes(name)))
    .filter((name) => !fs.existsSync(join(dir, name.slice(0, -MDC_EXTENSION.length), "rule.ts")))
    .sort();
  if (names.length === 0) return null;
  const selection = ruleSelectionFromConfig(raw);
  if (!isSelectionConfigured(selection)) return names;

  const ids = names.map((name) => name.slice(0, -MDC_EXTENSION.length));
  const tiers = ids.map((id): RuleTierInfo => {
    const path = join(dir, id + MDC_EXTENSION);
    try {
      const parsed = extractRuleDefinitionFromMdc(fs.readTextFileSync(path), path);
      if ("rule" in parsed) {
        return { id, tier: parsed.rule.tier, minimumRung: parsed.rule.minimumRung };
      }
    } catch {
      // intentional-swallow: keep unread names so the normal reader reports them.
    }
    return { id };
  });
  const presets = deriveRulePresets(tiers, ids, selection.rung);
  const active = resolveActiveRules(ids, selection, { tiers, presets });
  return ids.filter((id) => active.has(id)).map((id) => id + MDC_EXTENSION);
}

export function createScopedRuleLoader(
  fs: ScopedRuleFs,
  /** Whether the compile command exists in the workspace. Without it nothing counts as generated. */
  isSourceCheckout: (sessionDir: string) => boolean = () => false
): ScopedRuleLoader {
  return {
    rulesAreGenerated(sessionDir) {
      return fs.existsSync(join(sessionDir, RULE_SOURCES_DIR)) && isSourceCheckout(sessionDir);
    },
    listRuleFiles(sessionDir) {
      const dir = join(sessionDir, RULES_DIR);
      const compiled = fs.existsSync(dir)
        ? fs
            .readdirSync(dir)
            .filter((name) => name.endsWith(".md"))
            .sort()
        : null;
      const guide = join(sessionDir, GUIDE_FILE);
      // Minsky's own checkout regenerates the missing folder. Never substitute its sources.
      if (!fs.existsSync(join(sessionDir, RULE_SOURCES_DIR)) || isSourceCheckout(sessionDir)) {
        return compiled;
      }
      try {
        // Project selection can change before the next compile updates its index.
        const indexed = selectedSourceFiles(fs, sessionDir, guide);
        if (!indexed) return compiled;
        const existing = new Set(compiled);
        return [...(compiled ?? []), ...indexed.filter((name) => !existing.has(name.slice(0, -1)))];
      } catch {
        // intentional-swallow: unreadable ownership evidence cannot opt a project in.
        return compiled;
      }
    },
    readRuleFile(sessionDir, name) {
      return fs.readTextFileSync(join(sessionDir, scopedRulePath(name)));
    },
    fileExists(sessionDir, relativePath) {
      return fs.existsSync(join(sessionDir, relativePath));
    },
  };
}

export const defaultScopedRuleLoader = createScopedRuleLoader(
  {
    existsSync,
    readdirSync: (path) => readdirSync(path),
    readTextFileSync,
  },
  (sessionDir) => isMinskySourceCheckout(sessionDir)
);

/**
 * The prompt section for a workspace whose rules folder is not there and would be generated: the
 * worker is told so and what to run, where an empty section would read as "no rule applies".
 */
function rulesNotGeneratedSection(readOnly: boolean): string {
  const verb = readOnly ? "reviewing" : "editing";
  return (
    `\n${SCOPED_RULES_HEADER}\n\n` +
    `The rules tied to files could not be listed: \`${RULES_DIR}/\` is not in this workspace. ` +
    `It is generated from \`${RULE_SOURCES_DIR}/\`. Run \`${MANUAL_COMPILE_COMMAND}\` in the ` +
    `workspace, then check \`${RULES_DIR}/\` by hand for rules whose \`paths\` match each file, ` +
    `before ${verb} it. Minsky's file tools start that compile by themselves at the first file ` +
    `they touch there and say so in their answer; the shell and \`session_exec\` do not.`
  );
}

export interface ScopedRules {
  /** Which folder to check by hand, including when no scope file matches. */
  directory: typeof RULES_DIR | typeof RULE_SOURCES_DIR;
  /** Workspace-relative rule files matching a scope file. */
  rules: string[];
  /** Workspace-relative nested CLAUDE.md files above a scope file. */
  claudeMdFiles: string[];
  /** Rule files (or the rules folder) that could not be read. */
  unread: string[];
}

/** Workspace-relative form of a scope entry, or `null` when it lies outside. */
export function toWorkspacePath(sessionDir: string, entry: string): string | null {
  const path = relative(sessionDir, resolve(sessionDir, entry));
  if (path === "" || path === ".." || path.startsWith("../") || isAbsolute(path)) return null;
  return path;
}

export interface ParsedScopedRule {
  patterns: string[];
  body: string;
  matches(files: string[]): boolean;
}

/** Use the source matcher for .mdc exclusions and Claude's compiled glob syntax for paths. */
export function parseScopedRule(raw: string, path: string): ParsedScopedRule {
  if (path.endsWith(MDC_EXTENSION)) {
    const parsed = extractRuleDefinitionFromMdc(raw, path);
    if ("error" in parsed) throw new Error(parsed.error);
    const { alwaysApply, globs, content } = parsed.rule;
    const patterns = alwaysApply ? [] : parseGlobsField(globs);
    return { patterns, body: content, matches: (files) => matchesGlobPatterns(patterns, files) };
  }
  const parsed = parseFrontMatter(raw, path);
  const patterns = parseGlobsField(parsed.data["paths"]);
  const globs = patterns.map((pattern) => new Bun.Glob(pattern));
  return {
    patterns,
    body: parsed.content.trim(),
    matches: (files) => files.some((file) => globs.some((glob) => glob.match(file))),
  };
}

function nestedGuides(sessionDir: string, files: string[], loader: ScopedRuleLoader): string[] {
  const found = new Set<string>();
  for (const file of files) {
    // Stops before ".", so the root CLAUDE.md (already loaded) is never listed.
    for (let dir = posix.dirname(file); dir !== "."; dir = posix.dirname(dir)) {
      const guide = `${dir}/${NESTED_GUIDE}`;
      if (loader.fileExists(sessionDir, guide)) found.add(guide);
    }
  }
  return [...found].sort();
}

/**
 * Find what applies to `scope` (absolute or workspace-relative entries). Rule
 * files are read only when there is a scope. Returns `null` when the workspace
 * has no rules folder.
 */
export function findScopedRules(
  sessionDir: string,
  scope: string[],
  loader: ScopedRuleLoader = defaultScopedRuleLoader
): ScopedRules | null {
  const unread: string[] = [];
  let names: string[] | null;
  try {
    names = loader.listRuleFiles(sessionDir);
  } catch {
    // intentional-swallow: reported to the worker as unread in the prompt
    unread.push(`${RULES_DIR}/`);
    names = [];
  }
  if (names === null) return null;

  const files = scope
    .map((entry) => toWorkspacePath(sessionDir, entry))
    .filter((path): path is string => path !== null);

  const directory = names[0]?.endsWith(MDC_EXTENSION) ? RULE_SOURCES_DIR : RULES_DIR;
  const rules: string[] = [];
  for (const name of scope.length > 0 ? names : []) {
    const path = scopedRulePath(name);
    try {
      const raw = loader.readRuleFile(sessionDir, name);
      if (parseScopedRule(raw, path).matches(files)) rules.push(path);
    } catch {
      // intentional-swallow: reported to the worker as unread in the prompt
      unread.push(path);
    }
  }

  const claudeMdFiles = directory === RULES_DIR ? nestedGuides(sessionDir, files, loader) : [];
  return { directory, rules, claudeMdFiles, unread };
}

const bullets = (paths: string[]) => paths.map((path) => `- ${path}`).join("\n");

/** The prompt section, or `""` when the workspace has no rules folder. */
export function renderScopedRulesSection(
  sessionDir: string,
  scope: string[] | undefined,
  readOnly: boolean,
  loader: ScopedRuleLoader = defaultScopedRuleLoader
): string {
  const hasScope = scope !== undefined && scope.length > 0;
  const found = findScopedRules(sessionDir, scope ?? [], loader);
  if (found === null) {
    let generated = false;
    try {
      generated = loader.rulesAreGenerated?.(sessionDir) === true;
    } catch {
      // intentional-swallow: a workspace that cannot be read is treated as one without rules
    }
    return generated ? rulesNotGeneratedSection(readOnly) : "";
  }

  const verb = readOnly ? "reviewing" : "editing";
  const fromSources = found.directory === RULE_SOURCES_DIR;
  const manualCheck = fromSources
    ? `Where no rule comes, check the \`globs\` of the \`${RULE_SOURCES_DIR}/\` files selected by the project before ${verb}.`
    : `Native tools bring them only in the checkout the chat started in. Where no rule comes, check \`${RULES_DIR}/\` by hand for rules whose \`paths\` match the file, before ${verb} it. Minsky's tools deliver no nested ${NESTED_GUIDE}: look in the file's folders.`;
  const parts = [
    `Rules tied to a file come with the answer when you read, write, edit or search-and-replace it through Minsky's file tools. A rule over 8,000 characters comes as name, first sentence and path only: read it at that path before ${verb} the file. A search gives a pointer only: open the rules it names. The shell and \`session_exec\` bring no rules. ${manualCheck}`,
  ];

  const unreadNote =
    found.unread.length > 0
      ? `These could not be read, so whether they apply is unknown. Check them yourself:\n${bullets(found.unread)}`
      : null;

  if (hasScope) {
    const matches = [...found.rules, ...found.claudeMdFiles];
    if (matches.length > 0) {
      parts.push(
        `Read these before ${verb} (paths are relative to the workspace):\n${bullets(matches)}`
      );
    } else {
      parts.push(
        unreadNote
          ? "Nothing that could be read matches the listed scope."
          : fromSources
            ? "No file-specific rule matches the listed scope."
            : "No rule or nested CLAUDE.md matches the listed scope."
      );
    }
  }
  if (unreadNote) parts.push(unreadNote);

  return `\n${SCOPED_RULES_HEADER}\n\n${parts.join("\n\n")}`;
}
