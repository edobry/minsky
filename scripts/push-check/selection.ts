/**
 * What a push can break: the tests that reach a file it changed.
 *
 * The check before a merge (`merge-combination/selection.ts`) asks what can fail only where two
 * sides meet. This asks about one side, with the same dependency map. Every other test has the
 * inputs that it had on the base branch, where it passed.
 *
 * That holds only as far as the map sees. Where it cannot be sure, {@link reasonsForEverything}
 * says so, and then every test runs.
 */
import { TEST_FILE, type Dependencies } from "../merge-combination/dependencies";
import { NOT_HERE } from "../merge-combination/selection";

export interface Change {
  /** Files that the push adds, changes or deletes, against the base branch. */
  changed: readonly string[];
  /** Those of them that it deletes. A file that it renames is here under its old name. */
  removed: readonly string[];
}

/** Loaded before every test of a suite, so no import leads from it to a test. */
export const PRELOADS: readonly string[] = ["tests/setup.ts", "tests/dom-setup.ts"];

/**
 * How far from a preload file a change still means "run everything": the file itself, what it
 * imports, and what those import. That is the code which sets every test up.
 *
 * Through the logger, `tests/setup.ts` reaches most of the domain package in the end, and counting
 * all of that made every test run for 30 of 50 merges. A change further away that stops the preload
 * from loading fails whatever test runs, and some always run. One that changes what the preload
 * does without that is not seen here: docs/push-check.md names it among the limits.
 */
export const PRELOAD_REACH = 2;

/** Files that decide how every test is found, loaded or run. */
const FOR_ALL_TESTS: readonly [pattern: RegExp, what: string][] = [
  [/(^|\/)bun\.lock$/, "the packages"],
  [/(^|\/)package\.json$/, "the packages or the scripts that tests start by name"],
  [/(^|\/)bunfig\.toml$/, "the settings of the test runner"],
  [/(^|\/)tsconfig[^/]*\.json$/, "how imports are resolved"],
  [/(^|\/)\.env(\.[^/]*)?$/, "variables that Bun loads into every test"],
];

/**
 * Code with an `import()` of a computed path, and what it can load: a file, or a folder with `/`
 * at its end. The tests of such code run when one of these changes.
 *
 * A file with a computed import that tests reach and that is not here means "run everything", so a
 * new one cannot be forgotten: `selection.test.ts` reads this list against the repository.
 */
export interface ComputedImports {
  /**
   * How often the file writes `import(` with something other than a text in quotes, comments
   * included ({@link countComputedImports}). When that number changes, somebody has to look
   * whether `loads` still names everything: the test against the repository says so.
   */
  written: number;
  loads: readonly string[];
}

/** See {@link ComputedImports.written}. */
export function countComputedImports(text: string): number {
  return [...text.matchAll(/\bimport\(\s*[^"'`\s)]/g)].length;
}

export const COMPUTED_IMPORTS: Readonly<Record<string, ComputedImports>> = {
  // Packages from node_modules, by name.
  "packages/domain/src/ai/tokenizer-service.ts": { written: 1, loads: [] },
  // The sources of rules, skills and agents, or what a test hands them.
  "packages/domain/src/compile/targets/agent-target.ts": { written: 1, loads: [".minsky/"] },
  "packages/domain/src/compile/targets/claude-skills.ts": { written: 1, loads: [".minsky/"] },
  "packages/domain/src/compile/targets/cursor-rules-ts.ts": { written: 1, loads: [".minsky/"] },
  "packages/domain/src/compile/targets/rule-loader.ts": { written: 1, loads: [".minsky/"] },
  // The built program, or its sources where nothing is built: the command line and the shim.
  "scripts/cli-entry.ts": {
    // The linked launcher now also imports its checkout-only AOT selector.
    written: 9,
    loads: ["src/cli.ts", "src/mcp/shim/entry.ts", "dist/", "scripts/lib/cli-aot-cache.ts"],
  },
  "src/domain/calibration/swept-entries.ts": {
    written: 1,
    loads: ["scripts/lib/calibration-log-declarations.ts"],
  },
  // Scripts that tests start.
  "scripts/check-agent-tool-provisioning.ts": { written: 1, loads: [".minsky/agents/"] },
  "scripts/post-deploy-health-monitor.ts": { written: 1, loads: ["services/"] },
  "scripts/smoke-post-deploy-health-monitor.ts": { written: 1, loads: ["services/"] },
  "scripts/verify-bootstrap-schema.ts": { written: 2, loads: ["packages/domain/src/"] },
};

/**
 * Kinds of files that are no code and that no code names, and that still cannot change a test
 * which the folder tests do not run. Everything else of that sort means "run everything".
 */
const READ_BY_NOTHING: readonly RegExp[] = [
  // Documents, rules and skills. Tests read them by going through their folders, and those tests
  // run always. Code that puts the path of one together in `join()` or `resolve()` from a folder
  // in quotes and a computed part is followed by the map (`foldersInQuotes`). A path that is put
  // together in another way is not seen: a limit, listed in `docs/push-check.md` under "What it
  // cannot see".
  /\.(md|mdc)$/,
  // Pictures and fonts of the apps and the sites.
  /\.(png|jpg|jpeg|gif|ico|icns|svg|webp|woff2?|ttf)$/,
  // Editor and repository settings.
  /^(\.vscode|\.idea|\.github\/ISSUE_TEMPLATE)\//,
  /(^|\/)(\.gitignore|\.gitattributes|\.editorconfig|LICENSE)$/,
];

const CODE = /\.(ts|tsx|js|mjs)$/;
const SNAPSHOT = /^(.*\/)?__snapshots__\/([^/]+)\.snap$/;

const outOfReach = (file: string): boolean => NOT_HERE.some((folder) => file.startsWith(folder));

const matches = (loads: readonly string[], file: string): boolean =>
  loads.some((load) => (load.endsWith("/") ? file.startsWith(load) : file === load));

const isTest = (file: string): boolean => TEST_FILE.test(file);

type Described = Readonly<Record<string, ComputedImports>>;

/** The files to start from: the changed ones, and the test that owns a changed snapshot. */
function seedsOf({ changed }: Change): string[] {
  const owners = changed.flatMap((file) => {
    const [, folder = "", test] = SNAPSHOT.exec(file) ?? [];
    return test === undefined ? [] : [`${folder}${test}`];
  });
  return [...changed, ...owners];
}

/** Everything that the change reaches, also through the computed imports that are known. */
function reach(change: Change, dependencies: Dependencies, computed: Described): Set<string> {
  let reached = dependencies.reachedFrom(seedsOf(change));
  // Again and again: what one loader reaches can be what another one loads.
  for (;;) {
    const found = [...reached];
    const loaders = Object.entries(computed)
      .filter(([loader]) => !reached.has(loader))
      .filter(([, { loads }]) => found.some((file) => matches(loads, file)))
      .map(([loader]) => loader);
    if (loaders.length === 0) return reached;
    reached = dependencies.reachedFrom([...found, ...loaders]);
  }
}

/**
 * Why the selection cannot be trusted for this change. Empty: it can.
 *
 * @param files Every file of the tree after the push.
 */
export function reasonsForEverything(
  files: readonly string[],
  change: Change,
  dependencies: Dependencies,
  computed: Described = COMPUTED_IMPORTS
): string[] {
  const reasons: string[] = [];
  const here = change.changed.filter((file) => !outOfReach(file));

  for (const file of here) {
    const [, what] = FOR_ALL_TESTS.find(([pattern]) => pattern.test(file)) ?? [];
    if (what !== undefined) reasons.push(`${file} changed: ${what}`);
  }

  for (const preload of PRELOADS) {
    const near = dependencies.near(preload, PRELOAD_REACH);
    const parts = change.changed.filter((file) => near.has(file));
    if (parts.length > 0) {
      reasons.push(`${parts.join(", ")} changed, and ${preload} is loaded before every test`);
    }
  }

  const known = new Set(files);
  for (const loader of dependencies.withComputedImport) {
    // A test with one runs always, see `runsAlways`.
    if (isTest(loader) || loader in computed || !known.has(loader)) continue;
    if ([...dependencies.reachedFrom([loader])].some(isTest)) {
      reasons.push(
        `${loader} imports a path that it computes, and nobody has said what that can be`
      );
    }
  }

  for (const file of here) {
    if (CODE.test(file) || SNAPSHOT.test(file)) continue;
    if (FOR_ALL_TESTS.some(([pattern]) => pattern.test(file))) continue;
    if (READ_BY_NOTHING.some((pattern) => pattern.test(file))) continue;
    // Something names it, so the map leads to the tests that read it. A folder in quotes that
    // holds it is no such name: its readers are selected, and every other test runs too.
    if (dependencies.isNamed(file)) continue;
    reasons.push(`${file} changed, and no code names it: a test may still read it`);
  }
  return reasons;
}

export interface PushSelection {
  /** Why every test runs. Empty when the selection holds. */
  everything: string[];
  tests: string[];
  /** How many of the tests reach the change. */
  reached: number;
  /** How many run whatever has changed. */
  always: number;
  /**
   * How many of the tests that reach the change do so over 0, 1, 2 ... imports; the last number is
   * for {@link FAR} and more. A changed test itself is at 0.
   */
  bySteps: number[];
  /** For a test that reaches the change: over how many imports. */
  stepsTo(test: string): number | undefined;
  /**
   * How many of the tests that reach the change load a changed file whenever they run: over
   * `import ... from` alone. The others reach it through an `import()` or a `require()`, which
   * load a file only when their line runs, or by a file name in quotes.
   */
  atLoad: number;
  /** For a test that reaches the change: whether it is one of those. */
  loads(test: string): boolean | undefined;
  /**
   * The tests that load a changed file whenever they run, the nearest to the change first. They
   * give the first verdict, see `./steps`. The same when every test runs: the map still knows
   * them, though it is then the map that is in doubt.
   */
  first: string[];
  /** The tests that run whatever has changed, because they look at whole folders. */
  folderTests: string[];
  /** For a test of `tests`: how it comes to depend on the change. */
  edgeTo(test: string): Edge | undefined;
}

/**
 * How a selected test comes to depend on the change, by the weakest link on its way.
 *
 * - `load`: over `import ... from` alone, so it loads a changed file whenever it runs.
 * - `lazy`: over imports, of which at least one is an `import()` or a `require()`.
 * - `name`: it, or code on its way, names a file in quotes.
 * - `computed`: through a computed import that {@link COMPUTED_IMPORTS} describes.
 * - `none`: it does not depend on the change. It runs always, or because every test runs.
 */
export type Edge = "load" | "lazy" | "name" | "computed" | "none";

/** From here on a test is far from the change. */
export const FAR = 6;

/**
 * @param files Every file of the tree after the push.
 * @param runsAlways Whether a test runs whatever has changed, because it looks at whole folders.
 * @param computed What is known about computed imports; another list only in a test.
 */
export function selectForPush(
  files: readonly string[],
  change: Change,
  dependencies: Dependencies,
  runsAlways: (test: string) => boolean,
  computed: Described = COMPUTED_IMPORTS
): PushSelection {
  const runnable = files.filter((file) => isTest(file) && !outOfReach(file));
  const reached = reach(change, dependencies, computed);
  const byChange = runnable.filter((file) => reached.has(file));
  const always = runnable.filter((file) => !reached.has(file) && runsAlways(file));
  const everything = reasonsForEverything(files, change, dependencies, computed);
  const steps = dependencies.stepsFrom(seedsOf(change));
  const bySteps = Array.from({ length: FAR + 1 }, () => 0);
  // A test that is reached through a computed import alone has no number of steps: it is far.
  const stepsTo = (test: string): number => Math.min(FAR, steps.get(test) ?? FAR);
  for (const test of byChange) bySteps[stepsTo(test)] = (bySteps[stepsTo(test)] ?? 0) + 1;
  const seeds = seedsOf(change);
  const atLoad = dependencies.reachedAtLoad(seeds);
  const byImport = dependencies.reachedByImport(seeds);
  const withoutLoaders = dependencies.reachedFrom(seeds);
  const tests = everything.length > 0 ? runnable : [...byChange, ...always];
  const selected = new Set(tests);
  const edgeTo = (test: string): Edge => {
    if (!reached.has(test)) return "none";
    if (atLoad.has(test)) return "load";
    if (byImport.has(test)) return "lazy";
    return withoutLoaders.has(test) ? "name" : "computed";
  };
  const first = byChange.filter((test) => atLoad.has(test));
  return {
    everything,
    tests,
    reached: byChange.length,
    always: always.length,
    bySteps,
    stepsTo: (test) => (reached.has(test) ? stepsTo(test) : undefined),
    atLoad: first.length,
    loads: (test) => (reached.has(test) ? atLoad.has(test) : undefined),
    // By the true distance, not the one that ends at `FAR`. Stable: tests at the same distance
    // stay in the order of the tree.
    first: first.toSorted((a, b) => (steps.get(a) ?? FAR) - (steps.get(b) ?? FAR)),
    folderTests: always,
    edgeTo: (test) => (selected.has(test) ? edgeTo(test) : undefined),
  };
}
