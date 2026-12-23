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

const CODE = /\.(ts|tsx|js|mjs)$/;
export const TEST_FILE = /\.test\.(ts|tsx|js)$/;
/** `"package.json"` or `"run.ts"`: a file named without its folder, in quotes. */
const BARE_NAME = /["'`]([^"'`\s/]+)["'`]/g;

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
  computedImport: boolean;
}

export type FactsOf = (file: string, work: () => FileFacts) => FileFacts;

export interface ReadOptions {
  /** Lets a caller keep the facts of a file that has not changed since it last asked. */
  factsOf?: FactsOf;
  /**
   * Also follow the paths of files that are no code and that code other than tests names in
   * quotes: a function that reads `"docs/guide.md"` depends on that file, and so does every test of
   * the function. Not for code: one widely imported file that lists the names of scripts would
   * make everything depend on everything.
   */
  dataPathsInAllCode?: boolean;
}

export function readFacts(file: string, text: string): FileFacts {
  const bare = TEST_FILE.test(file)
    ? [...text.matchAll(BARE_NAME)].map(([, name = ""]) => name)
    : [];
  return {
    ...readImportKinds(file, text),
    names: [...new Set([...extractPathLiterals(text), ...bare])],
    computedImport: hasUnresolvedIdentifierImport(text),
  };
}

type Edges = Map<string, Set<string>>;

/** `start` and everything that the edges lead to from there, over any number of steps. */
function follow(edges: Edges, start: Iterable<string>): Set<string> {
  const reached = new Set(start);
  // A set visits what is added during the loop too.
  for (const file of reached) {
    for (const next of edges.get(file) ?? []) reached.add(next);
  }
  return reached;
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

  private add(user: string, used: string, kind: "load" | "lazy" | "name"): void {
    this.users.set(used, (this.users.get(used) ?? new Set()).add(user));
    this.used.set(user, (this.used.get(user) ?? new Set()).add(used));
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
    { factsOf = (_file, work) => work(), dataPathsInAllCode = false }: ReadOptions = {}
  ): Dependencies {
    const known = new Set([...files, ...removed]);
    const packages = loadPackageExportsMaps(root, fs);
    const all = new Dependencies();

    for (const file of files) {
      if (!CODE.test(file)) continue;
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
          if (isTest || !CODE.test(used)) all.add(file, used, "name");
        }
      }
    }
    return all;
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
