// The tests of test_golang.py whose subject is golang.py, with the same fixtures and assertions,
// run against the port. docs/architecture/evals/golang.md lists the others and where they move.
// The tests that need a Go toolchain run only with PARITY_LIVE=1. The captured output is go1.27's.
import { describe, expect, test } from "bun:test";
import { refusalOf, resolveMadeUp, treeOf } from "../parity/agent/profile/inputs";
import { inTree, type Ran } from "../parity/harness/commands";
import { liveTest } from "../parity/harness/live";
import {
  control,
  ENV,
  executed,
  failing,
  FILE_ROOTS,
  RESULT,
  syntaxCheck,
  TEST_FILE,
  testCommand,
  toolchain,
  TOOLCHAINS as GO_TOOLCHAINS,
  vetCommand,
} from "./golang";
import { type Profile, under } from "./profile";
import { DEV_MEMORY_MB, PUBLIC_TEST, TOOLCHAINS } from "./toolchains";

const HEX = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const FLIPT = `instance_flipt-io__flipt-${HEX}`;
const NAVIDROME = `instance_navidrome__navidrome-${HEX}`;
const BAD_TEST = "internal/bad/bad_test.go";
const BROKEN_TEST = "internal/broken/broken_test.go";
const GOOD = "internal/good/good.go";
const GOOD_TEST = "internal/good/good_test.go";
const CONFIG_TEST = "internal/config/config_test.go";
const CONFIG = "internal/config/config.go";

const MIXED = `=== RUN   TestAdd
=== RUN   TestAdd/one
=== RUN   TestAdd/two
--- PASS: TestAdd (0.00s)
    --- PASS: TestAdd/one (0.00s)
    --- PASS: TestAdd/two (0.00s)
=== RUN   TestSkip
    good_test.go:8: later
--- SKIP: TestSkip (0.00s)
PASS
ok  \texample.com/fix/internal/good\t0.091s
# example.com/fix/internal/broken [example.com/fix/internal/broken.test]
internal/broken/broken_test.go:3:31: undefined: G
=== RUN   TestSub
    bad_test.go:3: wrong
--- FAIL: TestSub (0.00s)
=== RUN   TestOK
--- PASS: TestOK (0.00s)
FAIL
FAIL\texample.com/fix/internal/bad\t0.091s
FAIL\texample.com/fix/internal/broken [build failed]
FAIL
`;
const BUILD_FAILED = `# example.com/fix/internal/broken [example.com/fix/internal/broken.test]
internal/broken/broken_test.go:3:31: undefined: G
FAIL\texample.com/fix/internal/broken [build failed]
FAIL
`;
const NO_TESTS = "?   \texample.com/fix/internal/empty\t[no test files]\n";
const PUBLIC = [BAD_TEST, BROKEN_TEST, GOOD_TEST];

const FILES: Record<string, string> = {
  "go.mod": "module example.com/fix\n\ngo 1.21\n",
  [GOOD]: "package good\n\nfunc Add(a, b int) int { return a + b }\n",
  [GOOD_TEST]:
    'package good\n\nimport "testing"\n\nfunc TestAdd(t *testing.T) {\n' +
    '\tfor _, c := range []struct{ n string; a, b, w int }{{"one", 1, 1, 2}, {"two", 2, 2, 4}} {\n' +
    '\t\tt.Run(c.n, func(t *testing.T) { if Add(c.a, c.b) != c.w { t.Fatal("x") } })\n\t}\n}\n\n' +
    'func TestSkip(t *testing.T) { t.Skip("later") }\n',
  "internal/bad/bad.go": "package bad\n\nfunc Sub(a, b int) int { return a + b }\n",
  [BAD_TEST]:
    'package bad\n\nimport "testing"\n\nfunc TestSub(t *testing.T) { if Sub(3, 1) != 2 { t.Fatal("wrong") } }\n' +
    "func TestOK(t *testing.T) {}\n",
  "internal/broken/broken.go": "package broken\n\nfunc F() int { return 1 }\n",
  [BROKEN_TEST]:
    'package broken\n\nimport "testing"\n\nfunc TestF(t *testing.T) { if G() != 1 { t.Fatal() } }\n',
  "internal/empty/empty.go": "package empty\n",
};

describe("ParserTests", () => {
  test("counts every result line including subtests", () => {
    expect(executed(MIXED)).toBe(6n);
    expect(RESULT.findallGroups(MIXED).map(([status]) => status)).toEqual([
      "PASS",
      "PASS",
      "PASS",
      "SKIP",
      "FAIL",
      "PASS",
    ]);
  });

  test("a build failure or an empty package executes nothing", () => {
    expect(executed(BUILD_FAILED)).toBe(0n);
    expect(executed(NO_TESTS)).toBe(0n);
  });

  test("output without a package summary is unreadable", () => {
    expect(executed("panic: runtime error\n")).toBeNull();
    expect(failing(PUBLIC, "sh: go: not found\n")).toBeNull();
  });

  test("failing packages map to their public test files", () => {
    expect(failing(PUBLIC, MIXED)).toEqual([BAD_TEST, BROKEN_TEST]);
    expect(failing(PUBLIC, NO_TESTS)).toEqual([]);
    // A failing package holding no public test is reported by import path rather than dropped.
    expect(failing([GOOD_TEST], BUILD_FAILED)).toEqual(["example.com/fix/internal/broken"]);
  });

  test("the more specific directory wins", () => {
    const out = "FAIL\tgo.example/x/internal/config\t0.1s\n";
    const specific = "internal/config/b_test.go";
    expect(failing(["config/a_test.go", specific], out)).toEqual([specific]);
  });
});

describe("RealToolchainTests", () => {
  type Command = (argv: readonly string[]) => Ran;

  /** The commands the profiles run, on a real Go toolchain and a fixture module, offline. */
  function withModule(changed: Record<string, string>, use: (command: Command) => void) {
    return async () => {
      if (!Bun.which("go") || !Bun.which("gofmt"))
        throw new Error("this needs go and gofmt on PATH");
      const env = {
        ...ENV,
        GOFLAGS: `${ENV.GOFLAGS} -modcacherw`,
        GOCACHE: `${process.env.TMPDIR ?? "/tmp"}/parity-go-build`,
      };
      inTree(treeOf(...Object.entries({ ...FILES, ...changed })), env, use);
    };
  }

  liveTest(
    "go test runs each file's package once",
    withModule({}, (command) => {
      const all = command([...testCommand(), ...PUBLIC, GOOD_TEST]);
      expect(all.code).toBe(1);
      expect(executed(all.out)).toBe(6n);
      expect(all.out.split("ok  \texample.com/fix/internal/good")).toHaveLength(2);
      expect(failing(PUBLIC, all.out)).toEqual([BAD_TEST, BROKEN_TEST]);
      const one = command([...testCommand(), GOOD_TEST]);
      expect([one.code, executed(one.out), failing(PUBLIC, one.out)]).toEqual([0, 4n, []]);
    })
  );

  liveTest(
    "tags reach the compiler",
    withModule(
      {
        "internal/good/tagged_test.go":
          '//go:build netgo\n\npackage good\n\nimport "testing"\n\nfunc TestTagged(t *testing.T) {}\n',
      },
      (command) => {
        expect(executed(command([...testCommand(), GOOD_TEST]).out)).toBe(4n);
        expect(executed(command([...testCommand(["netgo"]), GOOD_TEST]).out)).toBe(5n);
      }
    )
  );

  liveTest(
    "vet passes the package of a sound source file",
    withModule({}, (command) => expect(command([...vetCommand(), GOOD]).code).toBe(0))
  );

  liveTest(
    "vet type-checks the package of a source file",
    withModule(
      { [GOOD]: "package good\n\nfunc Add(a, b int) int { return a + c }\n" },
      (command) => {
        const { code, out } = command([...vetCommand(), GOOD]);
        expect(code).not.toBe(0);
        expect(out).toContain("undefined: c");
      }
    )
  );

  const [CONTROL_FILE = "", CONTROL_TEXT = "", CONTROL_ERROR = ""] = control("internal");

  liveTest(
    "the check passes the sound module",
    withModule({}, (command) =>
      expect(command(syntaxCheck(["internal"]))).toEqual({ code: 0, out: "" })
    )
  );

  liveTest(
    "a syntax error surfaces",
    withModule({ [CONTROL_FILE]: CONTROL_TEXT }, (command) => {
      const { code, out } = command(syntaxCheck(["internal"]));
      expect(code).toBe(2);
      expect(out).toContain(CONTROL_ERROR);
      expect(out).toContain("preflight_control.go");
    })
  );

  liveTest(
    "unformatted valid code is not a diagnostic",
    withModule({ [GOOD]: "package good\nfunc Add(a,b int) int {return a+b}\n" }, (command) =>
      expect(command(syntaxCheck(["internal"]))).toEqual({ code: 0, out: "" })
    )
  );

  liveTest(
    "offline module lookup fails instead of fetching",
    withModule(
      { "internal/good/dep.go": 'package good\n\nimport _ "example.org/not/cached"\n' },
      (command) => {
        const { code, out } = command([...testCommand(), GOOD_TEST]);
        expect(code).not.toBe(0);
        expect(executed(out)).toBe(0n);
      }
    )
  );
});

describe("ProfileTests", () => {
  const GOLD = [CONFIG, "go.mod", "go.sum", "config/flipt.schema.cue"];
  const TESTS = [
    CONFIG_TEST,
    "build/testing/integration/api/api.go",
    "internal/config/testdata/marshal/default.yml",
  ];
  const HIDDEN = ["internal/metrics/metrics_test.go"];

  function flipt(changed: { gold?: string[]; tests?: string[]; hidden?: string[] } = {}): Profile {
    return resolveMadeUp({ task: FLIPT, gold: GOLD, tests: TESTS, hidden: HIDDEN, ...changed });
  }

  test("public tests are existing go test files only", () => {
    const profile = flipt();
    expect(profile.public_tests).toEqual([CONFIG_TEST]);
    expect(profile.hidden_tests).toEqual(HIDDEN);
    expect([profile.language, profile.runner]).toEqual(["go", "gotest"]);
  });

  test("module files are exact roots", () => {
    const profile = flipt();
    expect(under("go.mod", profile.editable)).toBe(true);
    for (const path of ["go.mod.bak", "go.modx/a.go", "vendor/go.mod", "go.sum/x"]) {
      expect(under(path, profile.roots)).toBe(false);
    }
    expect(() => toolchain(["a"], ["Makefile"], { controlDir: "a" })).toThrow(
      /Not a known repository-root file/
    );
  });

  test("rejections carry reasons", () => {
    const cases: [Parameters<typeof flipt>[0], RegExp][] = [
      [{ gold: ["internal/a.go", "ui/src/app.tsx"] }, /outside the editable roots/],
      [
        { gold: ["internal/a.go", "internal/cue/fixtures/valid.yaml"] },
        /a submission cannot carry/,
      ],
      [{ gold: ["internal/a.go", "internal/a_test.go"] }, /a submission cannot carry/],
      [{ tests: ["docs/a_test.go"], hidden: [] }, /outside the synced roots/],
      [
        { tests: ["internal/testdata/x.yml"], hidden: ["internal/a_test.go"] },
        /No public test file/,
      ],
    ];
    for (const [changed, reason] of cases) {
      expect(refusalOf(() => flipt(changed))).toMatch(reason);
    }
  });

  test("fixtures under testdata are production edits", () => {
    const gold = [CONFIG, "internal/config/testdata/tracing/otlp.yml"];
    expect(flipt({ gold }).public_tests).toEqual([CONFIG_TEST]);
  });

  test("navidrome helpers are synced but not editable", () => {
    const profile = resolveMadeUp({
      task: NAVIDROME,
      gold: ["core/artwork/artwork.go", "resources/i18n/pt.json", "ui/src/user/UserEdit.js"],
      tests: ["core/artwork/artwork_test.go", "tests/mock_mediafile_repo.go"],
    });
    expect(profile.test[2]).toContain("-tags netgo");
    expect(profile.roots).toContain("tests");
    expect(profile.editable).not.toContain("tests");
    const outside = {
      task: NAVIDROME,
      gold: ["core/a.go", "resources/images/a.png"],
      tests: ["core/a_test.go"],
    };
    expect(refusalOf(() => resolveMadeUp(outside))).toMatch(/outside the editable roots/);
  });

  test("every go profile is complete and narrow", () => {
    for (const [repo, tool] of GO_TOOLCHAINS) {
      expect(TOOLCHAINS.get(repo)).toEqual(tool);
      expect(DEV_MEMORY_MB.has(repo)).toBe(true);
      expect(PUBLIC_TEST.get(repo)).toBe(TEST_FILE);
      const { roots, editable, assets = [] } = tool;
      expect(editable.filter((root) => !roots.includes(root))).toEqual([]);
      expect(assets.filter((root) => roots.includes(root))).toEqual([]);
      expect(under(tool.control[0] ?? "", roots)).toBe(true);
      expect(tool.env.GOPROXY).toBe("off");
      for (const root of [...roots, ...assets]) {
        expect(root).not.toContain("..");
        expect(root.startsWith("/")).toBe(false);
        expect(root).not.toContain("*");
      }
    }
    expect(FILE_ROOTS.has("go.mod")).toBe(true);
  });
});
