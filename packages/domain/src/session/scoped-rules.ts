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
  const parts = [
    `Rules tied to a file come with the answer when you read, write, edit or search-and-replace it through Minsky's file tools. A rule over 8,000 characters comes as name, first sentence and path only: read it at that path before ${verb} the file. A search gives a pointer only: open the rules it names. The shell and \`session_exec\` bring no rules. Native tools bring them only in the checkout the chat started in. Where no rule comes, check \`${RULES_DIR}/\` by hand for rules whose \`paths\` match the file, before ${verb} it. Minsky's tools deliver no nested ${NESTED_GUIDE}: look in the file's folders.`,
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
          : "No rule or nested CLAUDE.md matches the listed scope."
      );
    }
  }
  if (unreadNote) parts.push(unreadNote);

  return `\n${SCOPED_RULES_HEADER}\n\n${parts.join("\n\n")}`;
}
