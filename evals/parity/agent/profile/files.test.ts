// The parts of agent/profile.py that read a task's folder or a preflight record, against the
// port. Each side builds the described files in a temporary folder of its own. Where these inputs
// are aimed:
//   - the order of the reasons: a task that falls short in two ways is refused for the first
//   - a missing patch or a folder in its place raises, a missing task.toml is a reason
//   - an image that is no str, a missing table, and a memory limit written as a float or a str
//   - `\r\n` in a patch is read as `\n`
//   - a record without `assets` loads with none; one with other values is stale for the first
//     field that differs; `status` and `reasons` of every shape; a missing field raises
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as profile from "../../../agent/profile";
import { TOOLCHAINS } from "../../../agent/toolchains";
import { args } from "../../harness/arbitraries";
import { compareCase } from "../../harness/differential";
import { sharedOracle } from "../../harness/oracle";
import { liveTest } from "../../harness/live";
import { preflightRecords, suiteTasks, suiteTest } from "../../harness/pinned-suite";
import { parity, parityModule } from "../../harness/suite";
import { withTree } from "../../harness/tree";
import { encodeWire } from "../../harness/wire";
import { pyJsonLoads } from "../../py/json-loads";
import { PyDict, PyError, type PyValue } from "../../py/values";
import {
  asked,
  fileDiff,
  goodTask,
  madeUpTask,
  recordFor,
  type MadeUpTask,
  REPOSITORIES,
  taskFolder,
  taskOf,
  tomlOf,
  treeOf,
  withRecord,
} from "./inputs";

const SOURCE = "agent/profile.py";
const ADAPTER = "parity/profile_adapter.py";
const ADAPTER_MODULE = "parity.profile_adapter";
const SUITE = "suite";
const RECORDS = "records";

type Read = (folder: string, task: string) => PyValue;

/** What the adapter does: build the tree, point the port at it, and hand back values. */
function inTree(read: Read) {
  return ([tree, task]: PyValue[]): PyValue =>
    withTree(tree ?? null, (folder) => read(folder, String(task)));
}

function fieldsOf(resolved: profile.Profile): PyValue {
  return pyJsonLoads(profile.profileToJson(resolved));
}

function resolvedIn(folder: string, task: string): PyValue {
  const suite = `${folder}/${SUITE}`;
  const resolved = profile.resolve(task, suite);
  return [
    fieldsOf(resolved),
    profile.profileToJson(resolved),
    profile.profilePath(resolved, suite).slice(folder.length + 1),
  ];
}

function memoryIn(folder: string, task: string): PyValue {
  return profile.taskMemoryMb(task, `${folder}/${SUITE}`);
}

function loadedIn(folder: string, task: string): PyValue {
  const places = { suite: `${folder}/${SUITE}`, records: `${folder}/${RECORDS}` };
  return fieldsOf(profile.load(task, places));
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

describe("a patch that cannot be read", () => {
  // The recording compares messages, and these name the temporary folder, so they are checked by
  // themselves and by their class.
  const TESTS = `suite/${ELEMENT.task}/tests`;
  const cases: [string, string, PyValue[]][] = [
    ["no grading test patch", "FileNotFoundError", without(ELEMENT, "test_patch.patch")],
    ["no reference patch", "FileNotFoundError", without(ELEMENT, "gold_patch.diff")],
    [
      "a folder in place of the patch",
      "IsADirectoryError",
      without(ELEMENT, "test_patch.patch", [TEST_PATCH, null]),
    ],
    [
      "a file in place of its folder",
      "NotADirectoryError",
      without(ELEMENT, "test_patch.patch", [TESTS, "x"]),
    ],
  ];
  for (const [name, kind, change] of cases) {
    test(`${name} raises ${kind}`, () => {
      let thrown: unknown = null;
      try {
        inTree(resolvedIn)(change);
      } catch (error) {
        thrown = error;
      }
      expect(thrown instanceof PyError ? thrown.pyType : thrown).toBe(kind);
    });
  }

  liveTest("Python raises the same class for each", async () => {
    const oracle = await sharedOracle();
    for (const [name, , change] of cases) {
      const wire = change.map(encodeWire);
      const python = await oracle.callWire({ module: ADAPTER_MODULE, fn: "resolve" }, wire);
      expect([name, python.outcome.ok]).toEqual([name, false]);
      expect([name, compareCase(python, inTree(resolvedIn), wire, {}, {})]).toEqual([name, null]);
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
  live: 200,
  examples: [...TOMLS.map(withToml), [treeOf(), ELEMENT.task]],
  mutants: {
    "rounds a limit up": inTree((folder, task) => {
      const limit = memoryIn(folder, task);
      return typeof limit === "bigint" && limit === 4096n ? 4097n : limit;
    }),
  },
});

const CHANGES: [string, PyValue][] = [
  ["status", "rejected"],
  ["status", null],
  ["reasons", ["Unexpected baseline", "x"]],
  ["revision", ""],
  ["revision", null],
  ["revision", "A".repeat(40)],
  ["revision", `${"a".repeat(40)}\n`],
  ["image", "x"],
  ["public_tests", []],
  ["hidden_tests", ["test/x"]],
  ["check", ["true"]],
  ["roots", ["src", "test", "public"]],
  ["mounts", []],
  ["env", new PyDict([["CI", "false"]])],
  ["env", new PyDict()],
  ["compose", ["x.yaml"]],
  ["assets", []],
  ["baseline", "src/a.ts: error"],
  ["runner", "mocha"],
  ["language", "go"],
  ["control", ["a", "b", "c"]],
  ["hook_typecheck", false],
  ["extra", 5n],
];
/**
 * Values of another type than the preflight writes. The port takes them in a record that was not
 * approved, where they only go into the message, and refuses to make a profile of them.
 */
const ODD: [string, PyValue][] = [
  ["reasons", "ab"],
  ["reasons", [1n]],
  ["reasons", new PyDict([["a", 1n]])],
  ["reasons", 5n],
  ["task", null],
  ["task", ["it's"]],
];
const LEFT_OUT: readonly string[] = [
  "assets",
  "reasons",
  "status",
  "image",
  "language",
  "runner",
  "revision",
  "env",
];

const NOT_APPROVED: [string, PyValue] = ["status", "unsupported"];

function record(): fc.Arbitrary<PyValue[]> {
  return fc
    .tuple(
      fc.constantFrom(...REPOSITORIES),
      fc.oneof(
        { weight: 4, arbitrary: fc.array(fc.constantFrom(...CHANGES), { maxLength: 2 }) },
        { weight: 1, arbitrary: fc.constantFrom(...ODD).map((odd) => [odd, NOT_APPROVED]) }
      ),
      fc.oneof(
        { weight: 3, arbitrary: fc.constant<string[]>([]) },
        { weight: 1, arbitrary: fc.subarray(LEFT_OUT, { maxLength: 2 }) }
      )
    )
    .map(([repo, changed, left]) => {
      const made = goodTask(repo);
      return withRecord(made, recordFor(made, changed, left));
    });
}

parity({
  name: "profile.load",
  target: { module: ADAPTER_MODULE, fn: "load" },
  source: SOURCE,
  adapter: { file: ADAPTER, enters: "load" },
  messages: true,
  port: inTree(loadedIn),
  inputs: record(),
  recorded: 100,
  examples: [
    ...REPOSITORIES.map((repo) => withRecord(goodTask(repo), recordFor(goodTask(repo)))),
    ...CHANGES.map((change) => withRecord(ELEMENT, recordFor(ELEMENT, [change]))),
    ...[...CHANGES.slice(0, 3), ...ODD].map((change) =>
      withRecord(ELEMENT, recordFor(ELEMENT, [change, NOT_APPROVED]))
    ),
    ...LEFT_OUT.map((name) => withRecord(ELEMENT, recordFor(ELEMENT, [], [name]))),
    withRecord(ELEMENT, recordFor(ELEMENT, [], ["image", "language"])),
    withRecord(ELEMENT, recordFor(ELEMENT, [], ["image", "language", "runner"])),
    withRecord(ELEMENT, recordFor(ELEMENT, [NOT_APPROVED], ["reasons"])),
    asked(ELEMENT),
    asked(ELEMENT, [`${RECORDS}/${ELEMENT.task}.json`, null]),
    withRecord(ELEMENT, "{"),
    withRecord(ELEMENT, "[]"),
    withRecord(ELEMENT, "5"),
    withRecord(ELEMENT, "{}"),
    // The record is fine and the task's folder is not there any more.
    [treeOf([`${RECORDS}/${ELEMENT.task}.json`, recordFor(ELEMENT)]), ELEMENT.task],
  ],
  mutants: {
    "loads a record that was not approved": ([tree, task]) => {
      const files = tree instanceof PyDict ? tree.entries() : [];
      const approved = files.map(([name, text]): [PyValue, PyValue] => [
        name,
        typeof text === "string" ? text.replace(/"status": "\w+"/, '"status": "supported"') : text,
      ]);
      return inTree(loadedIn)([new PyDict(approved), task ?? null]);
    },
    "takes a record without assets for stale": inTree((folder, task) => {
      const loaded = loadedIn(folder, task);
      const none = loaded instanceof PyDict && String(loaded.get("assets")) === "";
      if (none && task.includes("__element-web-")) throw new PyError("Unsupported", "stale");
      return loaded;
    }),
  },
});

const STALE_FIELDS = profile.FRESH_FIELDS;

parity({
  name: "profile.stale_field",
  target: { module: ADAPTER_MODULE, fn: "stale_field" },
  source: SOURCE,
  adapter: { file: ADAPTER, enters: "stale_field" },
  port: ([data, fresh]) => {
    if (!(data instanceof PyDict) || !(fresh instanceof PyDict)) throw new Error("two dicts");
    return profile.staleField(data, profile.profileFrom(fresh));
  },
  inputs: record().map(([tree, task]) => {
    const made = REPOSITORIES.map((repo) => goodTask(repo)).find((it) => it.task === task);
    const text = tree instanceof PyDict ? tree.get(`${RECORDS}/${String(task)}.json`) : "";
    return [pyJsonLoads(text), pyJsonLoads(recordFor(made ?? ELEMENT))];
  }),
  recorded: 60,
  examples: [
    ...CHANGES.map((change): PyValue[] => [
      pyJsonLoads(recordFor(ELEMENT, [change])),
      pyJsonLoads(recordFor(ELEMENT)),
    ]),
    ...LEFT_OUT.map((name): PyValue[] => [
      pyJsonLoads(recordFor(ELEMENT, [], [name])),
      pyJsonLoads(recordFor(ELEMENT)),
    ]),
    [new PyDict(), pyJsonLoads(recordFor(ELEMENT))],
    [pyJsonLoads(recordFor(ELEMENT, [["revision", 10n ** 39n]])), pyJsonLoads(recordFor(ELEMENT))],
  ],
  mutants: {
    "names the last field that differs": ([data, fresh]) => {
      if (!(data instanceof PyDict) || !(fresh instanceof PyDict)) return null;
      const wanted = profile.profileFrom(fresh);
      const differing = STALE_FIELDS.filter((name) => {
        const only = new PyDict([...fresh.entries(), ["revision", "a".repeat(40)]]);
        only.set(name, data.get(name));
        return profile.staleField(only, wanted) !== null;
      });
      return differing.at(-1) ?? profile.staleField(data, wanted);
    },
    "takes a revision in capitals": ([data, fresh]) => {
      if (!(data instanceof PyDict) || !(fresh instanceof PyDict)) return null;
      const lower = new PyDict(data.entries());
      const revision = data.get("revision");
      if (typeof revision === "string") lower.set("revision", revision.toLowerCase());
      return profile.staleField(lower, profile.profileFrom(fresh));
    },
  },
});

const FOLDER = "<folder>";
const PLACES_TREE = treeOf(
  ["home/suite/v2/tasks/a", null],
  ["suite/v2", null],
  ["link", ["home/suite"]],
  ["home/up", ["../suite"]],
  ["file", "x"]
);

/** The suite's folder for a value of `MINSKY_EVALS_SUITE`, with the made-up folder's name taken out. */
function suiteFolderIn([tree, named, home]: PyValue[]): PyValue {
  return withTree(tree ?? null, (folder) => {
    const at = (value: PyValue) => String(value).replaceAll(FOLDER, folder);
    return profile
      .suiteFolder(at(named ?? null), { home: at(home ?? null), cwd: folder })
      .replaceAll(folder, FOLDER)
      .replaceAll(profile.ROOT, "<evals>");
  });
}

const NAMED = [
  ...["", `${FOLDER}/suite`, `${FOLDER}/suite/`, `${FOLDER}/link`, `${FOLDER}/link/..`, "suite"],
  ...["~", "~/suite", "~//suite/.", "~/up/../x", "./~", "suite/~", "missing/../suite", "../x"],
  ...[`${FOLDER}/file/..`, `${FOLDER}/home/up/v2`, "link/v2/../../suite", "/", ".", "a b/é"],
];

parity({
  name: "profile.suite_folder",
  target: { module: ADAPTER_MODULE, fn: "suite_folder" },
  source: ADAPTER,
  port: suiteFolderIn,
  inputs: args(
    fc.constant(PLACES_TREE),
    fc.oneof(
      fc.constantFrom(...NAMED),
      fc
        .array(
          fc.constantFrom("~", "..", ".", "link", "home", "up", "suite", "missing", "", "file"),
          {
            minLength: 1,
            maxLength: 5,
          }
        )
        .map((parts) => parts.join("/"))
        // Enough `..` in a row lead out of the made-up folder, to places that differ by machine.
        .filter((path) => !path.startsWith("/") && !/(?:\.\..*){2}/.test(path))
    ),
    fc.constantFrom(`${FOLDER}/home`, `${FOLDER}/home//`)
  ),
  recorded: 60,
  live: 600,
  unreached: {
    132: "refuses a tree that leads out of its folder, and this check has one good tree",
  },
  examples: [
    ...NAMED.filter((named) => named !== "../x").map((named): PyValue[] => [
      PLACES_TREE,
      named,
      `${FOLDER}/home`,
    ]),
    [PLACES_TREE, "~/suite", `${FOLDER}/home/`],
    [PLACES_TREE, "~/suite", ""],
  ],
  mutants: {
    "does not follow links": ([tree, named, home]) =>
      suiteFolderIn([tree ?? null, String(named).replace("link", "home/suite/."), home ?? null]) ===
      suiteFolderIn([tree ?? null, named ?? null, home ?? null])
        ? `${String(named)}/v2/tasks`
        : suiteFolderIn([tree ?? null, named ?? null, home ?? null]),
    "takes ~ for a name": ([tree, named, home]) =>
      suiteFolderIn([tree ?? null, String(named).replace(/^~/, "=~"), home ?? null]),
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

/**
 * The stale field of a record that is compared with itself and the toolchain the port has for its
 * repository now: what `load` would find if the task's folder had not changed.
 */
function staleNow([text]: PyValue[]): PyValue {
  const data = pyJsonLoads(text ?? null);
  const tool = data instanceof PyDict ? TOOLCHAINS.get(String(data.get("repository"))) : undefined;
  if (!(data instanceof PyDict) || !tool) return "no toolchain";
  return profile.staleField(data, { ...profile.profileFrom(data), ...tool });
}

describe("the preflight records in version control", () => {
  test("no approved record is stale for the port's toolchains", () => {
    const records = preflightRecords();
    const approved = records.filter(({ text }) => text.includes('"status": "supported"'));
    expect(approved.length).toBeGreaterThan(0);
    const stale = approved.filter(({ text }) => staleNow([text]) !== null);
    expect(stale.map(({ name }) => name)).toEqual([]);
  });

  liveTest("Python finds the same stale field in each", async () => {
    const oracle = await sharedOracle();
    const records = preflightRecords();
    const differing: string[] = [];
    for (const { name, text } of records) {
      const wire = [encodeWire(text)];
      const python = await oracle.callWire({ module: ADAPTER_MODULE, fn: "stale_now" }, wire);
      if (compareCase(python, staleNow, wire, {}, {}) !== null) differing.push(name);
    }
    process.stderr.write(`preflight records: ${records.length}, ${differing.length} differing\n`);
    expect(differing).toEqual([]);
  });
});
