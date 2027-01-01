// The parts of agent/profile.py that read a preflight record, against the port. Where these inputs
// are aimed:
//   - a record without `assets` loads with none; one with other values is stale for the first
//     field that differs; `status` and `reasons` of every shape; a missing field raises
//   - every record in version control, by its name
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as profile from "../../../agent/profile";
import type { Toolchain } from "../../../agent/toolchain";
import { TOOLCHAINS } from "../../../agent/toolchains";
import { compareCase } from "../../harness/differential";
import { liveTest } from "../../harness/live";
import { sharedOracle } from "../../harness/oracle";
import { digestOf, preflightRecords } from "../../harness/pinned-suite";
import { parity } from "../../harness/suite";
import { encodeWire } from "../../harness/wire";
import { pyJsonLoads } from "../../py/json-loads";
import { PyDict, PyError, type PyValue } from "../../py/values";
import { ADAPTER, ADAPTER_MODULE, fieldsOf, inTree, SOURCE } from "./adapter";
import { asked, goodTask, recordFor, REPOSITORIES, treeOf, withRecord } from "./inputs";
import { TRACKED_RECORDS } from "./tracked-records";

const RECORDS = "records";
const ELEMENT = goodTask("element-web");

function loadedIn(folder: string, task: string): PyValue {
  const places = { suite: `${folder}/suite`, records: `${folder}/${RECORDS}` };
  return fieldsOf(profile.load(task, places));
}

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

/**
 * The stale field of a record that is compared with itself and the toolchain the port has for its
 * repository now: what `load` would find if the task's folder had not changed.
 */
function staleNow(text: PyValue, toolOf = (repo: string) => TOOLCHAINS.get(repo)): PyValue {
  const data = pyJsonLoads(text);
  const tool = data instanceof PyDict ? toolOf(String(data.get("repository"))) : undefined;
  if (!(data instanceof PyDict) || !tool) return "no toolchain";
  return profile.staleField(data, { ...profile.profileFrom(data), ...tool });
}

const TEXTS = new Map(preflightRecords().map(({ name, text }) => [name, text]));

/** The text of a preflight record in version control, by the name of its task. */
function trackedText(name: string): string {
  const text = TEXTS.get(`${name}.json`);
  if (text === undefined) throw new Error(`the preflight record ${name} is gone`);
  return text;
}

/** The records as arguments: the name, and the hash of the text, which itself is not recorded. */
const TRACKED = TRACKED_RECORDS.map((name): [string, string] => [
  name,
  digestOf(trackedText(name)),
]);

/** The toolchain with the shell's one backslash written twice, as the Python source spells it. */
function doubled(repo: string): Toolchain | undefined {
  const tool = TOOLCHAINS.get(repo);
  return tool && { ...tool, lint: tool.lint.map((word) => word.replaceAll("\\n", "\\\\n")) };
}

// Python's answer for every tracked record, compared in CI too. A record whose text changed has
// other arguments than the recording, which then has to be taken again.
parity({
  name: "profile.stale_record",
  target: { module: ADAPTER_MODULE, fn: "stale_record" },
  source: SOURCE,
  adapter: { file: ADAPTER, enters: "stale_field" },
  port: ([name]) => staleNow(trackedText(String(name))),
  inputs: fc.constantFrom(...TRACKED).map((it): PyValue[] => [...it]),
  recorded: 1,
  live: 100,
  examples: TRACKED.map((it): PyValue[] => [...it]),
  mutants: {
    "doubles the backslash in the Go commands": ([name]) =>
      staleNow(trackedText(String(name)), doubled),
  },
});

describe("the preflight records in version control", () => {
  test("no approved record is stale for the port's toolchains", () => {
    const records = preflightRecords();
    const approved = records.filter(({ text }) => text.includes('"status": "supported"'));
    expect(approved.length).toBeGreaterThan(0);
    const stale = approved.filter(({ text }) => staleNow(text) !== null);
    expect(stale.map(({ name }) => name)).toEqual([]);
  });

  liveTest("Python finds the same stale field in each", async () => {
    const oracle = await sharedOracle();
    const records = preflightRecords();
    const differing: string[] = [];
    for (const { name, text } of records) {
      const wire = [encodeWire(text)];
      const python = await oracle.callWire({ module: ADAPTER_MODULE, fn: "stale_now" }, wire);
      if (compareCase(python, ([it]) => staleNow(it ?? null), wire, {}, {}) !== null)
        differing.push(name);
    }
    process.stderr.write(`preflight records: ${records.length}, ${differing.length} differing\n`);
    expect(differing).toEqual([]);
  });
});
