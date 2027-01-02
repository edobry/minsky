/** Which tests a push gets, and when the selection gives up and takes all of them. */
/* eslint-disable custom/no-real-fs-in-tests -- one list is about files of the real repository, and
   the cache is asked through the same `readFileSync` that the map uses */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createMockFilesystem } from "../../src/utils/test-utils/filesystem/mock-filesystem";
import { hasUnresolvedIdentifierImport, type FsLike } from "../find-related-tests";
import { Dependencies } from "../merge-combination/dependencies";
import { runsAlways } from "../merge-combination/selection";
import { FactsCache } from "./facts";
import { readDependencies } from "./run";
import {
  COMPUTED_IMPORTS,
  countComputedImports,
  selectForPush,
  type PushSelection,
} from "./selection";

const ROOT = "/repo";
const CORE = "packages/domain/src/core.ts";
const USES_CORE = "src/uses-core.test.ts";
const DISTANT = "src/far/distant.test.ts";
const UNRELATED = "src/unrelated.test.ts";
const FOLDERS = "tests/architecture/everything.test.ts";
const LOADER = "packages/domain/src/compile/targets/rule-loader.ts";
const LOADS = "src/loads-rules.test.ts";
const READS = "src/reads.test.ts";

const LOADER_SOURCE = "export const load = (path: string) => import(path);";

const FILES: Record<string, string> = {
  "package.json": '{ "workspaces": ["packages/*"] }',
  "packages/domain/package.json":
    '{ "name": "@minsky/domain", "exports": { "./*": "./src/*.ts" } }',
  "bun.lock": "",
  "bunfig.toml": "",
  "tsconfig.json": "{}",
  "infra/package.json": "{}",
  [CORE]: "export const core = 1;",
  "src/middle.ts": 'import { core } from "@minsky/domain/core";\nexport const middle = core;',
  "src/far/edge.ts": 'import { middle } from "../middle";\nexport const edge = middle;',
  [USES_CORE]: 'import { core } from "@minsky/domain/core";\ncore;',
  [DISTANT]: 'import { edge } from "./edge";\nedge;',
  [UNRELATED]: 'test("nothing to do with it", () => {});',
  [FOLDERS]: 'readdirSync("src");',
  "tests/setup.ts": 'import "./isolation";',
  "tests/isolation.ts": 'import "./deep";',
  "tests/deep.ts": 'import "./deeper";',
  "tests/deeper.ts": "export {};",
  [READS]: 'read("docs/guide.md", "../old/gone.md", "./fixtures/data.json");',
  "docs/guide.md": "# Guide",
  "src/fixtures/data.json": "{}",
  "src/starts.test.ts": 'spawn(["bun", "scripts/tool.ts"]);',
  "scripts/tool.ts": 'import { helper } from "./tool-helper";\nhelper;',
  "scripts/tool-helper.ts": "export const helper = 1;",
  // Code that names code without importing it does not depend on it.
  "src/lists.ts": 'export const scripts = ["scripts/tool-helper.ts"];',
  "src/lists.test.ts": 'import { scripts } from "./lists";\nscripts;',
  "src/weights.ts": 'export const weights = () => readFileSync("data/weights.json");',
  "src/weights.test.ts": 'import { weights } from "./weights";\nweights;',
  "data/weights.json": "{}",
  "data/unnamed.yaml": "",
  "src/logo.png": "",
  "src/__snapshots__/unrelated.test.ts.snap": "",
  [LOADER]: LOADER_SOURCE,
  [LOADS]: 'import { load } from "@minsky/domain/compile/targets/rule-loader";\nload;',
  ".minsky/rules/one.ts": "export default {};",
  "src/imports-gone.test.ts": 'import { gone } from "./gone";\ngone;',
  "tests/integration/core.test.ts": 'import "../../packages/domain/src/core";',
};

function select(
  changed: string[],
  { removed = [] as string[], files = FILES, computed = COMPUTED_IMPORTS } = {}
): PushSelection {
  const names = Object.keys(files).filter((name) => !removed.includes(name));
  const tree = names.map((name) => [join(ROOT, name), files[name] ?? ""]);
  const fs = createMockFilesystem(Object.fromEntries(tree)) as unknown as FsLike;
  const state = { changed, removed, files: names, contentOf: () => undefined };
  const dependencies = readDependencies(
    ROOT,
    state,
    new FactsCache(undefined, () => undefined),
    fs
  );
  const always = (file: string): boolean => runsAlways(file, files[file] ?? "");
  return selectForPush(names, state, dependencies, always, computed);
}

describe("the tests that a change reaches", () => {
  test("over any number of imports, and those that look at whole folders", () => {
    const selection = select([CORE]);
    expect(selection.everything).toEqual([]);
    expect(selection.tests.toSorted()).toEqual([DISTANT, USES_CORE, FOLDERS].toSorted());
    expect(selection).toMatchObject({ reached: 2, always: 1 });
  });

  test("and it says which of them load the changed file whenever they run", () => {
    const [lazy, names] = ["src/lazy.test.ts", "src/names.test.ts"];
    const files = {
      ...FILES,
      // Loads the core only when somebody calls it.
      "src/lazy.ts": 'export const lazy = () => import("@minsky/domain/core");',
      [lazy]: 'import { lazy } from "./lazy";\nlazy;',
      // Names it, and may read it or not.
      [names]: 'read("packages/domain/src/core.ts");',
    };
    const selection = select([CORE], { files });
    expect(selection.tests.toSorted()).toEqual(
      [lazy, names, USES_CORE, DISTANT, FOLDERS].toSorted()
    );
    expect(selection).toMatchObject({ reached: 4, atLoad: 2 });
    expect(selection.loads(DISTANT)).toBe(true);
    expect(selection.loads(lazy)).toBe(false);
    expect(selection.loads(names)).toBe(false);
    expect(selection.loads(FOLDERS)).toBeUndefined();
  });

  test("and it says over how many imports each of them reaches it", () => {
    const selection = select([CORE, UNRELATED]);
    // The changed test itself, the test that imports the file, and one three imports away.
    expect(selection.bySteps).toEqual([1, 1, 0, 1, 0, 0, 0]);
    expect(selection.stepsTo(DISTANT)).toBe(3);
    expect(selection.stepsTo(FOLDERS)).toBeUndefined();
  });

  test("not the tests of folders that need more than this check has", () => {
    expect(select([CORE]).tests).not.toContain("tests/integration/core.test.ts");
  });

  test("a file that a test reads from disk, by its path or from its own folder", () => {
    expect(select(["docs/guide.md"]).tests).toEqual([READS, FOLDERS]);
    expect(select(["src/fixtures/data.json"]).tests).toEqual([READS, FOLDERS]);
  });

  test("a file that the tested code reads from disk", () => {
    const selection = select(["data/weights.json"]);
    expect(selection.everything).toEqual([]);
    expect(selection.tests).toEqual(["src/weights.test.ts", FOLDERS]);
  });

  describe("a folder that is named in quotes", () => {
    const [fixture, reads] = ["tests/tooling/fixture.ts", "tests/tooling/fixture.test.ts"];
    const [document, tool] = ["rendered/skills/plan/SKILL.md", "rendered/skills/plan/tool.ts"];
    const lists = "tests/tooling/names-folder.test.ts";
    const files = {
      ...FILES,
      // The path is put together: the folder in quotes, then a name that only the caller knows.
      [fixture]:
        'export const skill = (name: string) =>\n  read(join(import.meta.dir, "../../rendered/skills", name, "SKILL.md"));',
      [reads]: 'import { skill } from "./fixture";\nskill;',
      [document]: "# Plan",
      [tool]: "export {};",
      [lists]: 'start(join(root, "rendered/skills/", name, "tool.ts"));',
    };

    test("a document in it belongs to the tests of the code that names the folder", () => {
      const selection = select([document], { files });
      expect(selection.everything).toEqual([]);
      expect(selection.tests).toEqual([reads, lists, FOLDERS]);
      expect(selection.edgeTo(reads)).toBe("name");
      expect(selection.loads(reads)).toBe(false);
    });

    test("not the code in it: that is reached by an import or by its own path", () => {
      expect(select([tool], { files }).tests).toEqual([FOLDERS]);
    });

    test("code with a computed import in it does not make every test run", () => {
      const loader = "rendered/skills/plan/loads.ts";
      const more = { ...files, [loader]: LOADER_SOURCE };
      expect(select([document], { files: more }).everything).toEqual([]);
    });

    test("only where a path is put together with a computed part, and not the folders above", () => {
      const more = {
        ...files,
        "rendered/index.ts": "export {};",
        // An import of a folder loads its index and reads nothing else of it.
        "src/imports-folder.ts": 'import "../rendered";',
        "src/imports-folder.test.ts": 'import "./imports-folder";',
        // Two folders up is where a file begins to put a path together, not what it reads.
        "rendered/skills/plan/deep/up.ts":
          'export const at = (path: string) => join(import.meta.dir, "../../", path);',
        "rendered/skills/plan/deep/up.test.ts": 'import "./up";',
        // A path in quotes that is no part of a path put together is a message, or a pattern.
        "src/says.ts": 'export const where = "rendered/skills";\nfail("see rendered/skills/");',
        "src/says.test.ts": 'import "./says";',
        // And a path whose every part stands in the text names one file, not a folder.
        "src/whole.ts":
          'export const one = join(root, "rendered/skills", "other", "SKILL.md");\n' +
          'export const two = join(root, "rendered/skills", "read me.md");',
        "src/whole.test.ts": 'import "./whole";',
      };
      expect(select([document], { files: more }).tests).toEqual([reads, lists, FOLDERS]);
    });

    test("a folder written as one name after the other is the same folder", () => {
      const [inParts, itsTest] = ["src/in-parts.ts", "src/in-parts.test.ts"];
      const [byKind, kindTest] = ["src/by-kind.ts", "src/by-kind.test.ts"];
      const more = {
        ...files,
        [inParts]:
          'export const skill = (name: string) =>\n  read(join(root, "rendered", "skills", name, "SKILL.md"));',
        [itsTest]: 'import "./in-parts";',
        // The computed part may be the name of the file itself.
        [byKind]:
          'export const one = (kind: string) =>\n  read(join(root, "rendered", "skills", "plan", `${kind}.md`));',
        [kindTest]: 'import "./by-kind";',
      };
      const selection = select([document], { files: more });
      expect(selection.everything).toEqual([]);
      expect(selection.tests).toEqual([reads, lists, itsTest, kindTest, FOLDERS]);
      expect(selection.edgeTo(itsTest)).toBe("name");
    });

    test("not a folder at the top of the repository: too much lies below one", () => {
      const more = {
        ...files,
        "src/wide.ts": 'export const any = (name: string) => read(join(root, "rendered", name));',
        "src/wide.test.ts": 'import "./wide";',
      };
      expect(select([document], { files: more }).tests).toEqual([reads, lists, FOLDERS]);
    });

    test("every test still runs for a file in it that is no code and no document", () => {
      const data = "rendered/skills/plan/settings.yaml";
      const selection = select([data], { files: { ...files, [data]: "" } });
      expect(selection.everything).toEqual([
        `${data} changed, and no code names it: a test may still read it`,
      ]);
    });

    test("the check before a merge does not follow folders", () => {
      const names = Object.keys(files);
      const tree = names.map((name) => [join(ROOT, name), files[name as keyof typeof files]]);
      const fs = createMockFilesystem(Object.fromEntries(tree)) as unknown as FsLike;
      const asTheMergeCheck = Dependencies.read(ROOT, names, [], fs);
      expect([...asTheMergeCheck.reachedFrom([document])]).toEqual([document]);
    });
  });

  test("a script that a test starts, and what the script imports", () => {
    expect(select(["scripts/tool-helper.ts"]).tests).toEqual(["src/starts.test.ts", FOLDERS]);
  });

  test("a deleted file that a test reads", () => {
    const selection = select(["old/gone.md"], { removed: ["old/gone.md"] });
    expect(selection.everything).toEqual([]);
    expect(selection.tests).toEqual([READS, FOLDERS]);
  });

  test("a deleted file that a test still imports", () => {
    const selection = select(["src/gone.ts"], { removed: ["src/gone.ts"] });
    expect(selection.tests).toEqual(["src/imports-gone.test.ts", FOLDERS]);
  });

  test("a renamed file counts as deleted under its old name", () => {
    const files = { ...FILES, "src/far/border.ts": FILES["src/far/edge.ts"] ?? "" };
    const selection = select(["src/far/edge.ts", "src/far/border.ts"], {
      removed: ["src/far/edge.ts"],
      files,
    });
    // The test still imports the old name, so it has to run and fail.
    expect(selection.tests).toEqual([DISTANT, FOLDERS]);
  });

  test("a changed snapshot belongs to the test beside its folder", () => {
    const selection = select(["src/__snapshots__/unrelated.test.ts.snap"]);
    expect(selection.everything).toEqual([]);
    expect(selection.tests).toEqual([UNRELATED, FOLDERS]);
  });

  test("what a known computed import can load, when another such import loads its loader", () => {
    const files = {
      ...FILES,
      "src/first.ts": "export const first = (name: string) => import(name);",
      "src/first.test.ts": 'import { first } from "./first";\nfirst;',
      "src/second.ts": "export const second = (name: string) => import(name);",
      "src/second.test.ts": 'import { second } from "./second";\nsecond;',
      "src/third.ts": "export const third = (name: string) => import(name);",
      "src/third.test.ts": 'import { third } from "./third";\nthird;',
      "plugins/one.ts": "export {};",
    };
    // In this order, so that no single pass over the list finds all three.
    const computed = {
      ...COMPUTED_IMPORTS,
      "src/third.ts": { written: 1, loads: ["src/second.ts"] },
      "src/second.ts": { written: 1, loads: ["src/first.ts"] },
      "src/first.ts": { written: 1, loads: ["plugins/"] },
    };
    const selection = select(["plugins/one.ts"], { files, computed });
    expect(selection.everything).toEqual([]);
    expect(selection.tests).toEqual([
      "src/first.test.ts",
      "src/second.test.ts",
      "src/third.test.ts",
      FOLDERS,
    ]);
  });

  test("what a known computed import can load", () => {
    expect(select([".minsky/rules/one.ts"]).tests).toEqual([LOADS, FOLDERS]);
  });
});

describe("every test runs when the selection cannot be sure", () => {
  const all = Object.keys(FILES).filter(
    (name) => name.endsWith(".test.ts") && !name.startsWith("tests/integration/")
  );

  test.each([
    ["bun.lock", "the packages"],
    ["package.json", "the packages"],
    ["packages/domain/package.json", "the packages"],
    ["bunfig.toml", "the settings of the test runner"],
    ["tsconfig.json", "how imports are resolved"],
    [".env.test", "variables that Bun loads"],
  ])("%s changed", (file, why) => {
    const selection = select([file], { files: { ...FILES, [file]: "" } });
    expect(selection.everything).toHaveLength(1);
    expect(selection.everything[0]).toContain(why);
    expect(selection.tests.toSorted()).toEqual(all.toSorted());
  });

  test("a file that is loaded before every test, or something near that it imports", () => {
    expect(select(["tests/setup.ts"]).everything[0]).toContain("loaded before every test");
    expect(select(["tests/isolation.ts"]).everything[0]).toContain("tests/isolation.ts changed");
    expect(select(["tests/deep.ts"]).tests.toSorted()).toEqual(all.toSorted());
  });

  test("not for a file that the preload reaches only over more imports", () => {
    expect(select(["tests/deeper.ts"]).everything).toEqual([]);
  });

  test("not for a document that nothing names: the tests of whole folders read those", () => {
    const files = { ...FILES, "docs/other.md": "", "docs/rules/one.mdc": "" };
    expect(select(["docs/other.md", "docs/rules/one.mdc"], { files })).toMatchObject({
      everything: [],
      tests: [FOLDERS],
    });
  });

  test("a comma between arguments does not name a file and suppress the full run", () => {
    const file = "src/,";
    const files = { ...FILES, [file]: "", [READS]: 'spawn(["sh","fixture.sh"])' };
    const selection = select([file], { files });
    expect(selection.everything).toEqual([
      `${file} changed, and no code names it: a test may still read it`,
    ]);
    expect(selection.tests.toSorted()).toEqual(all.toSorted());
  });

  test("a file that is no code and that nothing names", () => {
    const selection = select(["data/unnamed.yaml"]);
    expect(selection.everything).toEqual([
      "data/unnamed.yaml changed, and no code names it: a test may still read it",
    ]);
    expect(selection.tests.toSorted()).toEqual(all.toSorted());
  });

  test("the same for one that was deleted", () => {
    const selection = select(["data/old.yaml"], { removed: ["data/old.yaml"] });
    expect(selection.everything[0]).toContain("data/old.yaml changed, and no code names it");
  });

  test("a computed import that tests reach and nobody has described", () => {
    const files = {
      ...FILES,
      "src/plugins.ts": "export const plug = (name: string) => import(name);",
      "src/plugins.test.ts": 'import { plug } from "./plugins";\nplug;',
    };
    // Whatever changed: the file that it loads may be any.
    const selection = select([UNRELATED], { files });
    expect(selection.everything).toEqual([
      "src/plugins.ts imports a path that it computes, and nobody has said what that can be",
    ]);
  });

  test("not for a picture, and not for packages of a folder with its own checks", () => {
    expect(select(["src/logo.png"]).everything).toEqual([]);
    expect(select(["infra/package.json"]).everything).toEqual([]);
  });

  test("not for code that no test reaches", () => {
    const files = { ...FILES, "scripts/new-tool.ts": "export {};" };
    const selection = select(["scripts/new-tool.ts"], { files });
    expect(selection.everything).toEqual([]);
    expect(selection.tests).toEqual([FOLDERS]);
  });
});

describe("the list of computed imports", () => {
  // In the workspace this test runs from, not in a tree that a test made.
  const root = join(import.meta.dir, "../..");

  test.each(Object.entries(COMPUTED_IMPORTS))(
    "%s is still there and writes as many as when somebody looked what they load",
    (file, { written }) => {
      expect(existsSync(join(root, file))).toBe(true);
      const text = String(readFileSync(join(root, file)));
      expect(hasUnresolvedIdentifierImport(text)).toBe(true);
      // Another number: look what the file loads now, write that into `loads`, then the number.
      expect(countComputedImports(text)).toBe(written);
    }
  );

  test("the count takes a computed path and leaves a path in quotes", () => {
    const text = 'await import(path); import("./a"); import(`./b`); import( join(a, b) );';
    expect(countComputedImports(text)).toBe(2);
  });

  test("a change to the optional AOT helper selects the linked launcher's tests", () => {
    const helper = "scripts/lib/cli-aot-cache.ts";
    const launcherTest = "tests/scripts/cli-entry.test.ts";
    const files = {
      ...FILES,
      [helper]: "export const ready = true;",
      "scripts/cli-entry.ts": LOADER_SOURCE,
      [launcherTest]: 'import { load } from "../../scripts/cli-entry";',
    };
    const selection = select([helper], { files });
    expect(selection.everything).toEqual([]);
    expect(selection.tests).toContain(launcherTest);
    expect(selection.tests).not.toContain(UNRELATED);
  });

  test("the command line's entry names the shim that it loads too", () => {
    expect(COMPUTED_IMPORTS["scripts/cli-entry.ts"]?.loads).toContain("src/mcp/shim/entry.ts");
  });
});

describe("facts are kept by the content of a file", () => {
  test("and by its path: the same text in another place is another file", () => {
    const cache = new FactsCache(undefined, () => "same content", "reader");
    const here = "src/checks.test.ts";
    const there = "tests/architecture/checks.test.ts";
    const text = 'test("nothing", () => {});';
    expect(cache.flag(here, "always", () => runsAlways(here, text))).toBe(false);
    expect(cache.flag(there, "always", () => runsAlways(there, text))).toBe(true);
    expect(cache.flag(here, "always", () => true)).toBe(false);
  });

  test("a file with known content is not read again, a changed one is", () => {
    const contents: Record<string, string> = { [CORE]: "1", [USES_CORE]: "2" };
    let reads: string[] = [];
    const fs = {
      ...(createMockFilesystem(
        Object.fromEntries(Object.entries(FILES).map(([name, text]) => [join(ROOT, name), text]))
      ) as unknown as FsLike),
    };
    const reading: FsLike = {
      ...fs,
      readFileSync: (path) => {
        reads.push(String(path).replace(`${ROOT}/`, ""));
        return fs.readFileSync(path);
      },
    };
    const cache = new FactsCache(undefined, (file) => contents[file], "reader");
    const read = (): Dependencies =>
      Dependencies.read(ROOT, [CORE, USES_CORE], [], reading, { factsOf: cache.factsOf });

    expect([...read().reachedFrom([CORE])]).toEqual([CORE, USES_CORE]);
    expect(reads.filter((file) => file.endsWith(".ts")).toSorted()).toEqual([CORE, USES_CORE]);

    reads = [];
    contents[USES_CORE] = "3";
    expect([...read().reachedFrom([CORE])]).toEqual([CORE, USES_CORE]);
    expect(reads.filter((file) => file.endsWith(".ts"))).toEqual([USES_CORE]);
  });
});
