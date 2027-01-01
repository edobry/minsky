/** Which checks the two sides of a combination get. */
import { describe, expect, test } from "bun:test";
// eslint-disable-next-line custom/no-real-fs-in-tests -- one list is about files of the real repository
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createMockFilesystem } from "../../src/utils/test-utils/filesystem/mock-filesystem";
import type { FsLike } from "../find-related-tests";
import { planTestRuns, readFailingTests } from "./checks";
import { Dependencies, readFacts, readImportKinds, readImports } from "./dependencies";
import {
  FOLDER_TESTS_BY_HELPER,
  looksAtFolders,
  OWN_FOLDERS_ONLY,
  selectForFormat,
  selectForLint,
  selectTests,
  type Sides,
} from "./selection";

const ROOT = "/repo";
const A = "packages/domain/src/a.ts";
const B = "packages/domain/src/b.ts";
const C = "packages/domain/src/c.ts";
const ONLY_A = "src/only-a.test.ts";
const READS = "src/reads.test.ts";
const FILES: Record<string, string> = {
  "package.json": '{ "workspaces": ["packages/*"] }',
  "packages/domain/package.json":
    '{ "name": "@minsky/domain", "exports": { "./*": "./src/*.ts" } }',
  [A]: 'import type { C } from "./c";\nexport const a = 1;',
  [B]: '#!/usr/bin/env bun\nimport { a } from "./a";\nexport const b = a;',
  [C]: "export type C = 1;\nexport const c = 1;",
  "src/both.test.ts":
    'import { b } from "@minsky/domain/b";\nimport { c } from "../packages/domain/src/c";\nb + c;',
  [ONLY_A]: 'import { b } from "@minsky/domain/b";\nb;',
  [READS]:
    'import { a } from "../packages/domain/src/a";\nread(a, "docs/guide.md", "../old/gone.md");',
  "tests/architecture/everything.test.ts": 'readdirSync("src");',
  "tests/integration/both.test.ts":
    'import { a } from "../../packages/domain/src/a";\nimport "../../packages/domain/src/c";\na;',
  "docs/guide.md": "# Guide",
  "eslint-rules/rule.js": "",
  "src/style.css": "",
};
const NAMES = Object.keys(FILES);

function select(sides: Sides, removed: string[] = []): string[] {
  const tree = NAMES.map((name) => [join(ROOT, name), FILES[name] ?? ""]);
  const fs = createMockFilesystem(Object.fromEntries(tree)) as unknown as FsLike;
  const dependencies = Dependencies.read(ROOT, NAMES, removed, fs);
  return selectTests(NAMES, sides, dependencies, (file) => FILES[file] ?? "");
}

const ALWAYS = "tests/architecture/everything.test.ts";

describe("tests", () => {
  test("those that reach a change of both sides, over any number of imports", () => {
    const sides = { pullRequest: [A], base: [C] };
    expect(select(sides)).toEqual(["src/both.test.ts", ALWAYS]);
  });

  test("a changed test counts for itself", () => {
    const sides = { pullRequest: [ONLY_A], base: [A] };
    expect(select(sides)).toEqual([ONLY_A, ALWAYS]);
  });

  test("a file that a test reads counts like one that it imports", () => {
    const sides = { pullRequest: ["docs/guide.md"], base: [A] };
    expect(select(sides)).toEqual([READS, ALWAYS]);
  });

  test("also a file that one side has deleted", () => {
    const sides = { pullRequest: ["old/gone.md"], base: [A] };
    expect(select(sides, ["old/gone.md"])).toEqual([READS, ALWAYS]);
  });
});

describe("a test that reads a file by its bare name", () => {
  const reader = "scripts/reads.test.ts";
  const readsHere = { [reader]: 'join(import.meta.dir, "run.ts")' };
  const readsRoot = { [reader]: 'join(ROOT, "package.json")' };
  const others = { "scripts/run.ts": "", "package.json": "{}", "package.ts": "" };

  test.each([
    ["next to it", readsHere, "scripts/run.ts"],
    ["in the root", readsRoot, "package.json"],
  ])("%s depends on that file", (_where, reading, read) => {
    const files: Record<string, string> = { ...others, ...reading };
    const names = Object.keys(files);
    const tree = names.map((name) => [join(ROOT, name), files[name] ?? ""]);
    const fs = createMockFilesystem(Object.fromEntries(tree)) as unknown as FsLike;
    const dependencies = Dependencies.read(ROOT, names, [], fs);
    expect([...dependencies.reachedFrom([read])]).toEqual([read, reader]);
  });
});

describe("bare script arguments in a merge check", () => {
  const consumer = "scripts/consumer.test.ts";
  const script = "scripts/fixture.sh";
  const unrelated = "other/fixture.sh";
  const filename = "fixture.sh";

  function selected(text: string, changed: string, deleted = false): string[] {
    const files = [consumer, unrelated, ...(deleted ? [] : [script])];
    const tree = files.map((file) => [join(ROOT, file), file === consumer ? text : ""]);
    const fs = createMockFilesystem(Object.fromEntries(tree)) as unknown as FsLike;
    const dependencies = Dependencies.read(ROOT, files, deleted ? [script] : [], fs);
    const sides = { pullRequest: [consumer], base: [changed] };
    return selectTests(files, sides, dependencies, () => text);
  }

  test.each(['"', "'", "`"])("keeps adjacent arguments delimited by %s", (quote) => {
    const quoted = (value: string) => `${quote}${value}${quote}`;
    for (const title of ["shell exit", "shell"]) {
      const call = `spawn([${quoted("sh")},join(import.meta.dir,${quoted(filename)})])`;
      const text = `test(${quoted(title)},()=>${call})`;
      const { names } = readFacts(consumer, text);
      expect(names).toEqual([...(title === "shell" ? [title] : []), "sh", filename]);
      expect(selected(text, script)).toEqual([consumer]);
      expect(selected(text, unrelated)).toEqual([]);
    }
  });

  test("preserves an explicitly quoted comma, but not an argument separator", () => {
    expect(readFacts(consumer, 'spawn(["sh","fixture.sh"])').names).toEqual(["sh", filename]);
    expect(readFacts(consumer, 'readFile(",")').names).toEqual([","]);
    expect(readFacts(consumer, 'readFile("bin/with spaces.sh")').names).toEqual([
      "bin/with spaces.sh",
    ]);
  });

  test("an apostrophe in the title cannot open a single-quoted argument", () => {
    const text = `test("don't skip",()=>spawn(['sh','fixture.sh']))`;
    expect(readFacts(consumer, text).names).toEqual(["sh", filename]);
  });

  test("a quote in an inline comment cannot hide a real dependency", () => {
    const text = `test("shell exit", () => /* don't use the default */ spawn(['fixture.sh']))`;
    expect(readFacts(consumer, text).names).toEqual([filename]);
    expect(selected(text, script)).toEqual([consumer]);
    expect(selected(text, unrelated)).toEqual([]);
  });

  test("keeps quoted filenames from comments separate from nearby code", () => {
    const text = '/* see `fixture.sh` */ spawn(["sh","other.sh"])';
    expect(selected(text, script)).toEqual([consumer]);
    expect(readFacts(consumer, text).names).toEqual([filename, "sh", "other.sh"]);
  });

  test("keeps a script name in a quoted code sample", () => {
    const text = 'const sample = `join(import.meta.dir, "fixture.sh")`;';
    expect(selected(text, script)).toEqual([consumer]);
  });

  test("keeps the consumer of a removed script alongside a rooted reference", () => {
    const text = 'test("shell exit",()=>spawn(["sh","fixture.sh","other/fixture.sh"]))';
    expect(selected(text, script, true)).toEqual([consumer]);
    expect(selected(text, unrelated)).toEqual([consumer]);
  });
});

test("a test with an import that nobody can resolve runs always", () => {
  const files = ["src/dynamic.test.ts", "src/plain.test.ts"];
  const read = (file: string) => (file === files[0] ? "await import(someVariable);" : "");
  const dependencies = Dependencies.read(
    ROOT,
    [],
    [],
    createMockFilesystem({}) as unknown as FsLike
  );
  const nothing = { pullRequest: [], base: [] };
  expect(selectTests(files, nothing, dependencies, read)).toEqual(["src/dynamic.test.ts"]);
});

test("an import of a type alone is none, and a script's first line does not hide the others", () => {
  expect(readImports("a.ts", FILES[A] ?? "")).toEqual([]);
  expect(readImports("b.ts", FILES[B] ?? "")).toEqual(["./a"]);
});

test("import() and require() are told from an import statement, unless a path has both", () => {
  const text =
    'import { a } from "./a";\nexport { b } from "./b";\n' +
    'export const later = () => [import("./c"), import("./a"), require("./d")];\n' +
    'const path = "./e";\nexport const named = () => import(path);';
  expect(readImportKinds("x.ts", text)).toEqual({
    imports: ["./a", "./b", "./c", "./a", "./d", "./e"],
    lazy: ["./c", "./d", "./e"],
  });
});

describe("tests that look at whole folders", () => {
  test("a new one is found by what it does", () => {
    const listing = "for (const f of readdirSync(join(import.meta.dir, '..'))) {}";
    expect(looksAtFolders("src/new-census.test.ts", listing)).toBe(true);
    expect(looksAtFolders("src/other.test.ts", "readdirSync(temporaryFolder)")).toBe(false);
  });

  test.each([...FOLDER_TESTS_BY_HELPER, ...OWN_FOLDERS_ONLY])("%s still exists", (file) => {
    // eslint-disable-next-line custom/no-real-fs-in-tests -- see the import
    expect(existsSync(join(import.meta.dir, "../..", file))).toBe(true);
  });
});

describe("lint and format", () => {
  const sides = {
    pullRequest: [A, "docs/guide.md"],
    base: [B, "src/style.css", "src/deleted.ts"],
  };

  test("the files of both sides that still exist", () => {
    const code = [A, B];
    expect(selectForLint(NAMES, sides)).toEqual(code);
    expect(selectForFormat(NAMES, sides)).toEqual([...code, "docs/guide.md"]);
  });

  test.each(["pullRequest", "base"] as const)("all files when the %s brings a rule", (side) => {
    const withRule = { ...sides, [side]: ["eslint-rules/rule.js"] };
    expect(selectForLint(NAMES, withRule)).toBeUndefined();
    expect(selectForFormat(NAMES, { ...sides, [side]: [".prettierrc.json"] })).toBeUndefined();
  });
});

describe("test runs", () => {
  test("each suite apart, a big one in parts, and every file once", () => {
    const main = Array.from({ length: 30 }, (_, index) => `src/${index}.test.ts`);
    const web = ["src/cockpit/web/a.test.tsx", "src/cockpit/web/b.test.tsx"];
    const service = ["services/reviewer/src/a.test.ts"];
    const runs = planTestRuns([...main, ...web, ...service], { "src/7.test.ts": 60_000 }, 4);
    expect(runs).toContainEqual(web);
    expect(runs).toContainEqual(service);
    expect(runs).toContainEqual(["src/7.test.ts"]);
    expect(runs.flat().sort()).toEqual([...main, ...web, ...service].sort());
  });

  test("the names of failing tests come out of the report as they are written", () => {
    const xml =
      '<testcase name="passes" classname="a" file="x.test.ts" />' +
      '<testcase name="says &quot;no&quot;" classname="a &amp; b" file="x.test.ts">\n<failure type="x" /></testcase>' +
      '<testcase name="(unhandled error)" classname="" file="y.test.ts">' +
      '<failure message="Cannot find &apos;/tmp/1/tree/src/z&apos;" /></testcase>';
    expect(readFailingTests(xml, "/tmp/1/tree")).toEqual([
      ["x.test.ts", 'a & b > says "no"'],
      ["y.test.ts", "(unhandled error) Cannot find 'src/z'"],
    ]);
  });
});
