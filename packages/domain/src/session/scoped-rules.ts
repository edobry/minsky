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

import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, posix, relative, resolve } from "node:path";
import { readTextFileSync } from "@minsky/shared/fs";
import { MANUAL_COMPILE_COMMAND, isMinskySourceCheckout } from "../compile/run-checkout-compile";
import { extractRuleDefinitionFromMdc, RULE_TS_SOURCE } from "../compile/rule-sources";
import {
  SOURCE_ROOT,
  MDC_EXTENSION,
  indexedSourceFiles,
  sourceId,
  type ScopedRuleFile as IndexedRuleFile,
} from "../compile/scoped-rule-index";
import { COMPILE_TARGET_ORDER, declaredCompileTargets } from "../compile/declared-targets";
import { assembleShortText, SHORT_TEXT_SOURCE, shortTextSetting } from "../compile/short-text";
import {
  parseShortTextScopes,
  SHORT_TEXT_SCOPES,
  type ShortTextScopes,
} from "../compile/short-text-scopes";
import { rulesConfigSchema } from "../configuration/schemas/rules";
import { parseYamlText } from "../configuration/parse-config-text";
import { deriveRulePresets, resolveActiveRules, type RuleTierInfo } from "../rules/rule-selection";
import {
  isSelectionConfigured,
  projectConfigPath,
  ruleSelectionFromConfig,
} from "../rules/selection-resolution";
import {
  FILE_SPECIFIC_RULES_HEADING,
  INDEXED_MDC_FILE as SOURCE_NAME,
  MONOLITHIC_GENERATED_BANNER,
} from "../rules/compile/banner-constants";
import { matchesGlobPatterns, parseGlobsField } from "../rules/glob-matcher";
import { parseFrontMatter } from "../text/front-matter";

export const SCOPED_RULES_HEADER = "## Scoped Rules";

export const RULES_DIR = ".claude/rules";
/** Where the rules are written by hand; the compile generates `RULES_DIR` from it. */
export const RULE_SOURCES_DIR = SOURCE_ROOT;
const NESTED_GUIDE = "CLAUDE.md";

const GUIDE_FILE = "AGENTS.md";

/** Unlike a module pointer, a moved Markdown rule has a body we can read as data. */
type ScopedRuleFile = IndexedRuleFile | { id: string; patterns: string[]; markdown: true };

function ruleId(file: ScopedRuleFile): string {
  return typeof file === "string" ? file.replace(/\.mdc?$/, "") : file.id;
}

export function scopedRulePath(file: ScopedRuleFile): string {
  if (typeof file !== "string") {
    return "markdown" in file
      ? `${RULE_SOURCES_DIR}/${file.id}${MDC_EXTENSION}`
      : `${RULE_SOURCES_DIR}/${file.id}/${RULE_TS_SOURCE}`;
  }
  return `${file.endsWith(MDC_EXTENSION) ? RULE_SOURCES_DIR : RULES_DIR}/${file}`;
}

/** Filesystem access for scoped rules. Tests inject an in-memory one. */
export interface ScopedRuleLoader {
  /**
   * Compiled Markdown names, indexed sources, or selected sources for a short Codex guide.
   * Returns null when neither exists. Report failed probes independently of usable matches.
   */
  listRuleFiles(sessionDir: string, unread?: string[], view?: "codex"): ScopedRuleFile[] | null;
  /** While Claude output is incomplete, return independent short-guide sources or null. */
  listCodexSources?(sessionDir: string, unread: string[]): ScopedRuleFile[] | null;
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
function selectedSourceFiles(
  fs: ScopedRuleFs,
  root: string,
  unread: string[],
  checkout: boolean,
  view?: "codex"
): ScopedRuleFile[] | null {
  const guide = join(root, GUIDE_FILE);
  const dir = join(root, RULE_SOURCES_DIR);
  const config = projectConfigPath(root);
  const hasConfig = fs.existsSync(config);
  const raw = hasConfig
    ? (parseYamlText(fs.readTextFileSync(config)) as Record<string, unknown>)
    : {};
  if (hasConfig && view === "codex" && shortTextSetting(raw, "codex")) {
    return shortCodexFiles(fs, root, guide, raw, unread);
  }
  if (checkout) return null;
  if (hasConfig) {
    const targets = declaredCompileTargets(raw);
    if (
      !targets ||
      targets.includes("claude-rules") ||
      targets.some((target) => !COMPILE_TARGET_ORDER.includes(target)) ||
      !targets.some((target) => target === "agents.md" || target.startsWith("codex-"))
    )
      return null;
    if (!targets.includes("agents.md")) return [];
  }

  try {
    if (!fs.existsSync(dir)) return hasConfig ? [] : null;
    // With both short guides, Claude's generated directory owns the additional scopes.
    if (hasConfig && shortTextSetting(raw, "claude")) return [];
    // A selected short Codex guide has no index. Discover ordinary Markdown directly
    // only for the exact generated guide. Keep honoring a long index until recompile.
    const text = fs.existsSync(guide) ? fs.readTextFileSync(guide) : undefined;
    let entries = text === undefined ? undefined : indexedSourceFiles(text);
    if (hasConfig && entries === null && shortTextSetting(raw, "codex")) {
      const source = fs.readTextFileSync(join(root, SHORT_TEXT_SOURCE));
      if (assembleShortText(source, "codex") !== text) return [];
      entries = undefined;
    }
    return indexedOrSelectedSources(fs, dir, entries, hasConfig ? raw : undefined, unread);
  } catch {
    // intentional-swallow: an unreadable guide or source cannot undo a declared
    // exclusion of Claude output. A project without a declaration needs a valid index.
    return hasConfig ? [] : null;
  }
}

// Do not let the ordinary config reader silently discard a misspelled selection field
// and turn a restricted set of sources into every rule in a short-guide workspace.
const shortRuleSelection = rulesConfigSchema.removeDefault().strict().optional();

/**
 * Only the exact short guide (possibly followed by a module index) or a declared
 * target in a fresh clone authorizes direct discovery of moved scopes.
 */
function shortCodexFiles(
  fs: ScopedRuleFs,
  root: string,
  guide: string,
  raw: Record<string, unknown>,
  unread: string[]
): ScopedRuleFile[] {
  const targets = declaredCompileTargets(raw);
  if (
    targets &&
    (!targets.includes("agents.md") ||
      targets.some((target) => !COMPILE_TARGET_ORDER.includes(target)))
  ) {
    return [];
  }
  if (!shortRuleSelection.safeParse(raw.rules).success) return [];
  const dir = join(root, RULE_SOURCES_DIR);
  const text = fs.existsSync(guide) ? fs.readTextFileSync(guide) : undefined;
  const entries = text === undefined ? undefined : indexedSourceFiles(text);
  // A selector edit can precede regeneration. Keep a valid long guide's index
  // under the current selection. Only a generated short guide with a module
  // index needs both the indexed sources and the scopes moved out of the guide.
  const indexed = entries?.some((file) => typeof file !== "string");
  const source = join(root, SHORT_TEXT_SOURCE);
  if (entries && (!indexed || !fs.existsSync(source))) {
    return indexedOrSelectedSources(fs, dir, entries, raw, unread) ?? [];
  }
  const short = assembleShortText(fs.readTextFileSync(source), "codex");
  if (entries && !text?.startsWith(`${short}\n${FILE_SPECIFIC_RULES_HEADING}\n`)) {
    return indexedOrSelectedSources(fs, dir, entries, raw, unread) ?? [];
  }
  if (!entries && (text === undefined ? !targets : text !== short)) return [];

  // Projects without moved rules can omit the list. A present but broken list still fails closed.
  const manifest = join(root, SHORT_TEXT_SCOPES);
  const scopes: ShortTextScopes = fs.existsSync(manifest)
    ? parseShortTextScopes(fs.readTextFileSync(manifest))
    : {};
  if (entries) {
    const ids = new Set(entries.map(sourceId));
    for (const id of Object.keys(scopes)) {
      const name = id + MDC_EXTENSION;
      if (!ids.has(id) && SOURCE_NAME.test(name) && fs.existsSync(join(dir, name))) {
        entries.push(name);
      }
    }
  }
  const selected = indexedOrSelectedSources(fs, dir, entries ?? undefined, raw, unread) ?? [];
  return selected.map((file): ScopedRuleFile => {
    // Only an explicit index supplies module globs. A same-name Claude copy may be stale.
    if (typeof file !== "string") return file;
    const id = sourceId(file);
    const added = Object.hasOwn(scopes, id) ? scopes[id] : undefined;
    return added ? { id, patterns: added, markdown: true } : file;
  });
}

function indexedOrSelectedSources(
  fs: ScopedRuleFs,
  dir: string,
  entries: IndexedRuleFile[] | null | undefined,
  raw: Record<string, unknown> | undefined,
  unread: string[]
): IndexedRuleFile[] | null {
  const available = (file: IndexedRuleFile): boolean => {
    const id = sourceId(file);
    if (id === "." || id === ".." || !SOURCE_NAME.test(id + MDC_EXTENSION)) return false;
    let probe = join(id, RULE_TS_SOURCE);
    try {
      const moduleExists = fs.existsSync(join(dir, probe));
      if (typeof file === "string") return !moduleExists;
      probe = id + MDC_EXTENSION;
      return moduleExists && !fs.existsSync(join(dir, probe));
    } catch {
      // intentional-swallow: exclude only this uncertain pair, and name the failed probe.
      unread.push(join(RULE_SOURCES_DIR, probe));
      return false;
    }
  };
  const indexed = entries?.filter(available);
  if (!raw) return indexed ?? null;
  // An empty selection still excludes previously generated Claude outputs.
  // Never infer which sources to deliver beside a foreign or unindexed guide.
  if (entries === null) return [];
  // A fresh clone can match Markdown directly. TypeScript patterns are data
  // supplied only by a completed compile, never by importing a workspace module.
  const names: IndexedRuleFile[] =
    indexed ??
    fs
      .readdirSync(dir)
      .filter((name) => SOURCE_NAME.test(name) && available(name))
      .sort();
  if (names.length === 0) return [];
  const selection = ruleSelectionFromConfig(raw);
  if (!isSelectionConfigured(selection)) return names;

  const ids = names.map(sourceId);
  const tiers = names.map((file): RuleTierInfo => {
    const id = sourceId(file);
    // As in compile/rule-sources, TypeScript sources are untiered for selection.
    if (typeof file !== "string") return { id };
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
  return names.filter((file) => active.has(sourceId(file)));
}

export function createScopedRuleLoader(
  fs: ScopedRuleFs,
  /** Whether the compile command exists in the workspace. Without it nothing counts as generated. */
  isSourceCheckout: (sessionDir: string) => boolean = () => false
): ScopedRuleLoader {
  function listSources(sessionDir: string, unread: string[], checkout: boolean, view?: "codex") {
    try {
      // Selection can change before the next compile updates the index.
      return selectedSourceFiles(fs, sessionDir, unread, checkout, view);
    } catch {
      // intentional-swallow: unreadable configuration authorizes neither
      // discovery nor reusing an earlier generated selection.
      return [];
    }
  }

  return {
    listCodexSources(sessionDir, unread) {
      // Skip consumer fallbacks and the entire Claude folder, even seemingly manual files.
      return listSources(sessionDir, unread, true, "codex");
    },
    rulesAreGenerated(sessionDir) {
      return fs.existsSync(join(sessionDir, RULE_SOURCES_DIR)) && isSourceCheckout(sessionDir);
    },
    listRuleFiles(sessionDir, unread = [], view) {
      const dir = join(sessionDir, RULES_DIR);
      let compiled: string[] | null;
      try {
        compiled = fs.existsSync(dir)
          ? fs
              .readdirSync(dir)
              .filter((name) => name.endsWith(".md"))
              .sort()
          : null;
      } catch {
        // intentional-swallow: a broken Claude directory must not hide independent Codex sources.
        unread.push(`${RULES_DIR}/`);
        compiled = [];
      }
      // The checkout normally regenerates Claude output. A short Codex guide needs its
      // own source view even when the long Claude guide and its rule files are current.
      if (!compiled && !fs.existsSync(join(sessionDir, RULE_SOURCES_DIR))) return compiled;
      const checkout = isSourceCheckout(sessionDir);
      if (checkout && view !== "codex") return compiled;
      const indexed = listSources(sessionDir, unread, checkout, view);
      if (!indexed || (!compiled && indexed.length === 0 && view !== "codex")) return compiled;
      // Old generated Claude rules may
      // describe a different selection, but hand-written ones are independent.
      const manual = (compiled ?? []).filter((name) => {
        try {
          const path = join(dir, name);
          // The compiler places its marker on the first line after front matter.
          // A quotation further down in a hand-written rule does not confer ownership.
          const body = parseFrontMatter(fs.readTextFileSync(path), path).content;
          return body.split(/\r?\n/, 1)[0] !== MONOLITHIC_GENERATED_BANNER;
        } catch {
          // An unreadable entry cannot establish ownership over a working same-name source.
          unread.push(scopedRulePath(name));
          return false;
        }
      });
      // Keep a handwritten override once, in both the prompt and the file answer.
      const overrides = new Set(manual.map((name) => name.slice(0, -".md".length)));
      return [...manual, ...indexed.filter((entry) => !overrides.has(ruleId(entry)))];
    },
    readRuleFile(sessionDir, name) {
      return fs.readTextFileSync(join(sessionDir, scopedRulePath(name)));
    },
    fileExists(sessionDir, relativePath) {
      return fs.existsSync(join(sessionDir, relativePath));
    },
  };
}

/** Check the resolved path on every read, including after a rule was listed. */
function workspaceLoader(root: string): ScopedRuleLoader {
  const checked = (path: string): string => {
    const actual = realpathSync(path);
    if (!toWorkspacePath(realpathSync(root), actual)) {
      throw new Error("Scoped rule input is outside the workspace");
    }
    // Selection is keyed by source name. A link to a disabled sibling must
    // not deliver it under a second id. A shared copy may keep its own name.
    if (path.endsWith(MDC_EXTENSION) && basename(actual) !== basename(path)) {
      throw new Error("Scoped rule link changes the source id");
    }
    return actual;
  };
  const files: ScopedRuleFs = {
    // Only a missing entry permits fresh-clone discovery. A dangling link is
    // present but unreadable, so let checked() report the failure.
    existsSync: (path) => Boolean(lstatSync(path, { throwIfNoEntry: false }) && checked(path)),
    readdirSync: (path) => readdirSync(checked(path)),
    readTextFileSync: (path) => readTextFileSync(checked(path)),
  };
  return createScopedRuleLoader(files, (dir) =>
    isMinskySourceCheckout(dir, { exists: files.existsSync, read: files.readTextFileSync })
  );
}

export const defaultScopedRuleLoader: ScopedRuleLoader = {
  rulesAreGenerated: (root) => workspaceLoader(root).rulesAreGenerated?.(root) ?? false,
  listCodexSources: (root, unread) =>
    workspaceLoader(root).listCodexSources?.(root, unread) ?? null,
  listRuleFiles: (root, unread, view) => workspaceLoader(root).listRuleFiles(root, unread, view),
  readRuleFile: (root, name) => workspaceLoader(root).readRuleFile(root, name),
  fileExists: (root, path) => workspaceLoader(root).fileExists(root, path),
};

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
  pointerOnly?: boolean;
  matches(files: string[]): boolean;
}

/** Use the source matcher for .mdc exclusions and Claude's compiled glob syntax for paths. */
export function parseScopedRule(raw: string, path: string, added?: string[]): ParsedScopedRule {
  if (path.endsWith(MDC_EXTENSION)) {
    const parsed = extractRuleDefinitionFromMdc(raw, path);
    if ("error" in parsed) throw new Error(parsed.error);
    const { alwaysApply, globs, content } = parsed.rule;
    // Same union as applyShortTextScopes. Keep exclusions and never promote an unlisted rule.
    const patterns = added
      ? [...new Set([...parseGlobsField(globs), ...added])]
      : alwaysApply
        ? []
        : parseGlobsField(globs);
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

/** Module globs are data from the generated guide. Do not open the module here. */
export function readScopedRule(
  loader: ScopedRuleLoader,
  sessionDir: string,
  file: ScopedRuleFile
): ParsedScopedRule {
  if (typeof file === "string" || "markdown" in file) {
    const name = typeof file === "string" ? file : `${file.id}${MDC_EXTENSION}`;
    return parseScopedRule(
      loader.readRuleFile(sessionDir, name),
      join(sessionDir, scopedRulePath(file)),
      typeof file === "string" ? undefined : file.patterns
    );
  }
  const { patterns } = file;
  return {
    patterns,
    body: "Read the TypeScript rule as text without running it.",
    pointerOnly: true,
    matches: (files) => matchesGlobPatterns(patterns, files),
  };
}

function nestedGuides(
  sessionDir: string,
  files: string[],
  loader: ScopedRuleLoader,
  unread: string[]
): string[] {
  const found = new Set<string>();
  for (const file of files) {
    // Stops before ".", so the root CLAUDE.md (already loaded) is never listed.
    for (let dir = posix.dirname(file); dir !== "."; dir = posix.dirname(dir)) {
      const guide = `${dir}/${NESTED_GUIDE}`;
      if (found.has(guide) || unread.includes(guide)) continue;
      try {
        if (loader.fileExists(sessionDir, guide)) found.add(guide);
      } catch {
        // intentional-swallow: report this guide but keep checking its ancestors.
        unread.push(guide);
      }
    }
  }
  return [...found].sort();
}

/**
 * Find what applies to `scope` (absolute or workspace-relative entries). Rule
 * files are read only when there is a scope. Returns `null` when the workspace
 * has no rules folder. A caller that opts into standalone guides also checks
 * ancestor directories in that case, unless generated rules might be missing.
 */
export function findScopedRules(
  sessionDir: string,
  scope: string[],
  loader: ScopedRuleLoader = defaultScopedRuleLoader,
  options?: { includeStandaloneGuides: boolean }
): ScopedRules | null {
  const unread: string[] = [];
  let names: ScopedRuleFile[] | null;
  try {
    names = loader.listRuleFiles(sessionDir, unread);
  } catch {
    // intentional-swallow: reported to the worker as unread in the prompt
    unread.push(`${RULES_DIR}/`);
    names = [];
  }
  if (names === null) {
    if (!options?.includeStandaloneGuides) return null;
    try {
      if (loader.rulesAreGenerated?.(sessionDir)) return null;
    } catch {
      // intentional-swallow: an unreadable policy cannot establish that no rules are needed.
      return null;
    }
    names = [];
  }

  const files = scope
    .map((entry) => toWorkspacePath(sessionDir, entry))
    .filter((path): path is string => path !== null);

  const directory =
    names.length > 0 &&
    names.every((file) => typeof file !== "string" || file.endsWith(MDC_EXTENSION))
      ? RULE_SOURCES_DIR
      : RULES_DIR;
  const rules: string[] = [];
  for (const name of scope.length > 0 ? names : []) {
    const path = scopedRulePath(name);
    try {
      if (readScopedRule(loader, sessionDir, name).matches(files)) rules.push(path);
    } catch {
      // intentional-swallow: reported to the worker as unread in the prompt
      unread.push(path);
    }
  }

  const claudeMdFiles =
    directory === RULES_DIR ? nestedGuides(sessionDir, files, loader, unread) : [];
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
