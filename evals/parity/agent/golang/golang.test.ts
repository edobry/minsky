// agent/golang.py against the port. Where these inputs are aimed:
//   - a result line may be indented and ends in `(...)`; `.` stops at `\n` only, so a `\r` or a
//     U+2028 in a test's name does not end the line
//   - a package summary has a space or a tab after `ok`, `FAIL` or `?`; `FAIL` alone is none
//   - a failing package goes to the longest public directory its path ends in, and is reported
//     by itself when it ends in none; `internal/b` is no end of `x/notinternal/b`
//   - the length of a directory is counted in characters, not in UTF-16 units
//   - `check_files` takes an empty list, and a name with a letter outside ASCII or a last `\n`
// The constants and the four toolchains are compared in ../profile/constants.test.ts.
import * as fc from "fast-check";
import * as golang from "../../../agent/golang";
import { args, pyText } from "../../harness/arbitraries";
import { parity, parityModule } from "../../harness/suite";
import { PyDict, type PyValue } from "../../py/values";
import { texts, toolchainValue } from "../profile/values";

const SOURCE = "agent/golang.py";

function target(fn: string) {
  return { module: "agent.golang", fn };
}

const TAGS = fc.array(fc.constantFrom("netgo", "integration", "a b", "é"), { maxLength: 3 });
const DOUBLED = (command: string[]) => command.map((part) => part.replaceAll("\\n", "\\\\n"));

for (const [fn, port] of [
  ["test_command", golang.testCommand],
  ["vet_command", golang.vetCommand],
] as const) {
  parity({
    name: `golang.${fn}`,
    target: target(fn),
    source: SOURCE,
    port: ([tags]) => port(tags === undefined ? undefined : texts(tags)),
    inputs: fc.oneof(args(TAGS), fc.constant<PyValue[]>([])),
    recorded: 20,
    examples: [[], [[]], [["netgo"]], [["a", "b"]]],
    mutants: {
      "doubles the backslash": ([tags]) => DOUBLED(port(texts(tags ?? []))),
      "separates tags with a space": ([tags]) =>
        port(texts(tags ?? []).length > 1 ? [texts(tags ?? []).join(" ")] : texts(tags ?? [])),
    },
  });
}

parity({
  name: "golang.syntax_check",
  target: target("syntax_check"),
  source: SOURCE,
  port: ([dirs]) => golang.syntaxCheck(texts(dirs ?? [])),
  inputs: args(fc.array(pyText(), { maxLength: 4 })),
  recorded: 20,
  examples: [[[]], [["internal", "cmd"]]],
  mutants: {
    "shows the list of unformatted files": ([dirs]) =>
      golang.syntaxCheck(texts(dirs ?? [])).map((part) => part.replace(" >/dev/null", "")),
  },
});

parity({
  name: "golang.control",
  target: target("control"),
  source: SOURCE,
  port: ([directory]) => golang.control(String(directory)),
  inputs: args(pyText()),
  recorded: 20,
  examples: [["internal"], [""]],
  mutants: {
    "leaves out the last line end": ([directory]) =>
      golang.control(String(directory)).map((part) => part.trimEnd()),
  },
});

const LINES = [
  ...["--- PASS: TestA (0.00s)", "    --- FAIL: TestA/b c (0.01s)", "\t--- SKIP: T (0.00s)"],
  ...["--- ERROR: T (x) (y)", "--- PASS: TestA", "--- PASS:TestA (0.00s)", "x--- PASS: T (0.00s)"],
  ...[
    "--- PASS: Test\rB (0.00s)",
    "--- PASS: Test\u2028B (0.00s)",
    "--- PASS: T (0.00s) ",
    "=== RUN T",
  ],
  ...["ok  \tx.y/internal/good\t0.1s", "FAIL\tx.y/internal/bad\t0.1s", "FAIL", "FAIL ", "FAIL\t"],
  ...["FAIL\tx.y/internal/broken [build failed]", "?   \tx.y/empty\t[no test files]", "ok"],
  ...[
    "FAIL\tx.y/notinternal/bad\t0.1s",
    "FAIL\tx.y/config\t0.1s",
    "FAIL\tx.y/internal/config\t0.1s",
  ],
  ...[
    "FAIL\tx.y/😀😀\t0.1s",
    "FAIL\tx.y/a/😀😀\t0.1s",
    " ok  \tx.y/z\t0.1s",
    "FAIL\tinternal/bad",
    "",
  ],
];

function output(): fc.Arbitrary<string> {
  return fc
    .array(
      fc.tuple(fc.constantFrom(...LINES), fc.constantFrom("\n", "\n", "\n", "\r\n", "\r", "")),
      {
        maxLength: 7,
      }
    )
    .map((lines) => lines.map((parts) => parts.join("")).join(""));
}

const MIXED = `=== RUN   TestAdd
--- PASS: TestAdd (0.00s)
    --- PASS: TestAdd/one (0.00s)
--- SKIP: TestSkip (0.00s)
PASS
ok  \texample.com/fix/internal/good\t0.091s
--- FAIL: TestSub (0.00s)
FAIL
FAIL\texample.com/fix/internal/bad\t0.091s
FAIL\texample.com/fix/internal/broken [build failed]
FAIL
`;

parity({
  name: "golang.executed",
  target: target("executed"),
  source: SOURCE,
  port: ([out]) => golang.executed(String(out)),
  inputs: args(output()),
  examples: [
    [""],
    [MIXED],
    ["panic: runtime error\n"],
    ["--- PASS: TestA (0.00s)\n"],
    ["FAIL\n"],
    ["?   \tx.y/empty\t[no test files]\n"],
    ["--- PASS: Test\rB (0.00s)\nok \tx\n"],
    ["--- PASS: A (0.00s)\n--- PASS:\n\nB (0.00s)\nok \tx\n"],
  ],
  mutants: {
    "counts no subtest": ([out]) => golang.executed(String(out).replaceAll(/^\s+--- .*$/gmu, "")),
    "counts zero without a summary": ([out]) => golang.executed(String(out)) ?? 0n,
    "ends a line at a carriage return": ([out]) =>
      golang.executed(String(out).replaceAll("\r", "\n")),
  },
});

const BAD_TEST = "internal/bad/a_test.go";
const PUBLIC = [
  ...[BAD_TEST, "internal/bad/b_test.go", "internal/broken/a_test.go"],
  ...["config/a_test.go", "internal/config/b_test.go", "top_test.go", "/a_test.go"],
  ...["😀😀/a_test.go", "a/😀😀/a_test.go", "bad/c_test.go", "abc/d_test.go"],
];

parity({
  name: "golang.failing",
  target: target("failing"),
  source: SOURCE,
  port: ([tests, out]) => golang.failing(texts(tests ?? []), String(out)),
  inputs: args(fc.subarray(PUBLIC), output()),
  recorded: 150,
  examples: [
    [[BAD_TEST, "internal/broken/a_test.go", "internal/good/a_test.go"], MIXED],
    [[BAD_TEST], "sh: go: not found\n"],
    [[BAD_TEST], "ok  \tx.y/internal/bad\t0.1s\n"],
    [["internal/good/a_test.go"], MIXED],
    [
      ["config/a_test.go", "internal/config/b_test.go"],
      "FAIL\tgo.example/x/internal/config\t0.1s\n",
    ],
    [["bad/a_test.go"], "FAIL\tx.y/notbad\t0.1s\n"],
    [["top_test.go", "/a_test.go"], "FAIL\tx.y/\t0.1s\n"],
    [["b/x_test.go", "b/a_test.go"], "FAIL\tx/b\t1s\nFAIL\ty\t1s\n"],
    [[], "FAIL\ty\t1s\nFAIL\tx\t1s\nFAIL\ty\t1s\n"],
  ],
  mutants: {
    "takes the first directory that fits": ([tests, out]) =>
      golang.failing(
        texts(tests ?? []).filter((test) => test.split("/").length < 3),
        String(out)
      ),
    "drops a failing package without a public test": ([tests, out]) =>
      golang.failing(texts(tests ?? []), String(out))?.filter((it) => it.endsWith(".go")) ?? null,
    "matches the end of a directory's name": ([tests, out]) =>
      golang.failing(
        texts(tests ?? []),
        String(out).replaceAll("notinternal/", "x/internal/").replaceAll("notbad", "x/bad")
      ),
  },
});

const FILES = [
  ...["core/a_test.go", "core/a.go", "tests/b_test.go", "docs/a_test.go", "core/a b_test.go"],
  ...[
    "core/é_test.go",
    "core/a_test.go\n",
    "a_test.go",
    "core//a_test.go",
    "core/a.txt",
    "corex/a.go",
  ],
  ...["core/\u088f_test.go", "ui/a.go", "core/_test.go"],
];

parity({
  name: "golang.check_files",
  target: target("check_files"),
  source: SOURCE,
  messages: true,
  port: ([op, files, roots, editable]) => {
    golang.checkFiles(String(op), texts(files ?? []), texts(roots ?? []), texts(editable ?? []));
    return null;
  },
  inputs: args(
    fc.constantFrom("test", "test", "lint", "lint", "check"),
    fc.array(fc.constantFrom(...FILES), { maxLength: 3 }),
    fc.subarray(["core", "tests", "ui"]),
    fc.subarray(["core", "ui"])
  ),
  recorded: 150,
  examples: [
    ["test", ["core/a_test.go"], ["core", "tests"], ["core"]],
    ["test", ["core/a.go"], ["core", "tests"], ["core"]],
    ["test", ["core/a_test.go", "docs/a_test.go"], ["core"], ["core"]],
    ["test", ["core/é_test.go"], ["core"], []],
    ["test", ["core/a_test.go\n"], ["core"], []],
    ["test", ["corex/a_test.go"], ["core"], []],
    ["lint", ["core/a.go"], ["core"], ["core"]],
    ["lint", ["core/a_test.go"], ["core"], ["core"]],
    ["lint", ["tests/a.go"], ["core", "tests"], ["core"]],
    ["check", ["core/a.go"], ["core"], ["core"]],
    ["test", [], ["core"], ["core"]],
  ],
  mutants: {
    "refuses an empty list": ([op, files, roots, editable]) => {
      const [names, all] = [texts(files ?? []), texts(roots ?? [])];
      const given = names.length > 0 ? names : ["none"];
      golang.checkFiles(String(op), given, all, texts(editable ?? []));
      return null;
    },
    "lints test files": ([op, files, roots, editable]) => {
      const names = texts(files ?? []);
      const given = op === "lint" ? names.map((it) => it.replace("_test.go", ".go")) : names;
      golang.checkFiles(String(op), given, texts(roots ?? []), texts(editable ?? []));
      return null;
    },
  },
});

/** `toolchain(...)`: two lists by position and the rest by name. */
function madeToolchain([goRoots, files]: PyValue[], named: Record<string, PyValue>): PyValue {
  const { editable = null, assets = [], tags = [], control_dir: controlDir = null } = named;
  return toolchainValue(
    golang.toolchain(texts(goRoots ?? []), texts(files ?? []), {
      editable: editable === null ? null : texts(editable),
      assets: texts(assets),
      tags: texts(tags),
      controlDir: String(controlDir),
    })
  );
}

const ROOT_FILES = fc.subarray(["go.mod", "go.sum", "go.work.sum", "Makefile", "it's.go"]);
const FOLDERS = fc.subarray(["core", "db", "tests"]);

const TOOLCHAIN_OPTIONS: Record<string, Record<string, PyValue>> = {
  "golang.toolchain": { control_dir: "core" },
  "golang.toolchain.options": {
    editable: ["core"],
    assets: ["ui/src"],
    tags: ["netgo"],
    control_dir: "db",
  },
};

for (const [name, kwargs] of Object.entries(TOOLCHAIN_OPTIONS)) {
  parity({
    name,
    target: target("toolchain"),
    source: SOURCE,
    messages: true,
    port: madeToolchain,
    kwargs,
    inputs: args(FOLDERS, ROOT_FILES),
    recorded: 30,
    examples: [
      [["core", "db"], ["go.mod"]],
      [[], []],
      [["core"], ["go.mod", "Makefile", "it's.go"]],
    ],
    mutants: {
      "takes any root file": ([goRoots, files], named) =>
        madeToolchain(
          [goRoots ?? [], texts(files ?? []).filter((file) => golang.FILE_ROOTS.has(file))],
          named
        ),
      "cannot edit the module files": ([goRoots, files], named) => {
        const made = madeToolchain([goRoots ?? [], files ?? []], named);
        if (!(made instanceof PyDict)) return made;
        const editable = texts(made.get("editable"));
        made.set(
          "editable",
          editable.filter((it) => !golang.FILE_ROOTS.has(it))
        );
        return made;
      },
    },
  });
}

parityModule({ source: SOURCE });
