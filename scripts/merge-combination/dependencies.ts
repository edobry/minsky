/**
 * Which files of the repository depend on which, and so what a set of changed files can reach.
 *
 * Unlike the selection for the commit hook (`find-related-tests.ts`), whose parts this uses, it has
 * no limit on the distance: a combination can break over any number of imports. It reads imports
 * with Bun's own parser, so an `import type`, which has no effect at run time, does not count.
 */
import {
  extractImportSpecifiers,
  extractPathLiterals,
  hasUnresolvedIdentifierImport,
  loadPackageExportsMaps,
  realFs,
  resolveIdentifierImports,
  resolveSpecifier,
  toRepoRelative,
  type FsLike,
} from "../find-related-tests";

export const DEPENDENCY_SOURCE = /\.(ts|tsx|js|mjs)$/;
export const TEST_FILE = /\.test\.(ts|tsx|js)$/;
// Consume the entire quoted string before deciding whether it is a bare filename.
// Otherwise a title with spaces can leave its closing quote paired with the next opener.
const QUOTED = /(["'`])((?:\\.|(?!\1)[^\\\r\n])*)\1/g;
// Keep comments as separate spans. Their quoted names still count, but an apostrophe in
// a comment cannot consume a script's opening quote beyond the end of the comment.
const COMMENT = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\//;
const SOURCE = new RegExp(`${QUOTED.source}|${COMMENT.source}`, "g");

/** Where a path is put together from parts. */
const JOINS = /\b(?:join|resolve)\(/g;
/** `"docs"`, `".."` or `"../../.claude/skills/"`: one part that is text and reads as a path. */
const PATH_PART = /^["'`]([\w@.-]+(?:\/[\w@.-]+)*\/?)["'`]$/;
const TEXT_PART = /^(["'`])[^"'`$]*\1$/;
const STEPS_ONLY = /^(\.{0,2}\/)*\.{0,2}$/;
/** A call that is longer than this is not read: it is no path. */
const LONGEST_CALL = 400;

/** The parts of the call whose opening bracket ends at `from`; none when it does not close. */
function partsOfCall(text: string, from: number): string[] | undefined {
  const parts: string[] = [];
  let [depth, start] = [0, from];
  let quote: string | undefined;
  for (let at = from; at < Math.min(text.length, from + LONGEST_CALL); at += 1) {
    const sign = text[at] ?? "";
    if (quote !== undefined) {
      if (sign === "\\") at += 1;
      else if (sign === quote) quote = undefined;
    } else if (/["'`]/.test(sign)) quote = sign;
    else if (/[([{]/.test(sign)) depth += 1;
    else if (/[)\]}]/.test(sign) && depth > 0) depth -= 1;
    else if (sign === ")" || (sign === "," && depth === 0)) {
      parts.push(text.slice(start, at).trim());
      if (sign === ")") return parts;
      start = at + 1;
    }
  }
  return undefined;
}

/**
 * The folders that the file reads from under a name which its text does not have: in `join()` or
 * `resolve()`, the parts in quotes that stand one after the other, taken as one path, when the
 * part behind them is computed. The path may be one part or one name per part. The fixture of the
 * behaviour tests reads a skill so: the folder of the skills in quotes, then the name of the
 * skill, which only the caller knows.
 *
 * (No example call here: this reads comments too, and would take the example for a read.)
 *
 * Only there. A path in quotes anywhere else is mostly a message or a pattern: with each counted
 * as a folder that is read, the tests of half the repository depend on every document (measured
 * in `docs/push-check.md`, "What it cannot see"). And not a path of steps alone, such as `"../"`:
 * that is where a path begins, not what is read.
 */
export function readFolderNames(text: string): string[] {
  const found = [...text.matchAll(JOINS)].flatMap(({ index = 0, 0: call }) => {
    const folders: string[] = [];
    let names: string[] = [];
    for (const part of partsOfCall(text, index + call.length) ?? []) {
      const [, name] = PATH_PART.exec(part) ?? [];
      if (name !== undefined) {
        names.push(name.replace(/\/+$/, ""));
        continue;
      }
      // The text parts up to here are one path, and what follows it is computed.
      const path = names.join("/");
      if (!TEXT_PART.test(part) && !STEPS_ONLY.test(path)) folders.push(path);
      names = [];
    }
    return folders;
  });
  return [...new Set(found)];
}

/** `@/` in the Cockpit web app, see its `tsconfig.json`. */
const WEB_ALIAS = "@/";
const WEB_ROOT = "src/cockpit/web/";

/** Bun's name for `import ... from` and `export ... from`: what is loaded whenever the file is. */
const AT_LOAD = "import-statement";

const parsers = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
};

/**
 * What `file` imports, as written in it.
 *
 * @returns `lazy`: those of them that are written as `import()` or `require()` only, which load a
 *   file when their line runs. Where that line is, at the top or in a function, the parser does
 *   not say, so only an `import ... from` counts as loaded whenever the importing file is.
 */
export function readImportKinds(file: string, text: string): { imports: string[]; lazy: string[] } {
  const named = resolveIdentifierImports(text).flatMap(([, specifier]) => specifier ?? []);
  try {
    // The parser refuses the first line of a script that names its interpreter.
    const code = text.replace(/^#!.*/, "");
    const found = parsers[/x$/.test(file) ? "tsx" : "ts"].scanImports(code);
    const atLoad = new Set(found.flatMap(({ kind, path }) => (kind === AT_LOAD ? [path] : [])));
    const imports = [...found.map(({ path }) => path), ...named];
    return { imports, lazy: [...new Set(imports.filter((path) => !atLoad.has(path)))] };
  } catch {
    // intentional-swallow: a file it cannot parse still has imports, and the regular expressions
    // of the commit hook find them. They cannot tell the two kinds apart.
    return { imports: [...extractImportSpecifiers(text), ...named], lazy: named };
  }
}

/** What `file` imports, as written in it. */
export function readImports(file: string, text: string): string[] {
  return readImportKinds(file, text).imports;
}

/** What the text of one file says about its dependencies. The same text gives the same facts. */
export interface FileFacts {
  /** What it imports, as written in it. */
  imports: string[];
  /** Those of `imports` that are written as `import()` or `require()` only. */
  lazy: string[];
  /** In a test: the words in quotes that may name a file it reads. Elsewhere: paths in quotes. */
  names: string[];
  /** The paths in quotes that may name a folder it reads from, see {@link readFolderNames}. */
  folders: string[];
  computedImport: boolean;
}

export type FactsOf = (file: string, work: () => FileFacts) => FileFacts;

export interface ReadOptions {
  /** Let callers that can run the full suite detect an incomplete workspace graph. */
  strictWorkspace?: boolean;
  /** Lets a caller keep the facts of a file that has not changed since it last asked. */
  factsOf?: FactsOf;
  /**
   * Also follow the paths of files that are no code and that code other than tests names in
   * quotes: a function that reads `"docs/guide.md"` depends on that file, and so does every test of
   * the function. Not for code: one widely imported file that lists the names of scripts would
   * make everything depend on everything.
   */
  dataPathsInAllCode?: boolean;
  /**
   * Also follow the folders that code names in quotes where it puts a path together from parts
   * ({@link readFolderNames}): it reads a file of that folder under a name that nobody can read
   * from the text, so it depends on every file there that is no code: the documents and the
   * data. Code in the folder is reached by imports and by its own path only.
   *
   * The check before a merge does not ask for it, and is as it was.
   */
  foldersInQuotes?: boolean;
}

function bareNames(text: string, pattern = SOURCE): string[] {
  const names: string[] = [];
  for (const [span, , value] of text.matchAll(pattern)) {
    if (value === undefined) {
      names.push(...bareNames(span, QUOTED));
      continue;
    }
    if (!value) continue;
    if (!/[\s/]/.test(value)) names.push(value);
    // Tests also embed source snippets in strings. Scan only within this pair so a stray
    // apostrophe in a title cannot consume the opening quote of a later argument.
    if (/["'`]/.test(value)) names.push(...bareNames(value, QUOTED));
  }
  return names;
}

export function readFacts(file: string, text: string): FileFacts {
  const bare = TEST_FILE.test(file) ? bareNames(text) : [];
  return {
    ...readImportKinds(file, text),
    names: [...new Set([...extractPathLiterals(text), ...bare])],
    folders: readFolderNames(text),
    computedImport: hasUnresolvedIdentifierImport(text),
  };
}

type Edges = Map<string, Set<string>>;

/** For every folder, the files in it and in the folders below it. */
function filesByFolder(files: Iterable<string>): Map<string, string[]> {
  const byFolder = new Map<string, string[]>();
  for (const file of files) {
    for (let end = file.lastIndexOf("/"); end > 0; end = file.lastIndexOf("/", end - 1)) {
      const folder = file.slice(0, end);
      const inIt = byFolder.get(folder);
      if (inIt === undefined) byFolder.set(folder, [file]);
      else inIt.push(file);
    }
  }
  return byFolder;
}

/** `start` and everything that the edges lead to from there, over any number of steps. */
function follow(edges: Edges, start: Iterable<string>): Set<string> {
  const reached = new Set(start);
  // A set visits what is added during the loop too.
  for (const file of reached) {
    for (const next of edges.get(file) ?? []) reached.add(next);
  }
  return reached;
}

/** Import resolution must still see files that the change removes. */
export function withRemoved(root: string, removed: readonly string[], fs: FsLike): FsLike {
  const gone = new Set(removed.map((file) => `${root}/${file}`));
  return {
    ...fs,
    statSync: (path) =>
      gone.has(path) ? { isFile: () => true, isDirectory: () => false } : fs.statSync(path),
  };
}

export class Dependencies {
  /** For each file, the files that use it directly. */
  private readonly users: Edges = new Map();
  /** For each file, the files that it uses directly. */
  private readonly used: Edges = new Map();

  /** The same, for `import ... from` alone: what is loaded whenever the file is. */
  private readonly usersAtLoad: Edges = new Map();
  /**
   * The same, for imports of every kind and without the files that are only named in quotes. Kept
   * beside the others and read by {@link reachedByImport} alone, which the check before a merge
   * does not call.
   */
  private readonly usersByImport: Edges = new Map();

  /** The files that another file imports or names by their own path. */
  private readonly named = new Set<string>();

  private add(user: string, used: string, kind: "load" | "lazy" | "name" | "folder"): void {
    this.users.set(used, (this.users.get(used) ?? new Set()).add(user));
    // A folder in quotes leads from a changed file to its readers and not back: what a file uses
    // directly, which decides how near a file is to the preload, stays what its text names.
    if (kind === "folder") return;
    this.used.set(user, (this.used.get(user) ?? new Set()).add(used));
    if (user !== used) this.named.add(used);
    if (kind === "load") {
      this.usersAtLoad.set(used, (this.usersAtLoad.get(used) ?? new Set()).add(user));
    }
    if (kind !== "name") {
      this.usersByImport.set(used, (this.usersByImport.get(used) ?? new Set()).add(user));
    }
  }

  /** Files with an `import()` whose target nobody can read from the text. */
  readonly withComputedImport = new Set<string>();

  /**
   * @param files Every file of the repository, relative to `root`.
   * @param removed Files that one side has deleted: a test that names one still depends on it.
   */
  static read(
    root: string,
    files: readonly string[],
    removed: readonly string[] = [],
    fs: FsLike = realFs,
    {
      factsOf = (_file, work) => work(),
      dataPathsInAllCode = false,
      foldersInQuotes = false,
      strictWorkspace = false,
    }: ReadOptions = {}
  ): Dependencies {
    const known = new Set([...files, ...removed]);
    const inFolder = foldersInQuotes ? filesByFolder(known) : undefined;
    const packages = loadPackageExportsMaps(root, fs, strictWorkspace);
    const all = new Dependencies();

    for (const file of files) {
      if (!DEPENDENCY_SOURCE.test(file)) continue;
      const facts = factsOf(file, () =>
        readFacts(file, String(fs.readFileSync(`${root}/${file}`)))
      );
      if (facts.computedImport) all.withComputedImport.add(file);
      const lazy = new Set(facts.lazy);
      for (const specifier of facts.imports) {
        const used = specifier.startsWith(WEB_ALIAS)
          ? resolveSpecifier(`${WEB_ROOT}x.ts`, `./${specifier.slice(2)}`, root, packages, fs)
          : resolveSpecifier(file, specifier, root, packages, fs);
        if (used) all.add(file, used, lazy.has(specifier) ? "lazy" : "load");
      }
      const isTest = TEST_FILE.test(file);
      if (!dataPathsInAllCode && !isTest) continue;
      // A test that reads a file names its path, from the root or from its own folder.
      const folder = file.slice(0, file.lastIndexOf("/") + 1);
      // Most words in quotes are no files. Those that are not `known` make no edge.
      for (const literal of facts.names) {
        for (const path of [literal, `${folder}${literal}`]) {
          const used = toRepoRelative(path);
          if (!used || used === file || !known.has(used)) continue;
          if (isTest || !DEPENDENCY_SOURCE.test(used)) all.add(file, used, "name");
        }
      }
      if (inFolder === undefined) continue;
      for (const literal of facts.folders) {
        for (const path of [literal, `${folder}${literal}`]) {
          const named = toRepoRelative(path)?.replace(/\/$/, "") ?? "";
          // Not a folder at the top of the repository, such as `docs` or `services`: too much
          // lies below one, and the tests of whoever names it would run for all of it.
          if (!named.includes("/")) continue;
          for (const used of inFolder.get(named) ?? []) {
            // Not the code in it, for a test neither: one test that names `"scripts/"` would
            // reach every script, and with one of them a computed import that nobody described.
            if (!DEPENDENCY_SOURCE.test(used)) all.add(file, used, "folder");
          }
        }
      }
    }
    return all;
  }

  /**
   * Whether another file imports `file` or names its path. A folder in quotes that holds it does
   * not count: whoever names the folder may read this file, and may read others only.
   */
  isNamed(file: string): boolean {
    return this.named.has(file);
  }

  /** `changed` and everything that depends on it. */
  reachedFrom(changed: Iterable<string>): Set<string> {
    return follow(this.users, changed);
  }

  /**
   * The part of {@link reachedFrom} that loads `changed` whenever it is loaded itself: over
   * `import ... from` alone, without an `import()` or a `require()`, whose line may be in a
   * function, and without a file that is named in quotes.
   */
  reachedAtLoad(changed: Iterable<string>): Set<string> {
    return follow(this.usersAtLoad, changed);
  }

  /**
   * The part of {@link reachedFrom} that needs no file name in quotes: over imports alone, of
   * which at least one may be an `import()` or a `require()`.
   */
  reachedByImport(changed: Iterable<string>): Set<string> {
    return follow(this.usersByImport, changed);
  }

  /** For everything that depends on `changed`: over how many steps at least. */
  stepsFrom(changed: Iterable<string>): Map<string, number> {
    const steps = new Map<string, number>([...changed].map((file) => [file, 0]));
    // A map visits what is added during the loop too, in the order it was added: nearest first.
    for (const [file, distance] of steps) {
      for (const user of this.users.get(file) ?? []) {
        if (!steps.has(user)) steps.set(user, distance + 1);
      }
    }
    return steps;
  }

  /** `file` and what it uses over at most `steps` imports. */
  near(file: string, steps: number): Set<string> {
    let found = new Set([file]);
    for (let step = 0; step < steps; step += 1) {
      found = new Set([...found].flatMap((one) => [one, ...(this.used.get(one) ?? [])]));
    }
    return found;
  }

  /** Those of `candidates` that `file` depends on, itself included. */
  partOf(file: string, candidates: readonly string[]): string[] {
    const parts = follow(this.used, [file]);
    return candidates.filter((candidate) => parts.has(candidate));
  }
}
