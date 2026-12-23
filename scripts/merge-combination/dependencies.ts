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

const parsers = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
};

/** What `file` imports, as written in it. */
export function readImports(file: string, text: string): string[] {
  const named = resolveIdentifierImports(text).flatMap(([, specifier]) => specifier ?? []);
  try {
    // The parser refuses the first line of a script that names its interpreter.
    const code = text.replace(/^#!.*/, "");
    const found = parsers[/x$/.test(file) ? "tsx" : "ts"].scanImports(code);
    return [...found.map(({ path }) => path), ...named];
  } catch {
    // intentional-swallow: a file it cannot parse still has imports, and the regular expressions
    // of the commit hook find them.
    return [...extractImportSpecifiers(text), ...named];
  }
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

  private add(user: string, used: string): void {
    this.users.set(used, (this.users.get(used) ?? new Set()).add(user));
    this.used.set(user, (this.used.get(user) ?? new Set()).add(used));
  }

  /**
   * @param files Every file of the repository, relative to `root`.
   * @param removed Files that one side has deleted: a test that names one still depends on it.
   */
  static read(
    root: string,
    files: readonly string[],
    removed: readonly string[] = [],
    fs: FsLike = realFs
  ): Dependencies {
    const known = new Set([...files, ...removed]);
    const packages = loadPackageExportsMaps(root, fs);
    const all = new Dependencies();

    for (const file of files) {
      if (!CODE.test(file)) continue;
      const text = String(fs.readFileSync(`${root}/${file}`));
      for (const specifier of readImports(file, text)) {
        const used = specifier.startsWith(WEB_ALIAS)
          ? resolveSpecifier(`${WEB_ROOT}x.ts`, `./${specifier.slice(2)}`, root, packages, fs)
          : resolveSpecifier(file, specifier, root, packages, fs);
        if (used) all.add(file, used);
      }
      if (!TEST_FILE.test(file)) continue;
      // A test that reads a file names its path, from the root or from its own folder.
      const folder = file.slice(0, file.lastIndexOf("/") + 1);
      // Most words in quotes are no files. Those that are not `known` make no edge.
      const names = [...text.matchAll(BARE_NAME)].map(([, name = ""]) => name);
      for (const literal of new Set([...extractPathLiterals(text), ...names])) {
        for (const path of [literal, `${folder}${literal}`]) {
          const used = toRepoRelative(path);
          if (used && used !== file && known.has(used)) all.add(file, used);
        }
      }
    }
    return all;
  }

  /** `changed` and everything that depends on it. */
  reachedFrom(changed: Iterable<string>): Set<string> {
    return follow(this.users, changed);
  }

  /** Those of `candidates` that `file` depends on, itself included. */
  partOf(file: string, candidates: readonly string[]): string[] {
    const parts = follow(this.used, [file]);
    return candidates.filter((candidate) => parts.has(candidate));
  }
}
