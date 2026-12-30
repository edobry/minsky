/**
 * Development profiles: how the task of a benchmark repository is checked and tested in the Docker
 * development environment. The port of `agent/profile.py`; its behaviour is specified in
 * `docs/architecture/evals/profile.md`.
 *
 * Static facts come from the pinned task directory: `task.toml`, the grading test patch and the
 * reference patch. Facts that need the image, such as the source revision and the baseline
 * diagnostics, are filled in by the preflight and stored in `pilot/preflight/<task>.json`.
 * Nothing here names a task.
 */
import { realpathSync } from "node:fs";
import { dirname } from "node:path";
import { pyGet, pyGetItem } from "../parity/py/access";
import { pyMissingArguments } from "../parity/py/arguments";
import { pyInt } from "../parity/py/int";
import { pyJsonDumps } from "../parity/py/json-dumps";
import { pyJsonLoads } from "../parity/py/json-loads";
import { pySorted } from "../parity/py/order";
import { pathExpandUser, pathIsFile, pathReadText, pathResolve } from "../parity/py/posix-fs";
import { posixName, posixPath, posixPathText } from "../parity/py/posix-path";
import { pyRegex } from "../parity/py/regex";
import { pyRepr } from "../parity/py/repr";
import { pyJoin, pyStr } from "../parity/py/text";
import { pyTomlLoads } from "../parity/py/toml";
import {
  declarePyError,
  PyDict,
  PyError,
  pyEq,
  pyTruthy,
  pyTypeName,
  type PyValue,
} from "../parity/py/values";
import { FILE_ROOTS } from "./golang";
import { DEV_MEMORY_MB, PUBLIC_TEST, TOOLCHAINS } from "./toolchains";

/** The `evals` folder. */
export const ROOT = dirname(realpathSync.native(import.meta.dir));

/** `Path(folder)/rest`, as text. */
function below(folder: string, ...rest: string[]): string {
  return posixPathText(posixPath(folder, ...rest));
}

/**
 * The task folders of the pinned suite. `MINSKY_EVALS_SUITE` names another checkout of it (its
 * root, holding `v2/`). It is read once, when this module is loaded.
 */
export function suiteFolder(
  named: string | undefined,
  { home, cwd }: { home?: string; cwd?: string } = {}
): string {
  if (!named) return below(ROOT, "suite/v2/tasks");
  const root = pathResolve(pathExpandUser(posixPath(named), home), cwd);
  return below(posixPathText(root), "v2/tasks");
}

export const SUITE = suiteFolder(process.env.MINSKY_EVALS_SUITE);
export const RECORDS = below(ROOT, "pilot/preflight");
export const DEV = below(ROOT, "pilot/dev");

/** The absolute path on this machine of a path relative to `ROOT`. */
export function host(path: string): string {
  return below(ROOT, path);
}

const UNSUPPORTED = "Unsupported";
declarePyError(UNSUPPORTED, "Exception");

/** The task cannot be run in the development environment. The message is the reason. */
function unsupported(reason: string): PyError {
  return new PyError(UNSUPPORTED, reason);
}

/** The memory limit of a profile's repository. */
export function devMemoryMb(profile: Pick<Profile, "repository">): bigint {
  const limit = DEV_MEMORY_MB.get(profile.repository);
  if (limit === undefined) throw new PyError("KeyError", pyRepr(profile.repository));
  return limit;
}

/** `devMemoryMb` for a task by its name, without a preflight record. */
export function taskDevMemoryMb(task: string): bigint {
  const repo = repository(nameOf(task));
  const limit = DEV_MEMORY_MB.get(repo);
  if (limit === undefined) {
    throw unsupported(`No development memory limit for repository ${repo}`);
  }
  return limit;
}

/** The memory limit (MiB) Harbor gives the task's own container. */
export function taskMemoryMb(task: string, suite: string = SUITE): bigint {
  const config = pyTomlLoads(pathReadText(posixPath(suite, nameOf(task), "task.toml")));
  return pyInt(pyGetItem(pyGetItem(config, "environment"), "memory_mb"));
}

/** `Path(task).name`: a task may be given as a path. */
function nameOf(task: string): string {
  return posixName(posixPath(task));
}

/** Everything a trial needs to know about its task's repository, and what the preflight found. */
export interface Profile {
  task: string;
  repository: string;
  image: string;
  language: string;
  roots: string[];
  editable: string[];
  public_tests: string[];
  hidden_tests: string[];
  check: string[];
  lint: string[];
  test: string[];
  runner: string;
  mounts: string[][];
  env: Record<string, string>;
  compose: string[];
  hook_typecheck: boolean;
  control: string[];
  revision: string;
  baseline: string;
  status: string;
  reasons: string[];
  /** A record made before this field existed has no such key and loads with none. */
  assets: string[];
}

type Kind = "text" | "texts" | "pairs" | "settings" | "flag";

/** The fields in the order a record holds them, each with the kind of value it takes. */
const FIELDS: Readonly<Record<keyof Profile, Kind>> = {
  task: "text",
  repository: "text",
  image: "text",
  language: "text",
  roots: "texts",
  editable: "texts",
  public_tests: "texts",
  hidden_tests: "texts",
  check: "texts",
  lint: "texts",
  test: "texts",
  runner: "text",
  mounts: "pairs",
  env: "settings",
  compose: "texts",
  hook_typecheck: "flag",
  control: "texts",
  revision: "text",
  baseline: "text",
  status: "text",
  reasons: "texts",
  assets: "texts",
};
export const FIELD_NAMES = Object.keys(FIELDS) as (keyof Profile)[];

/** The fields with a default. */
function unresolved(): Pick<Profile, "revision" | "baseline" | "status" | "reasons" | "assets"> {
  return { revision: "", baseline: "", status: "unresolved", reasons: [], assets: [] };
}

/** The value a field has in a record. */
function recorded(profile: Profile, field: keyof Profile): PyValue {
  const value = profile[field];
  if (typeof value === "string" || typeof value === "boolean") return value;
  return Array.isArray(value) ? value : new PyDict(Object.entries(value));
}

/** The task's directory in the suite. */
export function profilePath(profile: Pick<Profile, "task">, suite: string = SUITE): string {
  return below(suite, profile.task);
}

/** The text of a preflight record's part that is the profile. */
export function profileToJson(profile: Profile): string {
  const fields = FIELD_NAMES.map((name): [PyValue, PyValue] => [name, recorded(profile, name)]);
  return `${pyJsonDumps(new PyDict(fields), { indent: 2n })}\n`;
}

const FILE_START = pyRegex("^(?=diff --git )", { multiline: true });
const FILE_HEADER = pyRegex(String.raw`diff --git a/(\S+) b/(\S+)`);
const NEW_FILE = pyRegex("^new file mode", { multiline: true });

export interface PatchFiles {
  modified: string[];
  created: string[];
}

/** The files a unified git diff changes, and those it creates, each by its name after the diff. */
export function patchFiles(text: string): PatchFiles {
  const files: PatchFiles = { modified: [], created: [] };
  for (const block of FILE_START.split(text)) {
    const header = FILE_HEADER.match(block);
    if (header === null) continue;
    const isNew = NEW_FILE.search(block) !== null || block.includes("\n--- /dev/null");
    (isNew ? files.created : files.modified).push(header.text(2));
  }
  return files;
}

const TASK_NAME = pyRegex("instance_([^_]+(?:-[^_]+)*)__([^-]+(?:-[^-]+)*?)-[0-9a-f]{10,}");

/** The repository in the name of a task. */
export function repository(task: string): string {
  const found = TASK_NAME.match(task);
  if (found === null) throw unsupported(`Unrecognized task name ${task}`);
  return found.text(2);
}

/**
 * Paths a submission never carries: tool configuration and test code. A task whose reference
 * edits one of them is refused, because an agent's identical edit would be dropped before grading.
 */
export const SUBMISSION_EXCLUDED = pyRegex(
  String.raw`(^|/)(\.claude|\.codex|\.agents|\.minsky|node_modules|__tests__|tests?|specs?|fixtures|__snapshots__)(/|$)|(^|/)(CLAUDE|AGENTS)\.md$|\.(test|spec)\.|_test\.go$`,
  { ignoreCase: true }
);

/** Whether a path lies below a directory root, or is one of the module files listed as a root. */
export function under(path: string, roots: readonly string[]): boolean {
  return roots.some((root) => (FILE_ROOTS.has(root) ? path === root : path.startsWith(`${root}/`)));
}

/**
 * Whether a path is a runnable test inside the profile's editable tree, for a repository whose
 * tests live beside its code.
 */
export function colocatedTest(
  profile: { repository?: string; roots: readonly string[] },
  path: string
): boolean {
  const pattern = PUBLIC_TEST.get(profile.repository ?? "");
  if (!pattern || pattern.match(path) === null) return false;
  return profile.roots.some((root) => path.startsWith(`${root}/`));
}

/** The roots whose edits the development bridge copies into the container. */
export function synced(profile: Pick<Profile, "roots" | "assets">): string[] {
  return [...profile.roots, ...profile.assets];
}

/** The task's image, which has to be tagged with the task's name. */
function taskImage(config: PyValue, task: string): string {
  const image = pyGetItem(pyGetItem(config, "environment"), "docker_image");
  if (typeof image !== "string") {
    throw new PyError(
      "AttributeError",
      `'${pyTypeName(image)}' object has no attribute 'endswith'`
    );
  }
  if (!image.endsWith(`:${task}`)) {
    throw unsupported(`Image tag does not match task: ${image}`);
  }
  return image;
}

/**
 * The static profile of a task, from its directory in the suite. Raises Unsupported with the
 * reason when the task cannot be run.
 */
export function resolve(given: string, suite: string = SUITE): Profile {
  const task = nameOf(given);
  const file = (...parts: string[]) => posixPath(suite, task, ...parts);
  if (!pathIsFile(file("task.toml"))) throw unsupported(`No task directory for ${task}`);
  const repo = repository(task);
  const tool = TOOLCHAINS.get(repo);
  if (!tool) throw unsupported(`No development toolchain for repository ${repo}`);
  const image = taskImage(pyTomlLoads(pathReadText(file("task.toml"))), task);
  const { modified, created } = patchFiles(pathReadText(file("tests/test_patch.patch")));
  const gold = patchFiles(pathReadText(file("solution/gold_patch.diff")));

  const refuse = (files: string[], reason: string) => {
    if (files.length > 0) throw unsupported(`${reason}: ${files.join(", ")}`);
  };
  refuse(
    [...modified, ...created].filter((path) => !under(path, tool.roots)),
    "Grading test patch touches paths outside the synced roots"
  );
  const production = [...gold.modified, ...gold.created];
  if (production.length === 0) throw unsupported("Reference patch is empty");
  const editable = [...tool.editable, ...(tool.assets ?? [])];
  refuse(
    production.filter((path) => !under(path, editable)),
    "Reference patch edits outside the editable roots"
  );
  refuse(
    production.filter((path) => SUBMISSION_EXCLUDED.search(path) !== null),
    "Reference patch edits paths a submission cannot carry"
  );
  const runnable = PUBLIC_TEST.get(repo);
  const publicTests = modified.filter((path) => !runnable || runnable.match(path) !== null);
  if (publicTests.length === 0) {
    throw unsupported("No public test file: the grading patch modifies no existing runnable test");
  }
  return {
    ...unresolved(),
    ...structuredClone(tool),
    task,
    repository: repo,
    image,
    public_tests: pySorted(publicTests),
    hidden_tests: pySorted(created),
  };
}

/** The file of a task's preflight record. */
export function recordPath(task: string, records: string = RECORDS): string {
  return below(records, `${nameOf(task)}.json`);
}

/** The fields a record is compared on, in this order. */
export const FRESH_FIELDS = [
  ...["image", "public_tests", "hidden_tests", "check", "lint", "test", "roots", "editable"],
  ...["mounts", "compose", "env"],
] as readonly (keyof Profile)[];
const REVISION = pyRegex("[0-9a-f]{40}");

/**
 * The first field in which a record disagrees with the freshly resolved profile, `revision` when
 * the record has no source revision, or null.
 */
export function staleField(data: PyDict, fresh: Profile): string | null {
  // A record made before `assets` existed has no such key and is not compared on it.
  const fields = data.has("assets") ? [...FRESH_FIELDS, "assets" as const] : FRESH_FIELDS;
  const stale = fields.find((field) => !pyEq(recorded(fresh, field), data.get(field)));
  if (stale !== undefined) return stale;
  const revision = data.get("revision");
  const text = pyTruthy(revision) ? pyStr(revision) : "";
  return REVISION.fullmatch(text) === null ? "revision" : null;
}

function isTexts(value: PyValue): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** The value of a field as the profile holds it. Python takes any value; this port does not. */
function fieldValue(name: keyof Profile, value: PyValue): Profile[keyof Profile] {
  const kind = FIELDS[name];
  if (kind === "text" && typeof value === "string") return value;
  if (kind === "flag" && typeof value === "boolean") return value;
  if (kind === "texts" && isTexts(value)) return value;
  if (kind === "pairs" && Array.isArray(value) && value.every(isTexts)) return value;
  if (kind === "settings" && value instanceof PyDict) {
    const entries = value.entries();
    if (entries.every((entry): entry is [string, string] => isTexts(entry))) {
      return Object.fromEntries(entries);
    }
  }
  throw new Error(`a preflight record whose ${name} is a ${pyTypeName(value)} is not reproduced`);
}

/** Raises for a record that lacks a field without a default, as Python's constructor does. */
function requireFields(data: PyDict): void {
  const defaults = unresolved();
  const missing = FIELD_NAMES.filter((name) => !data.has(name) && !(name in defaults));
  if (missing.length === 0) return;
  throw pyMissingArguments("Profile.__init__", missing);
}

/** The profile in a record. A key that is no field is left out. */
export function profileFrom(data: PyDict): Profile {
  requireFields(data);
  const given = FIELD_NAMES.filter((name) => data.has(name));
  const fields = given.map((name) => [name, fieldValue(name, data.get(name))]);
  return { ...unresolved(), ...Object.fromEntries(fields) };
}

export interface Places {
  /** The folder of the preflight records. */
  records?: string;
  suite?: string;
}

/** The profile of a task that passed its preflight. Raises Unsupported when it has not. */
export function load(task: string, { records = RECORDS, suite = SUITE }: Places = {}): Profile {
  const path = posixPath(recordPath(task, records));
  if (!pathIsFile(path)) {
    throw unsupported(`No preflight record for ${nameOf(task)}. Run ./preflight first.`);
  }
  const data = pyJsonLoads(pathReadText(path));
  if (!pyEq(pyGet(data, "status"), "supported")) {
    const reasons = pyGet(data, "reasons");
    const why = pyJoin("; ", pyTruthy(reasons) ? reasons : ["no reason recorded"]);
    throw unsupported(`Preflight did not approve ${pyStr(pyGet(data, "task"))}: ${why}`);
  }
  if (!(data instanceof PyDict)) throw new Error("a preflight record that is no dict");
  requireFields(data);
  const stale = staleField(data, resolve(task, suite));
  if (stale === "revision") throw unsupported("Preflight record lacks a source revision");
  if (stale !== null) {
    throw unsupported(`Preflight record is stale for ${stale}; rerun ./preflight`);
  }
  return profileFrom(data);
}
