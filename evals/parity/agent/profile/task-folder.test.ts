// The parts of agent/profile.py that read a task's folder, against the port. Each side builds the
// described files in a temporary folder of its own. Where these inputs are aimed:
//   - the order of the reasons: a task that falls short in two ways is refused for the first
//   - a missing patch or a folder in its place raises, a missing task.toml is a reason
//   - an image that is no str, a missing table, and a memory limit written as a float or a str
//   - `\r\n` in a patch is read as `\n`
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as profile from "../../../agent/profile";
import { compareCase } from "../../harness/differential";
import { liveTest } from "../../harness/live";
import { sharedOracle } from "../../harness/oracle";
import { suiteTasks, suiteTest } from "../../harness/pinned-suite";
import { parity, parityModule } from "../../harness/suite";
import { encodeWire } from "../../harness/wire";
import { PyDict, PyError, type PyValue } from "../../py/values";
import { ADAPTER, ADAPTER_MODULE, fieldsOf, inTree, SOURCE } from "./adapter";
import {
  asked,
  fileDiff,
  goodTask,
  madeUpTask,
  type MadeUpTask,
  REPOSITORIES,
  taskFolder,
  taskOf,
  tomlOf,
  treeOf,
} from "./inputs";

function resolvedIn(folder: string, task: string): PyValue {
  const suite = `${folder}/suite`;
  const resolved = profile.resolve(task, suite);
  return [
    fieldsOf(resolved),
    profile.profileToJson(resolved),
    profile.profilePath(resolved, suite).slice(folder.length + 1),
  ];
}

function memoryIn(folder: string, task: string): PyValue {
  return profile.taskMemoryMb(task, `${folder}/suite`);
}

/** The task without the file of that name, and with another entry when one is given. */
function without(made: MadeUpTask, name: string, ...added: [string, PyValue][]): PyValue[] {
  const files = taskFolder(made).filter(([path]) => !path.endsWith(name));
  return [treeOf(...files, ...added), made.task];
}

const ELEMENT = goodTask("element-web");
const TOML = `suite/${ELEMENT.task}/task.toml`;
const TEST_PATCH = `suite/${ELEMENT.task}/tests/test_patch.patch`;

function withToml(toml: string): PyValue[] {
  return asked({ ...ELEMENT, toml });
}

const TOMLS = [
  tomlOf(ELEMENT.task),
  tomlOf(ELEMENT.task).replace("4096", "4096.9"),
  tomlOf(ELEMENT.task).replace("4096", '" 4_096 "'),
  tomlOf(ELEMENT.task).replace("4096", '"4 GiB"'),
  tomlOf(ELEMENT.task).replace("4096", "true"),
  tomlOf(ELEMENT.task).replace("4096", "[4096]"),
  tomlOf(ELEMENT.task).replace("4096", "inf"),
  tomlOf("another"),
  "[environment]\ndocker_image = 5\n",
  "[environment]\n",
  'environment = "x"\n',
  "environment = []\n",
  "environment = 5\n",
  "",
  "[environment\n",
  `${tomlOf(ELEMENT.task)}\n[environment]\n`,
];

parity({
  name: "profile.resolve",
  target: { module: ADAPTER_MODULE, fn: "resolve" },
  source: SOURCE,
  adapter: { file: ADAPTER, enters: "resolve" },
  messages: true,
  port: inTree(resolvedIn),
  inputs: fc.oneof(
    { weight: 8, arbitrary: madeUpTask().map((made) => asked(made)) },
    { weight: 1, arbitrary: fc.constantFrom(...TOMLS).map(withToml) },
    {
      weight: 1,
      arbitrary: fc
        .constantFrom("nothing", taskOf("unknown"), taskOf("constructor"), taskOf("toString"))
        .map((task) => asked({ ...ELEMENT, task })),
    }
  ),
  recorded: 100,
  examples: [
    ...REPOSITORIES.map((repo) => asked(goodTask(repo))),
    [treeOf(...taskFolder(ELEMENT)), `v2/tasks/${ELEMENT.task}/`],
    [treeOf(), ELEMENT.task],
    [treeOf([TOML, null]), ELEMENT.task],
    asked({ ...ELEMENT, task: "nothing" }),
    asked({ ...ELEMENT, task: taskOf("unknown") }),
    asked({ ...ELEMENT, task: taskOf("constructor") }),
    asked({
      ...ELEMENT,
      tests: ["test/b.ts", "test/a.ts", "test/B.ts"],
      hidden: ["test/z", "test/c"],
    }),
    asked({ ...ELEMENT, tests: ["docs/a.ts"], gold: ["docs/b.ts"] }),
    asked({ ...ELEMENT, gold: [] }),
    asked({ ...ELEMENT, gold: ["src/a.ts", "res/img/a.svg"], goldNew: ["README.md"] }),
    asked({ ...ELEMENT, gold: ["src/a.spec.ts"] }),
    asked({ ...ELEMENT, gold: ["src/Fıxtures/a.ts"] }),
    asked({ ...ELEMENT, tests: [], hidden: ["test/a.ts"] }),
    asked(ELEMENT, [TEST_PATCH, fileDiff("test/a.ts").replaceAll("\n", "\r\n")]),
    asked(goodTask("ansible", { tests: ["test/integration/a.yml"] })),
    asked(goodTask("flipt", { gold: ["go.mod", "internal/testdata/x.yml"] })),
    asked(goodTask("flipt", { gold: ["go.mod.bak"] })),
    ...TOMLS.map(withToml),
  ],
  mutants: {
    "refuses for the reference patch first": inTree((folder, task) => {
      try {
        return resolvedIn(folder, task);
      } catch (error) {
        if (error instanceof PyError && error.message.startsWith("Grading test patch")) {
          throw new PyError("Unsupported", "Reference patch is empty");
        }
        throw error;
      }
    }),
    "leaves the public tests in the order of the patch": ([tree, task]) => {
      const answer = inTree(resolvedIn)([tree ?? null, task ?? null]);
      const [fields] = Array.isArray(answer) ? answer : [];
      if (fields instanceof PyDict) {
        const tests = fields.get("public_tests");
        if (Array.isArray(tests)) fields.set("public_tests", [...tests].reverse());
      }
      return answer;
    },
    "finds a toolchain for every name": ([tree, task]) =>
      inTree(resolvedIn)([tree ?? null, String(task).replace("__constructor-", "__NodeBB-")]),
  },
});

interface Unreadable {
  what: string;
  kind: string;
  args: PyValue[];
  /** The function of the adapter that is asked, and the port's answer. */
  fn: string;
  port: (args: PyValue[]) => PyValue;
}

describe("a file that cannot be read", () => {
  // The messages of these errors name the temporary folder, so no recording holds them. What is
  // compared is the class.
  const TESTS = `suite/${ELEMENT.task}/tests`;
  const MISSING = "FileNotFoundError";
  const resolving = { fn: "resolve", port: inTree(resolvedIn) };
  const cases: Unreadable[] = [
    {
      what: "no grading test patch",
      kind: MISSING,
      args: without(ELEMENT, "test_patch.patch"),
      ...resolving,
    },
    {
      what: "no reference patch",
      kind: MISSING,
      args: without(ELEMENT, "gold_patch.diff"),
      ...resolving,
    },
    {
      what: "a folder in place of the patch",
      kind: "IsADirectoryError",
      args: without(ELEMENT, "test_patch.patch", [TEST_PATCH, null]),
      ...resolving,
    },
    {
      what: "a file in place of its folder",
      kind: "NotADirectoryError",
      args: without(ELEMENT, "test_patch.patch", [TESTS, "x"]),
      ...resolving,
    },
    {
      what: "no task.toml to read the memory limit from",
      kind: MISSING,
      args: [treeOf(), ELEMENT.task],
      fn: "task_memory_mb",
      port: inTree(memoryIn),
    },
  ];
  for (const { what, kind, args, port } of cases) {
    test(`${what} raises ${kind}`, () => {
      let thrown: unknown = null;
      try {
        port(args);
      } catch (error) {
        thrown = error;
      }
      expect(thrown instanceof PyError ? thrown.pyType : thrown).toBe(kind);
    });
  }

  liveTest("Python raises the same class for each", async () => {
    const oracle = await sharedOracle();
    for (const { what, args, fn, port } of cases) {
      const wire = args.map(encodeWire);
      const python = await oracle.callWire({ module: ADAPTER_MODULE, fn }, wire);
      expect([what, python.outcome.ok]).toEqual([what, false]);
      expect([what, compareCase(python, port, wire, {}, {})]).toEqual([what, null]);
    }
  });
});

parity({
  name: "profile.task_memory_mb",
  target: { module: ADAPTER_MODULE, fn: "task_memory_mb" },
  source: SOURCE,
  adapter: { file: ADAPTER, enters: "task_memory_mb" },
  port: inTree(memoryIn),
  inputs: fc.constantFrom(...TOMLS).map(withToml),
  recorded: 20,
  examples: TOMLS.map(withToml),
  mutants: {
    "rounds a limit up": inTree((folder, task) => {
      const limit = memoryIn(folder, task);
      return typeof limit === "bigint" && limit === 4096n ? 4097n : limit;
    }),
  },
});

parityModule({ source: SOURCE });

suiteTest(
  "every task of the pinned suite resolves to the same profile, or is refused alike",
  async () => {
    const oracle = await sharedOracle();
    const { folder, names } = suiteTasks();
    const port = ([suite, task]: PyValue[]) =>
      fieldsOf(profile.resolve(String(task), String(suite)));
    let supported = 0;
    const differing: string[] = [];
    for (const task of names) {
      const wire = [encodeWire(folder), encodeWire(task)];
      const python = await oracle.callWire({ module: ADAPTER_MODULE, fn: "resolve_pinned" }, wire);
      if (python.outcome.ok) supported += 1;
      if (compareCase(python, port, wire, {}, { messages: true }) !== null) differing.push(task);
    }
    process.stderr.write(
      `tasks: ${names.length}, ${supported} supported, ${differing.length} differing\n`
    );
    expect(supported).toBeGreaterThan(0);
    expect(differing).toEqual([]);
  }
);
