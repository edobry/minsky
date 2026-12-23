// mt#4224: the selector's DATA-READ edge.
//
// Before this, `findRelatedTestFiles` could only see a test that IMPORTS its subject,
// and it discarded any changed file that was not `.ts`/`.tsx` before doing even that.
// Two gates in front of the same class, so a manifest test that reads a markdown skill
// or an `.mdc` rule was unreachable — and those are precisely the append-only manifests
// and drift guards where a silent omission is most likely.
//
// Originating incident: a commit editing `.minsky/skills/create-task/SKILL.md` without
// registering the new step in `tests/domain/create-task-claim-steps.test.ts` passed
// pre-commit and failed CI (13,989 pass / 2 fail).
//
// The filesystem here is a hand-built in-memory `FsLike`, not the real one — the module
// routes all fs access through that seam for exactly this reason, and
// eslint-rules/no-real-fs-in-tests.js forbids the alternative.

import { describe, test, expect } from "bun:test";
import { join } from "node:path";
import {
  extractPathLiterals,
  extractImportSpecifiers,
  resolveIdentifierImports,
  maskNonCode,
  hasUnresolvedIdentifierImport,
  formatConservativeInclusionNotice,
  buildDataReadGraph,
  toRepoRelative,
  findRelatedTestFiles,
  censusTestsFor,
  realFs,
  type FsLike,
} from "./find-related-tests";

const REPO = "/repo";

// Named because each appears in several fixtures and assertions; a typo in one copy
// would silently change what the assertion is about.
const SKILL = ".minsky/skills/thing/SKILL.md";
const RULE = ".minsky/rules/r.mdc";
// The real rule this selector must reach — asserted in two places (the normalizer unit
// test and the real-corpus pin), so it is named once here.
const REAL_RULE = ".minsky/rules/key-workflows.mdc";

/**
 * An `FsLike` over a flat path->content map.
 *
 * Directories are DERIVED from the file paths rather than declared, so a fixture only
 * lists real files. `collectAllProjectFiles` walks `ROOTS` and swallows a throw from a
 * missing directory, so a fixture that populates one root is a complete fixture.
 */
function fakeFs(files: Record<string, string>): FsLike {
  const abs = (p: string): string => (p.startsWith(REPO) ? p.slice(REPO.length + 1) : p);
  const isDir = (rel: string): boolean => Object.keys(files).some((f) => f.startsWith(`${rel}/`));

  return {
    existsSync: (p) => {
      const rel = abs(p);
      return rel in files || isDir(rel);
    },
    readFileSync: (p) => {
      const rel = abs(p);
      const content = files[rel];
      if (content === undefined) throw new Error(`ENOENT: ${rel}`);
      return content;
    },
    readdirSync: (p) => {
      const rel = abs(p);
      if (!isDir(rel)) throw new Error(`ENOTDIR: ${rel}`);
      const prefix = rel === "" ? "" : `${rel}/`;
      const names = new Set<string>();
      for (const f of Object.keys(files)) {
        if (!f.startsWith(prefix)) continue;
        const remainder = f.slice(prefix.length);
        const head = remainder.split("/")[0];
        if (head !== undefined && head !== "") names.add(head);
      }
      return [...names];
    },
    statSync: (p) => {
      const rel = abs(p);
      const dir = isDir(rel);
      return { isFile: () => !dir && rel in files, isDirectory: () => dir };
    },
  };
}

/**
 * `fs`, asked at most once per path and call. A path that does not exist throws again without
 * asking: most of the selector's `statSync` calls are for files that are not there.
 */
function askingOnce(fs: FsLike): FsLike {
  const once = <T>(ask: (path: string) => T): ((path: string) => T) => {
    const answers = new Map<string, () => T>();
    return (path) => {
      let answer = answers.get(path);
      if (answer === undefined) {
        try {
          const value = ask(path);
          answer = () => value;
        } catch (error) {
          answer = () => {
            throw error;
          };
        }
        answers.set(path, answer);
      }
      return answer();
    };
  };
  return {
    existsSync: once(fs.existsSync),
    readFileSync: once(fs.readFileSync),
    readdirSync: once(fs.readdirSync),
    statSync: once(fs.statSync),
  };
}

/**
 * This repository, for the tests that select over the real one. They are nearly the whole cost of
 * this file, and each selection reads thousands of files, so three of the four share what was read.
 * The first one uses the selector's own default and shares nothing.
 */
const REPOSITORY = { root: join(import.meta.dir, ".."), fs: askingOnce(realFs) };

describe("extractPathLiterals (mt#4224)", () => {
  test("finds repo-relative and test-dir-relative path literals", () => {
    const content = `
      const A = ".minsky/rules/key-workflows.mdc";
      const B = join(import.meta.dir, "../../.minsky/skills/create-task/SKILL.md");
      const C = './docs/thing.md';
    `;
    const found = extractPathLiterals(content);

    expect(found).toContain(".minsky/rules/key-workflows.mdc");
    expect(found).toContain("../../.minsky/skills/create-task/SKILL.md");
    // A leading "./" is normalized away so the literal matches a repo-relative key.
    expect(found).toContain("docs/thing.md");
  });

  test("ignores strings that are not path-shaped", () => {
    // No slash, or no dotted extension — a bare word, an identifier, a sentence.
    const found = extractPathLiterals(`const x = "hello"; const y = "SKILL"; const z = "a.b";`);
    expect(found).toEqual([]);
  });

  test("deduplicates repeated literals", () => {
    const found = extractPathLiterals(`"a/b.md" then "a/b.md" again`);
    expect(found).toEqual(["a/b.md"]);
  });
});

describe("toRepoRelative (PR #3079 R1 BLOCKING)", () => {
  test("rejects a traversal EMBEDDED mid-path, not just a leading one", () => {
    // The exact escape the reviewer found. The first guard tested
    // `candidate.startsWith("..")` on an UN-normalized candidate, so this passed it —
    // and `join(repoRoot, "a/../../b.md")` normalizes to `/b.md`, above the repo.
    expect(toRepoRelative("a/../../b.md")).toBeNull();
    expect(toRepoRelative("../x.md")).toBeNull();
    expect(toRepoRelative("tests/../../escape.md")).toBeNull();
  });

  test("rejects absolute paths and URLs", () => {
    // An absolute literal is not an escape — `join` confines it under repoRoot — but it
    // becomes a bogus in-repo probe, so it is dropped rather than silently reinterpreted.
    expect(toRepoRelative("/etc/passwd.md")).toBeNull();
    expect(toRepoRelative("https://example.com/x.png")).toBeNull();
  });

  test("normalizes a legitimate repo-relative path", () => {
    expect(toRepoRelative("./docs/a.md")).toBe("docs/a.md");
    expect(toRepoRelative("tests/domain/../domain/a.md")).toBe("tests/domain/a.md");
    expect(toRepoRelative(REAL_RULE)).toBe(REAL_RULE);
  });
});

describe("buildDataReadGraph (mt#4224)", () => {
  test("a mid-path traversal creates no edge (PR #3079 R1 BLOCKING)", () => {
    // End-to-end form of the unit test above: the escape must not reach the graph even
    // when the escaped target genuinely exists.
    const fs = fakeFs({
      "tests/domain/evil.test.ts": `readFileSync("tests/../../outside.md")`,
      "outside.md": "# above the repo, reachable only via traversal",
    });

    const { graph } = buildDataReadGraph(["tests/domain/evil.test.ts"], REPO, fs);

    expect(graph.size).toBe(0);
  });

  test("maps a subject to the test that names it, for BOTH path idioms", () => {
    const fs = fakeFs({
      "tests/domain/manifest.test.ts": `readFileSync(join(import.meta.dir, "../../.minsky/skills/thing/SKILL.md"))`,
      "tests/domain/rule.test.ts": `const RULE = ".minsky/rules/r.mdc"; read(RULE);`,
      [SKILL]: "# skill",
      [RULE]: "# rule",
    });

    const { graph } = buildDataReadGraph(
      ["tests/domain/manifest.test.ts", "tests/domain/rule.test.ts"],
      REPO,
      fs
    );

    // Test-dir-relative idiom: `join(import.meta.dir, "../../<path>")`.
    expect([...(graph.get(SKILL) ?? [])]).toEqual(["tests/domain/manifest.test.ts"]);
    // Repo-relative idiom: a named constant holding the path.
    expect([...(graph.get(RULE) ?? [])]).toEqual(["tests/domain/rule.test.ts"]);
  });

  test("a literal that resolves to nothing creates no edge — this is the bound", () => {
    const fs = fakeFs({
      "tests/domain/a.test.ts": `"does/not/exist.md" and "https://example.com/x.png" and "src/**/*.ts"`,
      [RULE]: "# rule",
    });

    const { graph } = buildDataReadGraph(["tests/domain/a.test.ts"], REPO, fs);

    expect(graph.size).toBe(0);
  });
});

describe("findRelatedTestFiles selects on a data-read edge (mt#4224)", () => {
  // The fixture mirrors the originating incident: a markdown skill whose only guard is
  // a manifest test that READS it. `sibling.test.ts` is present as a control — it must
  // NOT be selected, so a passing result cannot come from over-selection.
  const files = {
    "tests/domain/manifest.test.ts": `readFileSync(join(import.meta.dir, "../../.minsky/skills/thing/SKILL.md"))`,
    "tests/domain/sibling.test.ts": `describe("unrelated", () => {});`,
    [SKILL]: "# skill\n\n### 2d. a step\n",
  };

  test("a changed MARKDOWN file selects the test that reads it", () => {
    const related = findRelatedTestFiles([SKILL], REPO, {
      fs: fakeFs(files),
    });

    expect(related).toEqual(["tests/domain/manifest.test.ts"]);
  });

  test("a changed file no test names selects nothing", () => {
    const withOrphan = { ...files, "docs/orphan.md": "# nobody reads me" };

    const related = findRelatedTestFiles(["docs/orphan.md"], REPO, { fs: fakeFs(withOrphan) });

    expect(related).toEqual([]);
  });

  test("a non-existent changed path is still ignored", () => {
    const related = findRelatedTestFiles(["nope/gone.md"], REPO, { fs: fakeFs(files) });

    expect(related).toEqual([]);
  });

  test("a changed test file still selects itself (pre-existing behavior intact)", () => {
    const related = findRelatedTestFiles(["tests/domain/sibling.test.ts"], REPO, {
      fs: fakeFs(files),
    });

    expect(related).toContain("tests/domain/sibling.test.ts");
  });
});

// mt#4945: the selector's IDENTIFIER-SPECIFIER dynamic-import edge.
//
// The task was filed as "dynamic imports have no static edge". Measured, that is too
// broad by one case: `extractImportSpecifiers` has always matched `import("literal")`,
// and its `\s*` spans newlines so a wrapped literal is covered too. The real gap is
// exactly `import(IDENT)` — 16 call sites across 6 test files on this tree, 16 of 16
// binding to a same-file string literal. The first test below is the control that pins
// the part which already worked, so a later reader does not "fix" it twice.
describe("dynamic import via an identifier specifier (mt#4945)", () => {
  test("CONTROL: a direct string-literal specifier was already resolved", () => {
    expect(extractImportSpecifiers(`await import("@scope/pkg/mod")`)).toEqual(["@scope/pkg/mod"]);
  });

  test("resolves an identifier specifier through a same-module const binding", () => {
    const src = `const M = "@scope/pkg/mod";\nconst { X } = await import(M);`;

    expect(extractImportSpecifiers(src)).toEqual(["@scope/pkg/mod"]);
    expect(resolveIdentifierImports(src)).toEqual([["M", "@scope/pkg/mod"]]);
    expect(hasUnresolvedIdentifierImport(src)).toBe(false);
  });

  test("resolves it through a TYPE-ANNOTATED const", () => {
    expect(extractImportSpecifiers(`const M: string = "a/b";\nimport(M);`)).toEqual(["a/b"]);
  });

  // PR #3605 R1 BLOCKING #2. `let`/`var` are reassignable and this scan is not
  // flow-aware, so trusting the initializer can yield a CONFIDENT WRONG specifier —
  // which is worse than none, because a non-null answer also suppresses the SC3
  // conservative inclusion. Unresolved is the safe answer.
  test("a reassignable binding is NOT trusted, even with a literal initializer", () => {
    const reassigned = `let M = "a/b";\nM = "c/d";\nawait import(M);`;

    expect(resolveIdentifierImports(reassigned)).toEqual([["M", null]]);
    expect(hasUnresolvedIdentifierImport(reassigned)).toBe(true);
    expect(extractImportSpecifiers(reassigned)).toEqual([]);
  });

  // PR #3605 R2 BLOCKING. An interpolated template is COMPUTED, so its text is not a
  // specifier. Returning it would be wrong twice over: a bogus edge, and — because a
  // non-null answer suppresses conservative inclusion — the SC3 signal swallowed for
  // the one shape most likely to need it.
  test("a template binding with an interpolation is NOT a static specifier", () => {
    const interpolated = "const M = `${base}/mod`;\nawait import(M);";

    expect(resolveIdentifierImports(interpolated)).toEqual([["M", null]]);
    expect(hasUnresolvedIdentifierImport(interpolated)).toBe(true);
  });

  test("a template binding with NO interpolation still resolves", () => {
    // The control for the test above: backticks alone do not make a specifier dynamic.
    expect(resolveIdentifierImports("const M = `@scope/pkg/mod`;\nawait import(M);")).toEqual([
      ["M", "@scope/pkg/mod"],
    ]);
  });

  // PR #3605 R2 NON-BLOCKING. Before this, the value truncated at the escaped quote.
  test("an escaped quote inside the literal does not terminate it", () => {
    const escaped = 'const M = "a\\"b/mod";\nawait import(M);';

    expect(resolveIdentifierImports(escaped)).toEqual([["M", 'a"b/mod']]);
  });

  test("a destructured binding does not bind to an unrelated literal nearby", () => {
    const destructured = `const { M } = foo;\nconst other = "x/y";\nawait import(M);`;

    expect(resolveIdentifierImports(destructured)).toEqual([["M", null]]);
  });

  test("an identifier with no literal binding invents no specifier, and IS reported", () => {
    // The specifier comes from somewhere this module cannot see. The bound must hold
    // in the direction that matters: emit nothing rather than a guess.
    const src = `import { M } from "./elsewhere";\nconst { X } = await import(M);`;

    expect(extractImportSpecifiers(src)).toEqual(["./elsewhere"]);
    expect(resolveIdentifierImports(src)).toEqual([["M", null]]);
    expect(hasUnresolvedIdentifierImport(src)).toBe(true);
  });

  // mt#5872: a source is masked only if it can hold an identifier import. These are the
  // shapes that check has to admit; each is a real call with something unusual in it.
  test.each([
    ["a newline before the identifier", "await import(\n  M\n);"],
    ["a block comment before the identifier", "await import(/* why */ M);"],
    ["a line comment before the identifier", "await import( // why\n  M\n);"],
  ])("finds the call with %s", (_name, call) => {
    expect(resolveIdentifierImports(`const M = "a/b";\n${call}`)).toEqual([["M", "a/b"]]);
  });

  test.each(["m", "$mod", "_mod"])("finds the call whose identifier is %s", (name) => {
    expect(resolveIdentifierImports(`const ${name} = "a/b";\nimport(${name});`)).toEqual([
      [name, "a/b"],
    ]);
  });

  test("finds an identifier call that follows a literal one", () => {
    const src = `await import("x/y");\nconst M = "a/b";\nawait import(M);`;

    expect(resolveIdentifierImports(src)).toEqual([["M", "a/b"]]);
  });

  // Masking walks every character of a file, and the answer is the same without it.
  test("only a source that can hold an identifier import is masked", () => {
    const masked: string[] = [];
    const mask = (src: string): string => {
      masked.push(src);
      return maskNonCode(src);
    };
    const identifierImport = `const M = "a/b";\nimport(M);`;

    expect(resolveIdentifierImports(`const x = 1;`, mask)).toEqual([]);
    expect(resolveIdentifierImports(`await import("x/y");`, mask)).toEqual([]);
    expect(masked).toEqual([]);

    expect(resolveIdentifierImports(identifierImport, mask)).toEqual([["M", "a/b"]]);
    expect(masked).toEqual([identifierImport]);
  });

  // The two false-POSITIVE cases. Both were real: the first draft flagged
  // `find-related-tests.test.ts` itself, because this file's own prose and fixtures
  // write the call form out. Documentation and example strings are not code.
  test("the call form inside a COMMENT is not a dynamic import", () => {
    const commented = `// explains the feature: await import(NOPE)\nconst real = 1;`;

    expect(resolveIdentifierImports(commented)).toEqual([]);
    expect(hasUnresolvedIdentifierImport(commented)).toBe(false);
  });

  test("the call form inside a BLOCK comment is not a dynamic import", () => {
    expect(hasUnresolvedIdentifierImport(`/* await import(NOPE) */\nconst real = 1;`)).toBe(false);
  });

  test("the call form inside a STRING literal is not a dynamic import", () => {
    // This is why the test names in this describe can once again say what they mean:
    // a fixture holding example source no longer flags the file that holds it.
    expect(hasUnresolvedIdentifierImport(`const sample = "await import(NOPE)";`)).toBe(false);
  });

  // PR #3605 R1 BLOCKING #1 — the regression this file exists to pin. Stripping `//`
  // from RAW text erases the rest of the line whenever a string contains one, taking a
  // real `import(M)` with it. That is a SILENT false negative: the file drops out of
  // conservative inclusion, which is precisely what SC3 forbids.
  test("a '//' inside a string does not erase the code after it", () => {
    const withUrl = `const url = "http://example.com"; const { X } = await import(M);`;

    expect(hasUnresolvedIdentifierImport(withUrl)).toBe(true);
    expect(resolveIdentifierImports(withUrl)).toEqual([["M", null]]);
  });

  test("a block-comment delimiter inside a string does not open a comment", () => {
    const withDelim = `const s = "a/*b*/c";\nawait import(M);`;

    expect(hasUnresolvedIdentifierImport(withDelim)).toBe(true);
  });

  // PR #3605 R1 NON-BLOCKING #3: a widening nobody can see is its own problem.
  test("conservative inclusion announces itself, naming the files and the cause", () => {
    const notice = formatConservativeInclusionNotice(
      new Set(["tests/b.test.ts", "tests/a.test.ts"])
    );

    expect(notice).toBe(
      "find-related-tests: conservatively including 2 test file(s) whose dynamic import " +
        "specifier could not be resolved: tests/a.test.ts, tests/b.test.ts"
    );
  });

  test("nothing is announced when there is nothing to announce", () => {
    expect(formatConservativeInclusionNotice(new Set())).toBeNull();
  });

  test("a computed specifier is reported unresolved rather than matched", () => {
    // `import(`${base}/x`)` is not an identifier at all — the matcher must not
    // half-match it into a bogus edge.
    const src = 'const base = "a";\nawait import(`${base}/x`);';

    expect(hasUnresolvedIdentifierImport(src)).toBe(false);
    expect(resolveIdentifierImports(src)).toEqual([]);
  });
});

describe("findRelatedTestFiles selects across an identifier-specifier import (mt#4945)", () => {
  // `control.test.ts` must NOT be selected, so a pass cannot come from over-selection.
  const files = {
    "src/subject.ts": `export const subject = 1;`,
    "tests/domain/dyn.test.ts": `const M = "../../src/subject";\ntest("x", async () => { await import(M); });`,
    "tests/domain/control.test.ts": `describe("unrelated", () => {});`,
  };

  test("a change to the subject selects the test that imports it via an identifier", () => {
    const related = findRelatedTestFiles(["src/subject.ts"], REPO, { fs: fakeFs(files) });

    expect(related).toContain("tests/domain/dyn.test.ts");
    expect(related).not.toContain("tests/domain/control.test.ts");
  });

  test("SC3: a test with an UNRESOLVABLE identifier import joins every selection", () => {
    // The edge exists and the selector cannot see it, which is not the same as there
    // being no edge — so the test is included conservatively rather than dropped.
    // `orphan.md` is deliberately unrelated to it.
    const withUnresolvable = {
      ...files,
      "docs/orphan.md": "# nobody reads me",
      "tests/domain/opaque.test.ts": `import { M } from "./elsewhere";\ntest("x", async () => { await import(M); });`,
    };

    const related = findRelatedTestFiles(["docs/orphan.md"], REPO, {
      fs: fakeFs(withUnresolvable),
    });

    expect(related).toContain("tests/domain/opaque.test.ts");
    // The bound: conservative inclusion is for the UNRESOLVABLE case only. A test whose
    // identifier import DID resolve is selected by its edge or not at all.
    expect(related).not.toContain("tests/domain/dyn.test.ts");
  });
});

describe("findRelatedTestFiles reads the tree once (mt#5872)", () => {
  test("no file is read and no directory listed twice in one selection", () => {
    const subjectTest = "src/subject.test.ts";
    const files = {
      "src/subject.ts": `export const subject = 1;`,
      [subjectTest]: `import { subject } from "./subject";`,
    };
    const inner = fakeFs(files);
    const asked: string[] = [];
    const counting: FsLike = {
      ...inner,
      readFileSync: (p) => {
        asked.push(`read ${p}`);
        return inner.readFileSync(p);
      },
      readdirSync: (p) => {
        asked.push(`list ${p}`);
        return inner.readdirSync(p);
      },
    };

    // A source change, so that both graphs are built.
    const related = findRelatedTestFiles(["src/subject.ts"], REPO, { fs: counting });

    expect(related).toEqual([subjectTest]);
    expect(asked).toContain(`read ${join(REPO, subjectTest)}`);
    expect(asked).toEqual([...new Set(asked)]);
  });
});

// SC2/SC3 over the REAL repository, not a fixture.
//
// The fixtures above prove the mechanism; they cannot prove it fires for the two pairs
// this task exists for, because a fixture asserts against paths the fixture itself
// invented. SC2 asks for "a test over the selector, not manual observation" — a CLI run
// I read once is exactly the manual observation it rules out, and it would not fail if
// someone rewrote a path idiom later.
//
// This is also the pair that caught the second idiom: with only repo-relative literals
// resolved, `create-task/SKILL.md` selected the halt-citation test and NOT the manifest
// test, and a fixture-only suite stayed green through that.

describe("real-corpus selection (mt#4224 SC2/SC3)", () => {
  test("editing the create-task skill selects its append-only manifest test", () => {
    const related = findRelatedTestFiles([".minsky/skills/create-task/SKILL.md"], REPOSITORY.root);

    expect(related).toContain("tests/domain/create-task-claim-steps.test.ts");
  });

  test("editing key-workflows.mdc selects the halt-citation drift test", () => {
    const related = findRelatedTestFiles([REAL_RULE], REPOSITORY.root, { fs: REPOSITORY.fs });

    expect(related).toContain("tests/domain/plan-task-halt-citation.test.ts");
  });
});

// mt#4508: the DIRECTORY-CENSUS edge.
//
// The three edges above all key on an individual FILE. A census test asserts over a
// directory's whole membership, so it is related to a module it has never heard of —
// which is exactly the module a new-hook-module commit adds. Measured before this edge:
// `find-related-tests .minsky/hooks/zz-scratch-probe.ts` returned EMPTY, so the
// pre-commit gate had nothing to run and the first signal was full CI.

const CENSUS_DIR = ".minsky/hooks";
const CENSUS_TEST = `${CENSUS_DIR}/hook-module-inventory.test.ts`;

describe("censusTestsFor (mt#4508)", () => {
  test("matches a path under a censused directory", () => {
    expect(censusTestsFor(`${CENSUS_DIR}/new-guard.ts`)).toContain(CENSUS_TEST);
  });

  test("matches on a SEGMENT boundary, not a name prefix", () => {
    // `.minsky/hooks-archive/` shares a prefix with `.minsky/hooks` but is a different
    // tree; a bare startsWith on the undelimited name would wrongly claim it.
    expect(censusTestsFor(".minsky/hooks-archive/old-guard.ts")).toEqual([]);
    // The directory itself is not a file under it either.
    expect(censusTestsFor(CENSUS_DIR)).toEqual([]);
  });

  test("a path under no censused directory owes nothing", () => {
    expect(censusTestsFor("src/cockpit/web/main.tsx")).toEqual([]);
    expect(censusTestsFor("packages/domain/src/rules/enforcement-mapping.ts")).toEqual([]);
  });

  // PR #3289 R1: membership is the census's OWN predicate, not "sits under the directory".
  // `hook-module-inventory.test.ts` enumerates
  // `readdirSync(HOOKS_DIR).filter(f => f.endsWith(".ts") && !f.endsWith(".test.ts"))`,
  // so each kind below is outside the population and must not pull the census tests in.
  test("a TEST file under the directory is not in the census population", () => {
    expect(censusTestsFor(`${CENSUS_DIR}/some-guard.test.ts`)).toEqual([]);
    expect(censusTestsFor(`${CENSUS_DIR}/some-widget.test.tsx`)).toEqual([]);
  });

  test("a NESTED path is not in it either — that readdirSync is non-recursive", () => {
    expect(censusTestsFor(`${CENSUS_DIR}/fixtures/replay-prs.json`)).toEqual([]);
    expect(censusTestsFor(`${CENSUS_DIR}/fixtures/nested-module.ts`)).toEqual([]);
  });

  test("a non-`.ts` direct child is not in it — including .tsx (PR #3289 R2)", () => {
    expect(censusTestsFor(`${CENSUS_DIR}/notes.md`)).toEqual([]);
    expect(censusTestsFor(`${CENSUS_DIR}/data.json`)).toEqual([]);
    // `.tsx` is the one an over-general `/\.tsx?$/` would wrongly admit. The census filters
    // `.ts`-exact, and a hook is a node process rather than a component.
    expect(censusTestsFor(`${CENSUS_DIR}/some-widget.tsx`)).toEqual([]);
  });

  test("a non-test .ts direct child IS in it — the exclusions above are not over-broad", () => {
    expect(censusTestsFor(`${CENSUS_DIR}/interceptor-descriptions.ts`)).toContain(CENSUS_TEST);
  });
});

describe("findRelatedTestFiles census edge (mt#4508)", () => {
  // `unrelated.test.ts` is the control: it lives in the same fixture and must NOT be
  // selected, so a passing assertion cannot come from over-selection.
  const files = {
    [CENSUS_TEST]: `readdirSync(dirname(fileURLToPath(import.meta.url)))`,
    [`${CENSUS_DIR}/interceptor-coordinates.test.ts`]: `import { X } from "./interceptor-descriptions";`,
    [`${CENSUS_DIR}/unrelated.test.ts`]: `describe("unrelated", () => {});`,
    [`${CENSUS_DIR}/new-guard.ts`]: `export function decide() {}`,
  };

  test("an ADDED module with no registry entries selects the census tests", () => {
    // The headline case. The module is new, so nothing imports it, no sibling test
    // exists, and no test names it as a literal — every pre-existing edge returns
    // nothing, which is why this selected zero tests before the census edge.
    const related = findRelatedTestFiles([`${CENSUS_DIR}/new-guard.ts`], REPO, {
      fs: fakeFs(files),
    });

    expect(related).toContain(CENSUS_TEST);
    expect(related).toContain(`${CENSUS_DIR}/interceptor-coordinates.test.ts`);
    expect(related).not.toContain(`${CENSUS_DIR}/unrelated.test.ts`);
  });

  test("a declared census test that does not exist creates no edge", () => {
    // The existence check is the bound here, as it is for the data-read edge: a renamed
    // or deleted census test must drop out rather than become a path bun cannot run.
    const withoutCensus = { ...files };
    delete (withoutCensus as Record<string, string>)[CENSUS_TEST];

    const related = findRelatedTestFiles([`${CENSUS_DIR}/new-guard.ts`], REPO, {
      fs: fakeFs(withoutCensus),
    });

    expect(related).not.toContain(CENSUS_TEST);
  });

  test("editing a hook's OWN test selects itself but not the census tests (PR #3289 R1)", () => {
    // End-to-end form of the membership rule. `unrelated.test.ts` must still be selected by
    // the sibling heuristic — asserting a NON-empty result is what makes the census-test
    // absence a real negative rather than the vacuous one an ignored path would give.
    const related = findRelatedTestFiles([`${CENSUS_DIR}/unrelated.test.ts`], REPO, {
      fs: fakeFs(files),
    });

    expect(related).toContain(`${CENSUS_DIR}/unrelated.test.ts`);
    expect(related).not.toContain(CENSUS_TEST);
  });

  test("a change outside the censused directory selects no census test", () => {
    const withOutsider = { ...files, "scripts/thing.ts": `export const x = 1;` };

    const related = findRelatedTestFiles(["scripts/thing.ts"], REPO, {
      fs: fakeFs(withOutsider),
    });

    expect(related).not.toContain(CENSUS_TEST);
  });
});

// SC3/AT2/AT3 over the REAL repository. Same rationale as the mt#4224 block above: a
// fixture asserts against paths the fixture invented, so it cannot show that the edge
// fires for the two tests this task exists for.
describe("real-corpus census selection (mt#4508 SC3)", () => {
  // AT2 below is also what keeps the DECLARATION honest, and no separate existence
  // assertion is needed (nor allowed — `no-real-fs-in-tests` forbids a direct
  // `existsSync` here). The edge is existence-gated, so a census test that had been
  // renamed would silently drop out of the selection and AT2 would fail naming it.
  // Asserting through the selector is the stronger check anyway: it exercises the edge
  // end-to-end rather than the file's mere presence.
  test("AT2: a real hook module selects both census tests", () => {
    const related = findRelatedTestFiles([`${CENSUS_DIR}/registry.ts`], REPOSITORY.root, {
      fs: REPOSITORY.fs,
    });

    expect(related).toContain(`${CENSUS_DIR}/hook-module-inventory.test.ts`);
    expect(related).toContain(`${CENSUS_DIR}/interceptor-coordinates.test.ts`);
  });

  test("AT3: a non-hook path selects neither — the widening is scoped", () => {
    // Asserting on a path whose result is NON-empty: the sibling test proves the
    // selector actually ran, so "no census tests" is a real negative rather than the
    // vacuous one an unresolvable path would produce (mem#704).
    const related = findRelatedTestFiles(
      ["packages/domain/src/rules/enforcement-mapping.ts"],
      REPOSITORY.root,
      { fs: REPOSITORY.fs }
    );

    expect(related).toContain("packages/domain/src/rules/enforcement-mapping.test.ts");
    expect(related).not.toContain(`${CENSUS_DIR}/hook-module-inventory.test.ts`);
    expect(related).not.toContain(`${CENSUS_DIR}/interceptor-coordinates.test.ts`);
  });
});
