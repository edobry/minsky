// The parts of agent/profile.py that read no file, against the port. Where these inputs are aimed:
//   - a patch is cut where a line starts with `diff --git `, and the text before the first one is
//     a piece of its own; a file is new by its mode line or by its `/dev/null` line, and is named
//     after the part behind ` b/`; a carriage return does not start a line
//   - the repository in a task's name is the shortest text before a dash and ten hex digits, so
//     it may hold dashes and never two in a row
//   - `under` takes a module file by its exact path only when it is listed as a root
//   - `SUBMISSION_EXCLUDED` goes by names of folders in any case, `İ` and `ı` included, and its
//     `$` also matches before a last line end
//   - a repository named like a property of a JavaScript object is no known repository
import { dirname, relative } from "node:path";
import * as fc from "fast-check";
import * as profile from "../../../agent/profile";
import { DEV_MEMORY_MB, PUBLIC_TEST, pyCompileRoots } from "../../../agent/toolchains";
import { args, pyStr, pyText } from "../../harness/arbitraries";
import { parity } from "../../harness/suite";
import { pyRegex } from "../../py/regex";
import { PyTuple, type PyValue } from "../../py/values";
import { fileDiff, HEX, NAMES_WITH_SPACE_AND_QUOTE, REPOSITORIES, taskOf } from "./inputs";
import { texts } from "./values";

const SOURCE = "agent/profile.py";
const ADAPTER = "parity/profile_adapter.py";
const ADAPTER_MODULE = "parity.profile_adapter";

function target(fn: string) {
  return { module: "agent.profile", fn };
}

parity({
  name: "profile.py_compile_roots",
  target: target("py_compile_roots"),
  source: SOURCE,
  port: (roots) => pyCompileRoots(...roots.map(String)),
  inputs: fc.array(pyStr(), { maxLength: 3 }),
  examples: [[], ["openlibrary", "scripts"], ["it's"], ['a"b\\'], ["é\u00a0"]],
  mutants: {
    "writes the roots as JSON": (roots) => {
      const names = roots.map((root) => JSON.stringify(root)).join(",");
      return pyCompileRoots("X").replace("'X'", () => names);
    },
  },
});

const PIECES = [
  ...[fileDiff("src/a.ts"), fileDiff("src/new.ts", true), fileDiff("a b.ts"), fileDiff("é/ü.go")],
  ...[
    "diff --git a/x b/y\nsimilarity index 100%\nrename from x\nrename to y\n",
    "diff --git a/x\n",
  ],
  ...["diff --git a/x b/y\n--- /dev/null\n+++ b/y\n", "diff --git a/x b/y\nnew file mode 100644\n"],
  ...["diff --git a/x b/y\n+new file mode 100644\n", " diff --git a/x b/y\n", "+--- /dev/null\n"],
  ...['diff --git "a/\\303" "b/\\303"\n', "Subject: x\n", "\n", "\r", "text", "--- /dev/null"],
  ...["diff --git a/x\u00a0 b/y\n", "diff --git a/x  b/y\n", "diff --git a/b/ b/b/c\n"],
];

function patch(): fc.Arbitrary<string> {
  return fc.array(fc.constantFrom(...PIECES), { maxLength: 5 }).map((pieces) => pieces.join(""));
}

/** `(modified, created)`, the pair Python returns. */
function patchPair(text: string): PyValue {
  const { modified, created } = profile.patchFiles(text);
  return new PyTuple([modified, created]);
}

parity({
  name: "profile.patch_files",
  target: target("patch_files"),
  source: SOURCE,
  port: ([text]) => patchPair(String(text)),
  inputs: args(patch()),
  recorded: 150,
  examples: [
    [""],
    [fileDiff("src/a.ts") + fileDiff("src/new.ts", true)],
    [`Subject: x\n${fileDiff("src/a.ts")}`],
    ["diff --git a/x b/y\n--- /dev/null\n"],
    ["diff --git a/x b/y\n+new file mode\n--- /dev/nullx\n"],
    ["diff --git a/x b/y\nrename to y\n"],
    [`${fileDiff("a").trimEnd()}\r${fileDiff("b")}`],
    ["diff --git a/x\ndiff --git a/y b/y\n"],
    [fileDiff("a b.ts")],
    [NAMES_WITH_SPACE_AND_QUOTE],
  ],
  mutants: {
    "names a file by its old name": ([text]) =>
      patchPair(String(text).replace(/diff --git a\/(\S+) b\/\S+/g, "diff --git a/$1 b/$1")),
    "starts a file at a carriage return": ([text]) =>
      patchPair(String(text).replaceAll("\r", "\n")),
    "knows a new file only by its mode line": ([text]) =>
      patchPair(String(text).replaceAll("\n--- /dev/null", "\n--- a/x")),
  },
});

const NAME_PARTS = [
  ...[
    "instance_",
    "element-hq",
    "a",
    "-",
    "--",
    "_",
    "__",
    "element-web",
    HEX,
    "0123456789",
    "abc",
  ],
  ...["-vnan", "NodeBB", "é", "\n", "012345678", "ABCDEF0123"],
];

function taskName(): fc.Arbitrary<string> {
  return fc.oneof(
    fc
      .tuple(fc.constantFrom(...REPOSITORIES), fc.constantFrom("", "-vnan", `-v${HEX}`))
      .map(([repo, end]) => taskOf(repo, end)),
    fc.array(fc.constantFrom(...NAME_PARTS), { maxLength: 8 }).map((parts) => parts.join("")),
    fc
      .array(fc.constantFrom(...NAME_PARTS), { maxLength: 5 })
      .map((parts) => `instance_a__${parts.join("")}-${HEX}`)
  );
}

/** The pattern of a task's name with a greedy quantifier in the place of the lazy one. */
const LONGEST_NAME = pyRegex("instance_([^_]+(?:-[^_]+)*)__([^-]+(?:-[^-]+)*)-[0-9a-f]{10,}");

parity({
  name: "profile.repository",
  target: target("repository"),
  source: SOURCE,
  messages: true,
  port: ([task]) => profile.repository(String(task)),
  inputs: args(taskName()),
  recorded: 150,
  examples: [
    [taskOf("element-web", "-vnan")],
    [taskOf("NodeBB")],
    [`instance_a-b__c-0123456789-d-0123456789`],
    ["instance_a__c-012345678"],
    ["instance_a__c-ABCDEF0123"],
    ["instance_a_b__c-0123456789"],
    ["instance_a__c--0123456789"],
    ["x instance_a__c-0123456789"],
    [""],
  ],
  mutants: {
    "takes the longest name": ([task]) =>
      LONGEST_NAME.match(String(task))?.text(2) ?? profile.repository(String(task)),
    "finds the name anywhere": ([task]) =>
      profile.repository(String(task).slice(Math.max(0, String(task).indexOf("instance_")))),
  },
});

const ROOTS = ["src", "go.mod", "go.sum", "test", "res/css", "core", "a.b", ""];
const PLACES = [
  ...[
    "src/a.ts",
    "src",
    "srcx/a",
    "go.mod",
    "go.mod/x",
    "go.mod.bak",
    "vendor/go.mod",
    "res/css/a",
  ],
  ...["res/cssx", "res/img/a", "/a", "core//a", "a.b/c", "axb/c", "go.sum", "src/"],
];

parity({
  name: "profile.under",
  target: target("under"),
  source: SOURCE,
  port: ([path, roots]) => profile.under(String(path), texts(roots ?? [])),
  inputs: args(fc.constantFrom(...PLACES), fc.subarray(ROOTS)),
  examples: [
    ["src/a.ts", ["src"]],
    ["src", ["src"]],
    ["go.mod", ["go.mod"]],
    ["go.mod/x", ["go.mod"]],
    ["go.mod", ["core"]],
    ["srcx/a", ["src"]],
    ["a", []],
  ],
  mutants: {
    "takes a module file for a folder": ([path, roots]) =>
      texts(roots ?? []).some((root) => String(path).startsWith(`${root}/`)),
    "takes the beginning of a name": ([path, roots]) =>
      texts(roots ?? []).some((root) => String(path).startsWith(root)),
  },
});

const TEST_PATHS = [
  ...["openlibrary/tests/core/test_a.py", "openlibrary/core/a.py", "scripts/tests/test_s.py"],
  ...["tests/unit/a/test_b.py", "test/units/a/test_b.py", "internal/a_test.go", "src/a.ts"],
  ...["packages/components/a.test.tsx", "test/tests/ATest.ts", "openlibrary/tests/test_a.py\n"],
];

const LIBRARY_TEST = "openlibrary/tests/core/test_a.py";

parity({
  name: "profile.colocated_test",
  target: { module: ADAPTER_MODULE, fn: "colocated_test" },
  source: SOURCE,
  adapter: { file: ADAPTER, enters: "colocated_test" },
  port: ([repo, roots, path]) =>
    profile.colocatedTest(
      { ...(repo === null ? {} : { repository: String(repo) }), roots: texts(roots ?? []) },
      String(path)
    ),
  inputs: args(
    fc.constantFrom<PyValue>(...REPOSITORIES, null, "constructor", "toString"),
    fc.subarray(["openlibrary", "scripts", "tests", "test", "internal", "packages/components"]),
    fc.constantFrom(...TEST_PATHS)
  ),
  examples: [
    ["openlibrary", ["openlibrary", "scripts"], LIBRARY_TEST],
    ["openlibrary", ["scripts"], LIBRARY_TEST],
    ["openlibrary", ["openlibrary"], "openlibrary/core/a.py"],
    ["openlibrary", ["openlibrary"], "openlibrary/tests/test_a.py\n"],
    ["element-web", ["test"], "test/tests/ATest.ts"],
    [null, ["test"], "test/tests/ATest.ts"],
    ["constructor", ["test"], "test/tests/ATest.ts"],
  ],
  mutants: {
    "takes any file of a repository without a pattern": ([repo, roots, path]) => {
      const known = PUBLIC_TEST.has(String(repo));
      const [all, name] = [texts(roots ?? []), String(path)];
      return known
        ? profile.colocatedTest({ repository: String(repo), roots: all }, name)
        : all.some((root) => name.startsWith(`${root}/`));
    },
    "forgets the roots": ([repo, , path]) =>
      profile.colocatedTest(
        { repository: String(repo), roots: String(path).split("/").slice(0, 1) },
        String(path)
      ),
  },
});

parity({
  name: "profile.synced",
  target: { module: ADAPTER_MODULE, fn: "synced" },
  source: SOURCE,
  adapter: { file: ADAPTER, enters: "synced" },
  port: ([roots, assets]) =>
    profile.synced({ roots: texts(roots ?? []), assets: texts(assets ?? []) }),
  inputs: args(fc.array(pyText(), { maxLength: 3 }), fc.array(pyText(), { maxLength: 3 })),
  recorded: 20,
  examples: [
    [["src", "test"], ["res/css"]],
    [[], []],
    [["a"], ["a"]],
  ],
  mutants: { "leaves out the assets": ([roots]) => texts(roots ?? []) },
});

const MEMORY_REPOSITORIES = [...REPOSITORIES, "constructor", "unknown", ""];

parity({
  name: "profile.dev_memory_mb",
  target: { module: ADAPTER_MODULE, fn: "dev_memory_mb" },
  source: SOURCE,
  adapter: { file: ADAPTER, enters: "dev_memory_mb" },
  messages: true,
  port: ([repository]) => profile.devMemoryMb({ repository: String(repository) }),
  inputs: args(fc.constantFrom(...MEMORY_REPOSITORIES)),
  recorded: 10,
  live: 100,
  examples: MEMORY_REPOSITORIES.map((repository) => [repository]),
  mutants: {
    "gives a repository it does not know a limit": ([repository]) =>
      DEV_MEMORY_MB.get(String(repository)) ?? 3072n,
  },
});

parity({
  name: "profile.task_dev_memory_mb",
  target: target("task_dev_memory_mb"),
  source: SOURCE,
  messages: true,
  port: ([task]) => profile.taskDevMemoryMb(String(task)),
  inputs: args(
    fc.oneof(
      taskName(),
      taskName().map((name) => `v2/tasks/${name}/`)
    )
  ),
  examples: [
    ...REPOSITORIES.map((repo): PyValue[] => [taskOf(repo)]),
    [`v2/tasks/${taskOf("vuls")}/`],
    [taskOf("unknown")],
    [taskOf("constructor")],
    ["nothing"],
    [""],
  ],
  mutants: {
    "takes a path for a name": ([task]) => {
      const text = String(task);
      return profile.taskDevMemoryMb(text.includes("/") ? "a path" : text);
    },
    "knows no limit of Tutanota's": ([task]) =>
      profile.taskDevMemoryMb(String(task).replace("tutanota", "unknown")),
  },
});

parity({
  name: "profile.host",
  target: { module: ADAPTER_MODULE, fn: "host" },
  source: SOURCE,
  adapter: { file: ADAPTER, enters: "host" },
  // Both sides say where the path lies as seen from the folder that holds `evals/`.
  port: ([path]) => relative(dirname(profile.ROOT), profile.host(String(path))) || ".",
  inputs: args(
    fc
      .array(fc.constantFrom("pilot", "dev", "..", ".", "", "é", "a b"), {
        minLength: 1,
        maxLength: 4,
      })
      .map((parts) => parts.join("/"))
      .filter((path) => !path.startsWith("/"))
  ),
  recorded: 30,
  examples: [["pilot/dev/bun"], ["pilot/allocator/compose.yaml"], ["a//b/./c/"], [""], ["../x"]],
  mutants: {
    "gives the path back as it is": ([path]) => String(path),
  },
});
