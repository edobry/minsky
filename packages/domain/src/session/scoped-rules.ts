/**
 * Path-scoped rules for a dispatched worker (mt#5784).
 *
 * Claude Code does not load a workspace's path-scoped rules or nested CLAUDE.md
 * files for a worker that started in another folder, nor for a file read through
 * an MCP tool such as the session file tools. The generated prompt therefore
 * names the ones that match the dispatch's file list. It names them only; bodies
 * are not copied.
 */

import { existsSync, readdirSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import matter from "gray-matter";
import { readTextFileSync } from "@minsky/shared/fs";
import { parseGlobsField } from "../rules/glob-matcher";

export const SCOPED_RULES_HEADER = "## Scoped Rules";

const RULES_DIR = ".claude/rules";
const NESTED_GUIDE = "CLAUDE.md";

/** Filesystem access for scoped rules. Tests inject an in-memory one. */
export interface ScopedRuleLoader {
  /**
   * Names of the `*.md` files in `<sessionDir>/.claude/rules`. `null` when the
   * folder is absent; throws when it is present and cannot be listed.
   */
  listRuleFiles(sessionDir: string): string[] | null;
  /** Raw text of one rule file. Throws when it cannot be read. */
  readRuleFile(sessionDir: string, name: string): string;
  fileExists(sessionDir: string, relativePath: string): boolean;
}

/** The filesystem calls the loader makes. */
export interface ScopedRuleFs {
  existsSync(path: string): boolean;
  readdirSync(path: string): string[];
  readTextFileSync(path: string): string;
}

export function createScopedRuleLoader(fs: ScopedRuleFs): ScopedRuleLoader {
  return {
    listRuleFiles(sessionDir) {
      const dir = join(sessionDir, RULES_DIR);
      if (!fs.existsSync(dir)) return null;
      return fs
        .readdirSync(dir)
        .filter((name) => name.endsWith(".md"))
        .sort();
    },
    readRuleFile(sessionDir, name) {
      return fs.readTextFileSync(join(sessionDir, RULES_DIR, name));
    },
    fileExists(sessionDir, relativePath) {
      return fs.existsSync(join(sessionDir, relativePath));
    },
  };
}

export const defaultScopedRuleLoader = createScopedRuleLoader({
  existsSync,
  readdirSync: (path) => readdirSync(path),
  readTextFileSync,
});

export interface ScopedRules {
  /** Workspace-relative rule files whose `paths` match a scope file. */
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

function rulePathPatterns(raw: string): string[] {
  // The explicit options object turns off gray-matter's content cache, which
  // otherwise returns an unparsed result on the second read of malformed YAML.
  return parseGlobsField(matter(raw, {}).data["paths"]);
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

  const rules: string[] = [];
  for (const name of scope.length > 0 ? names : []) {
    try {
      const globs = rulePathPatterns(loader.readRuleFile(sessionDir, name)).map(
        (pattern) => new Bun.Glob(pattern)
      );
      if (files.some((file) => globs.some((glob) => glob.match(file)))) {
        rules.push(`${RULES_DIR}/${name}`);
      }
    } catch {
      // intentional-swallow: reported to the worker as unread in the prompt
      unread.push(`${RULES_DIR}/${name}`);
    }
  }

  return { rules, claudeMdFiles: nestedGuides(sessionDir, files, loader), unread };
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
  if (found === null) return "";

  const verb = readOnly ? "reviewing" : "editing";
  const touch = readOnly ? "read" : "touch";
  const parts = [
    "Path-scoped rules and nested CLAUDE.md files do not load on their own for files you read through the session file tools, or when you started in another folder.",
  ];

  const unreadNote =
    found.unread.length > 0
      ? `These could not be read, so whether they apply is unknown. Check them yourself:\n${bullets(found.unread)}`
      : null;

  if (!hasScope) {
    parts.push(
      `Before ${verb} a file, check \`${RULES_DIR}/\` for rules whose \`paths\` match it, and its folders for a ${NESTED_GUIDE}.`
    );
    if (unreadNote) parts.push(unreadNote);
  } else {
    const matches = [...found.rules, ...found.claudeMdFiles];
    if (matches.length > 0) {
      parts.push(
        `Read these before ${verb} (paths are relative to the workspace):\n${bullets(matches)}`
      );
    } else {
      parts.push(
        unreadNote
          ? "Nothing that could be read matches the listed scope."
          : "No rule or nested CLAUDE.md matches the listed scope."
      );
    }
    if (unreadNote) parts.push(unreadNote);
    parts.push(
      `For any file you ${touch} outside the listed scope, check \`${RULES_DIR}/\` for rules whose \`paths\` match it.`
    );
  }

  return `\n${SCOPED_RULES_HEADER}\n\n${parts.join("\n\n")}`;
}
