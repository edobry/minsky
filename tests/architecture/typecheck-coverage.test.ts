/**
 * Tests for the typecheck-coverage invariant (mt#3780).
 *
 * The comparison logic is a pure function, so it is tested here against
 * synthetic file sets rather than by spawning ten compilers (mem#316 —
 * functional core, imperative shell). The real sweep runs as its own CI step
 * (`bun run check:typecheck-coverage`); what this file guards is that the
 * comparison and the allowlist schema behave correctly, including the failure
 * direction — a check that cannot fail is not verification (mem#704).
 */
import { describe, test, expect } from "bun:test";
import {
  COVERAGE_ALLOWLIST,
  attributeTreesToProjects,
  compareCoverage,
  isAllowlisted,
  pathFilterCovers,
  pullRequestPathFilter,
  resolveCiProjects,
  resolveRunProjects,
  resolveStandaloneProjects,
  resolveWorkflowTypecheckProjects,
  treeOf,
  validateAllowlist,
  type AllowlistEntry,
} from "../../scripts/typecheck-coverage";

describe("compareCoverage", () => {
  test("a tracked file in no run project, with no allowlist entry, is a violation", () => {
    const result = compareCoverage(["src/a.ts", "orphan/b.ts"], new Set(["src/a.ts"]), []);

    expect(result.uncovered).toEqual(["orphan/b.ts"]);
    expect(result.allowlisted).toEqual([]);
  });

  test("an allowlisted file is reported separately, not as a violation", () => {
    const allowlist: AllowlistEntry[] = [{ prefix: "orphan/", reason: "tracked by mt#9999" }];

    const result = compareCoverage(["src/a.ts", "orphan/b.ts"], new Set(["src/a.ts"]), allowlist);

    expect(result.uncovered).toEqual([]);
    expect(result.allowlisted).toEqual(["orphan/b.ts"]);
  });

  test("full coverage yields no violations", () => {
    const result = compareCoverage(["src/a.ts"], new Set(["src/a.ts"]), []);

    expect(result.uncovered).toEqual([]);
    expect(result.allowlisted).toEqual([]);
  });

  test("an allowlist prefix matching nothing is reported as stale", () => {
    const allowlist: AllowlistEntry[] = [
      { prefix: "gone/", reason: "the gap this named is closed" },
    ];

    const result = compareCoverage(["src/a.ts"], new Set(["src/a.ts"]), allowlist);

    expect(result.unusedAllowlistPrefixes).toEqual(["gone/"]);
  });

  test("an exact-path allowlist entry matches only that file, not siblings", () => {
    const allowlist: AllowlistEntry[] = [{ prefix: "cfg/one.ts", reason: "just this one" }];

    const result = compareCoverage(["cfg/one.ts", "cfg/two.ts"], new Set(), allowlist);

    expect(result.allowlisted).toEqual(["cfg/one.ts"]);
    expect(result.uncovered).toEqual(["cfg/two.ts"]);
  });

  test("covering a file that was uncovered removes the violation — the fix direction", () => {
    const tracked = ["src/a.ts", "newly/b.ts"];

    const before = compareCoverage(tracked, new Set(["src/a.ts"]), []);
    const after = compareCoverage(tracked, new Set(["src/a.ts", "newly/b.ts"]), []);

    expect(before.uncovered).toEqual(["newly/b.ts"]);
    expect(after.uncovered).toEqual([]);
  });
});

describe("validateAllowlist", () => {
  test("an entry with no reason is rejected — an exclusion must be a recorded decision", () => {
    const problems = validateAllowlist([{ prefix: "orphan/", reason: "" }]);

    expect(problems).toHaveLength(1);
    expect(problems[0]?.problem).toContain("reason");
  });

  test("a whitespace-only reason is rejected too", () => {
    const problems = validateAllowlist([{ prefix: "orphan/", reason: "   " }]);

    expect(problems).toHaveLength(1);
    expect(problems[0]?.problem).toContain("reason");
  });

  test("an entry with a real reason passes", () => {
    expect(validateAllowlist([{ prefix: "orphan/", reason: "invalid by design" }])).toEqual([]);
  });

  test("the shipped allowlist is valid", () => {
    expect(validateAllowlist(COVERAGE_ALLOWLIST)).toEqual([]);
  });
});

describe("isAllowlisted", () => {
  test("matches a directory prefix and an exact path, but not an unrelated sibling", () => {
    const allowlist: AllowlistEntry[] = [
      { prefix: "tests/fixtures/", reason: "test data" },
      { prefix: "vite.config.ts", reason: "root build config" },
    ];

    expect(isAllowlisted("tests/fixtures/nested/x.ts", allowlist)).toBe(true);
    expect(isAllowlisted("vite.config.ts", allowlist)).toBe(true);
    expect(isAllowlisted("src/vite.config.ts", allowlist)).toBe(false);
    expect(isAllowlisted("tests/unit/x.test.ts", allowlist)).toBe(false);
  });
});

describe("treeOf", () => {
  test("groups by two directory segments, so sibling packages stay distinct", () => {
    expect(treeOf("packages/domain/src/tasks/x.ts")).toBe("packages/domain");
    expect(treeOf("packages/shared/src/x.ts")).toBe("packages/shared");
    expect(treeOf("src/cockpit/web/x.tsx")).toBe("src/cockpit");
  });

  test("a one-segment directory stays whole, and a root-level file groups under '.'", () => {
    expect(treeOf("scripts/x.ts")).toBe("scripts");
    expect(treeOf("vite.config.ts")).toBe(".");
  });
});

describe("attributeTreesToProjects", () => {
  const ROOT_PROJECT = "tsconfig.json";
  const DOMAIN_PROJECT = "packages/domain/tsconfig.json";
  const DOMAIN_TREE = "packages/domain";
  const SHARED_FILE = "packages/domain/src/c.ts";

  test("names the project covering each tree — SC4's legibility requirement", () => {
    const attribution = attributeTreesToProjects(
      new Map([
        [ROOT_PROJECT, ["src/adapters/a.ts", "tests/unit/b.ts"]],
        [DOMAIN_PROJECT, [SHARED_FILE]],
      ])
    );

    expect(attribution).toEqual([
      { tree: DOMAIN_TREE, projects: [DOMAIN_PROJECT], fileCount: 1 },
      { tree: "src/adapters", projects: [ROOT_PROJECT], fileCount: 1 },
      { tree: "tests/unit", projects: [ROOT_PROJECT], fileCount: 1 },
    ]);
  });

  test("a tree covered by several projects lists them all, and counts each file once", () => {
    const attribution = attributeTreesToProjects(
      new Map([
        [ROOT_PROJECT, [SHARED_FILE]],
        [DOMAIN_PROJECT, [SHARED_FILE, "packages/domain/src/d.ts"]],
      ])
    );

    expect(attribution).toEqual([
      {
        tree: DOMAIN_TREE,
        // Sorted, so the report is stable across runs rather than reflecting
        // whatever order the projects happened to be swept in.
        projects: [DOMAIN_PROJECT, ROOT_PROJECT],
        // 2, not 3: the shared file is claimed by both projects but is one file.
        fileCount: 2,
      },
    ]);
  });

  test("no projects yields no attribution rather than throwing", () => {
    expect(attributeTreesToProjects(new Map())).toEqual([]);
  });
});

describe("the shipped allowlist", () => {
  test("every temporary entry names a tracking task; permanent ones explain why they are permanent", () => {
    for (const entry of COVERAGE_ALLOWLIST) {
      if (entry.tracking !== undefined) {
        expect(entry.tracking).toMatch(/^mt#\d+$/);
      } else {
        // A permanent exclusion must say so in its reason — otherwise it reads
        // as an untracked gap that someone forgot to file.
        expect(entry.reason.toLowerCase()).toMatch(/by design|test data|excludes them/);
      }
    }
  });
});

// A standalone package's type check lives in its own workflow. These are synthetic workflow
// texts, so both directions are tested without touching the disk: with the workflow the
// project is counted, and without it, or with any part of it missing, it is not.

const workflow = (trigger: string, steps: string): string =>
  [
    "name: Package",
    "on:",
    trigger,
    "jobs:",
    "  check:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    steps,
  ].join("\n");

const ON_PULL_REQUEST_FOR_FOLDER = [
  "  pull_request:",
  "    paths:",
  '      - "pkg/a/**"',
  '      - ".github/workflows/a.yml"',
].join("\n");

const typecheckStep = (run: string, keys: readonly string[] = []): string =>
  ["      - name: Typecheck", ...keys, `        run: ${run}`].join("\n");

const ENTER_AND_CHECK = "cd pkg/a && bun run typecheck";
const TYPECHECK_STEP = typecheckStep(ENTER_AND_CHECK);
const DOCS_ONLY = '      - "docs/**"';

const scripts =
  (byFolder: Record<string, string>) =>
  (dir: string): string | undefined =>
    byFolder[dir];

const RUNS_THE_COMPILER = scripts({
  "pkg/a": "bun node_modules/typescript/bin/tsc -p tsconfig.json",
});

describe("resolveWorkflowTypecheckProjects", () => {
  test("a pull-request workflow that enters a folder and runs its type check makes it a project", () => {
    const found = resolveWorkflowTypecheckProjects(
      [workflow(ON_PULL_REQUEST_FOR_FOLDER, TYPECHECK_STEP)],
      RUNS_THE_COMPILER
    );
    expect(found).toEqual(["pkg/a/tsconfig.json"]);
  });

  test("without the workflow the project is not counted — the failure direction", () => {
    expect(resolveWorkflowTypecheckProjects([], RUNS_THE_COMPILER)).toEqual([]);
  });

  test("a workflow that keeps its trigger but loses the type-check step stops counting", () => {
    const testsOnly = ["      - name: Test", "        run: cd pkg/a && bun test"].join("\n");
    const found = resolveWorkflowTypecheckProjects(
      [workflow(ON_PULL_REQUEST_FOR_FOLDER, testsOnly)],
      RUNS_THE_COMPILER
    );
    expect(found).toEqual([]);
  });

  test("a workflow that does not run on pull requests is not coverage", () => {
    const onPush = ["  push:", "    branches: [main]"].join("\n");
    const found = resolveWorkflowTypecheckProjects(
      [workflow(onPush, TYPECHECK_STEP)],
      RUNS_THE_COMPILER
    );
    expect(found).toEqual([]);
  });

  test("a step that cannot run on a pull request is not coverage", () => {
    const pushOnly = typecheckStep(ENTER_AND_CHECK, ["        if: github.event_name == 'push'"]);
    const found = resolveWorkflowTypecheckProjects(
      [workflow(ON_PULL_REQUEST_FOR_FOLDER, pushOnly)],
      RUNS_THE_COMPILER
    );
    expect(found).toEqual([]);
  });

  test("a paths filter that leaves the folder out is not coverage", () => {
    const elsewhere = ["  pull_request:", "    paths:", DOCS_ONLY].join("\n");
    const found = resolveWorkflowTypecheckProjects(
      [workflow(elsewhere, TYPECHECK_STEP)],
      RUNS_THE_COMPILER
    );
    expect(found).toEqual([]);
  });

  test("no paths filter means every pull request, which is coverage", () => {
    const found = resolveWorkflowTypecheckProjects(
      [workflow("  pull_request:", TYPECHECK_STEP)],
      RUNS_THE_COMPILER
    );
    expect(found).toEqual(["pkg/a/tsconfig.json"]);
  });

  test("a filter this cannot read is not coverage", () => {
    const ignoring = ["  pull_request:", "    paths-ignore:", DOCS_ONLY].join("\n");
    const found = resolveWorkflowTypecheckProjects(
      [workflow(ignoring, TYPECHECK_STEP)],
      RUNS_THE_COMPILER
    );
    expect(found).toEqual([]);
  });

  test("a folder whose package has no script that runs the compiler is not coverage", () => {
    const yaml = [workflow(ON_PULL_REQUEST_FOR_FOLDER, TYPECHECK_STEP)];
    expect(resolveWorkflowTypecheckProjects(yaml, scripts({}))).toEqual([]);
    expect(resolveWorkflowTypecheckProjects(yaml, scripts({ "pkg/a": "echo ok" }))).toEqual([]);
  });

  test("a differently named script is not taken for the type check", () => {
    const other = typecheckStep(`${ENTER_AND_CHECK}:fast`);
    const found = resolveWorkflowTypecheckProjects(
      [workflow(ON_PULL_REQUEST_FOR_FOLDER, other)],
      RUNS_THE_COMPILER
    );
    expect(found).toEqual([]);
  });

  test("a folder outside the repository is refused", () => {
    const outside = typecheckStep("cd ../x && bun run typecheck");
    const found = resolveWorkflowTypecheckProjects(
      [workflow("  pull_request:", outside)],
      scripts({ "../x": "tsc -p tsconfig.json" })
    );
    expect(found).toEqual([]);
  });

  test("the script's own -p target names the project", () => {
    const found = resolveWorkflowTypecheckProjects(
      [workflow(ON_PULL_REQUEST_FOR_FOLDER, TYPECHECK_STEP)],
      scripts({ "pkg/a": "tsgo --noEmit -p tsconfig.build.json" })
    );
    expect(found).toEqual(["pkg/a/tsconfig.build.json"]);
  });
});

// The one test here that reads this repository itself, through the script's own functions.
// `resolveCiProjects` is the discovery as it was before workflow folders were counted, so
// this compares the list before and after: a change to the new source that added or
// dropped any other project would fail here.
describe("the projects counted for this repository", () => {
  const BENCHMARK_PACKAGE = "deploy/benchmarks/tsconfig.json";

  test("are the ones ci.yml runs, plus the benchmark package and nothing else", () => {
    const fromCi = resolveCiProjects();
    expect(fromCi.length).toBeGreaterThan(0);
    expect(fromCi).not.toContain(BENCHMARK_PACKAGE);
    expect(resolveStandaloneProjects()).toEqual([BENCHMARK_PACKAGE]);
    expect(resolveRunProjects()).toEqual([...fromCi, BENCHMARK_PACKAGE].sort());
  });
});

describe("pullRequestPathFilter", () => {
  test("reads a block list and an inline list, without quotes or trailing comments", () => {
    expect(pullRequestPathFilter(workflow(ON_PULL_REQUEST_FOR_FOLDER, ""))).toEqual([
      "pkg/a/**",
      ".github/workflows/a.yml",
    ]);
    const inline = ["  pull_request:", '    paths: ["pkg/a/**", docs/**] # two'].join("\n");
    expect(pullRequestPathFilter(workflow(inline, ""))).toBe("unreadable");
    const plain = ["  pull_request:", '    paths: ["pkg/a/**", docs/**]'].join("\n");
    expect(pullRequestPathFilter(workflow(plain, ""))).toEqual(["pkg/a/**", "docs/**"]);
    const commented = ["  pull_request:", "    paths:", "      - pkg/a/** # the package"].join(
      "\n"
    );
    expect(pullRequestPathFilter(workflow(commented, ""))).toEqual(["pkg/a/**"]);
  });

  test("no filter is null, and a negated pattern is unreadable, not a pass", () => {
    expect(pullRequestPathFilter(workflow("  pull_request:", ""))).toBeNull();
    const negated = [
      "  pull_request:",
      "    paths:",
      '      - "pkg/**"',
      '      - "!pkg/a/**"',
    ].join("\n");
    expect(pullRequestPathFilter(workflow(negated, ""))).toBe("unreadable");
  });

  test("a later trigger's keys are not read as this one's", () => {
    const two = ["  pull_request:", "  push:", "    paths:", DOCS_ONLY].join("\n");
    expect(pullRequestPathFilter(workflow(two, ""))).toBeNull();
  });
});

describe("pathFilterCovers", () => {
  test("a pattern covers a folder only when it takes the whole folder", () => {
    expect(pathFilterCovers(["pkg/a/**"], "pkg/a")).toBe(true);
    expect(pathFilterCovers(["pkg/**"], "pkg/a")).toBe(true);
    expect(pathFilterCovers(["**"], "pkg/a")).toBe(true);
    expect(pathFilterCovers(["pkg/a/*.ts"], "pkg/a")).toBe(false);
    expect(pathFilterCovers(["pkg/ab/**"], "pkg/a")).toBe(false);
    expect(pathFilterCovers([], "pkg/a")).toBe(false);
  });
});
