/** Made-up tasks, patches and records for the checks of the development profiles. */
import * as fc from "fast-check";
import { type Profile, profileToJson, resolve } from "../../../agent/profile";
import { withTree } from "../../harness/tree";
import { pyJsonDumps } from "../../py/json-dumps";
import { pyJsonLoads } from "../../py/json-loads";
import { PyDict, PyError, type PyValue } from "../../py/values";

export const HEX = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const ORGANIZATIONS: Readonly<Record<string, string>> = {
  "element-web": "element-hq",
  NodeBB: "NodeBB",
  ansible: "ansible",
  flipt: "flipt-io",
  navidrome: "navidrome",
  vuls: "future-architect",
  teleport: "gravitational",
  openlibrary: "internetarchive",
  qutebrowser: "qutebrowser",
  webclients: "protonmail",
  tutanota: "tutao",
};
export const REPOSITORIES = Object.keys(ORGANIZATIONS);

export function taskOf(repo: string, end = ""): string {
  return `instance_${ORGANIZATIONS[repo] ?? "someone"}__${repo}-${HEX}${end}`;
}

/** The part of a git diff for one file, as the pinned suite writes it. */
export function fileDiff(path: string, created = false): string {
  const from = created ? "new file mode 100644\n--- /dev/null\n" : `--- a/${path}\n`;
  return `diff --git a/${path} b/${path}\n${from}+++ b/${path}\n@@ -1 +1 @@\n-a\n+b\n`;
}

export interface MadeUpTask {
  task: string;
  /** Files the grading test patch changes, and those it creates. */
  tests: string[];
  hidden?: string[];
  /** Files the reference patch changes, and those it creates. */
  gold: string[];
  goldNew?: string[];
  toml?: string;
}

export function tomlOf(task: string): string {
  return `schema_version = "1.4"\n\n[environment]\ndocker_image = "ghcr.io/x/y:${task}"\nmemory_mb = 4096\n`;
}

/** The files of a task folder under `suite/`. */
export function taskFolder(made: MadeUpTask): [string, PyValue][] {
  const { task, tests, hidden = [], gold, goldNew = [], toml = tomlOf(task) } = made;
  const diff = (changed: string[], created: string[]) =>
    [...changed.map((it) => fileDiff(it)), ...created.map((it) => fileDiff(it, true))].join("");
  return [
    [`suite/${task}/task.toml`, toml],
    [`suite/${task}/tests/test_patch.patch`, diff(tests, hidden)],
    [`suite/${task}/solution/gold_patch.diff`, diff(gold, goldNew)],
  ];
}

export function treeOf(...files: [string, PyValue][]): PyDict {
  return new PyDict(files);
}

/** Paths that lie on every side of the limits of some repository's profile. */
const PATHS = [
  ...[
    "src/a.ts",
    "src/b/c.tsx",
    "test/a-test.ts",
    "res/css/a.pcss",
    "res/img/a.svg",
    "public/x.js",
  ],
  ...[
    "test/tests/ATest.ts",
    "test/tests/api/BTest.ts",
    "test/a.js",
    "doc/HACKING.md",
    "doc/help/a.md",
  ],
  ...[
    "lib/ansible/a.py",
    "test/units/a/test_b.py",
    "test/units/conftest.py",
    "test/integration/a.yml",
  ],
  ...["changelogs/fragments/1.yml", "internal/a.go", "internal/a_test.go", "go.mod", "go.sum"],
  ...["go.mod.bak", "core/artwork/a.go", "core/a_test.go", "tests/mock_repo.go", "ui/src/a.js"],
  ...["resources/i18n/pt.json", "scanner/a_test.go", "models/a.go", "lib/a.go", "lib/a_test.go"],
  ...[
    "openlibrary/core/a.py",
    "openlibrary/tests/core/test_a.py",
    "scripts/s.py",
    "qutebrowser/a.py",
  ],
  ...["tests/unit/a/test_b.py", "tests/end2end/a.feature", "packages/components/a.tsx"],
  ...[
    "packages/components/a.test.tsx",
    "packages/shared/lib/a.ts",
    "packages/shared/test/a.spec.ts",
  ],
  ...[
    "packages/otest/lib/otest.ts",
    "internal/testdata/x.yml",
    "internal/fixtures/x.yml",
    "README.md",
  ],
  ...[
    "src/__tests__/a.ts",
    "src/CLAUDE.md",
    "src/.Claude/x",
    "src/a.spec.ts",
    "src/SPECS/x.ts",
    "é/ü.go",
  ],
];

function some(max: number): fc.Arbitrary<string[]> {
  return fc.array(fc.constantFrom(...PATHS), { maxLength: max });
}

/** For each repository, files that make a task of it supported. */
const GOOD: Readonly<Record<string, { tests: string; gold: string }>> = {
  "element-web": { tests: "test/a-test.ts", gold: "src/a.ts" },
  NodeBB: { tests: "test/a.js", gold: "public/x.js" },
  ansible: { tests: "test/units/a/test_b.py", gold: "lib/ansible/a.py" },
  flipt: { tests: "internal/a_test.go", gold: "internal/a.go" },
  navidrome: { tests: "core/a_test.go", gold: "core/artwork/a.go" },
  vuls: { tests: "scanner/a_test.go", gold: "models/a.go" },
  teleport: { tests: "lib/a_test.go", gold: "lib/a.go" },
  openlibrary: { tests: "openlibrary/tests/core/test_a.py", gold: "openlibrary/core/a.py" },
  qutebrowser: { tests: "tests/unit/a/test_b.py", gold: "qutebrowser/a.py" },
  webclients: { tests: "packages/components/a.test.tsx", gold: "packages/components/a.tsx" },
  tutanota: { tests: "test/tests/ATest.ts", gold: "src/a.ts" },
};

export function goodTask(repo: string, more: Partial<MadeUpTask> = {}): MadeUpTask {
  const files = GOOD[repo];
  if (!files) throw new Error(`no made-up task for ${repo}`);
  return { task: taskOf(repo), tests: [files.tests], gold: [files.gold], ...more };
}

/** A task that is supported, or falls short of it in one or several ways. */
export function madeUpTask(): fc.Arbitrary<MadeUpTask> {
  return fc
    .record({
      repo: fc.constantFrom(...REPOSITORIES),
      end: fc.constantFrom("", "", "-vnan", `-v${HEX}`),
      keep: fc.boolean(),
      tests: some(2),
      hidden: some(2),
      gold: some(2),
      goldNew: some(1),
    })
    .map(({ repo, end, keep, tests, hidden, gold, goldNew }) => {
      const good = goodTask(repo);
      return {
        task: taskOf(repo, end),
        tests: keep ? [...good.tests, ...tests] : tests,
        hidden,
        gold: keep ? [...good.gold, ...gold] : gold,
        goldNew,
      };
    });
}

/** The profile the port resolves for a made-up task, from files in a temporary folder. */
export function resolveMadeUp(made: MadeUpTask): Profile {
  return withTree(treeOf(...taskFolder(made)), (folder) => resolve(made.task, `${folder}/suite`));
}

/** The reason `run` was refused for, as `Unsupported` carries it. */
export function refusalOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof PyError && error.pyType === "Unsupported") return error.message;
    throw error;
  }
  throw new Error("nothing was refused");
}

/**
 * A preflight record of a made-up task, as the preflight writes one for a task it approved, with
 * fields changed or left out.
 */
export function recordFor(
  made: MadeUpTask,
  changed: [string, PyValue][] = [],
  left: string[] = []
): string {
  const fresh = pyJsonLoads(profileToJson(resolveMadeUp(made)));
  if (!(fresh instanceof PyDict)) throw new Error("a profile is a dict");
  const approved: [string, PyValue][] = [
    ["revision", "a".repeat(40)],
    ["status", "supported"],
    ["checked_at", "2026-12-19T00:00:00Z"],
    ["checks", new PyDict([["executed", 3n]])],
  ];
  const fields = new Map<PyValue, PyValue>([...fresh.entries(), ...approved, ...changed]);
  for (const name of left) fields.delete(name);
  return pyJsonDumps(new PyDict([...fields]), { indent: 2n });
}

/** The arguments of a check for one made-up task, with files added or replaced. */
export function asked(made: MadeUpTask, ...changed: [string, PyValue][]): PyValue[] {
  const files = new Map([...taskFolder(made), ...changed]);
  return [treeOf(...files), made.task];
}

/** The same with a preflight record of that text. */
export function withRecord(made: MadeUpTask, text: PyValue): PyValue[] {
  return asked(made, [`records/${made.task}.json`, text]);
}

/** Two files git names in its two other ways, before one with an ordinary name. */
export const NAMES_WITH_SPACE_AND_QUOTE = [
  fileDiff("docs/a b.md"),
  'diff --git "a/docs/\\303\\251.md" "b/docs/\\303\\251.md"\n--- a\n+++ b\n',
  fileDiff("src/a.ts"),
].join("");
