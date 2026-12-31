/**
 * Behavior files: one small file per behavior that points to the rule sentence,
 * the check and the tests, which stay where they are.
 *
 * A file is in the open Agent Behavior format: `name`, `description`, optional
 * `license` and `metadata`, then free Markdown for people who review what an
 * agent did. Minsky's pointers live under `metadata.minsky`. The specification
 * was read at commit 1866cffb530c93412719b7d3e243612a11bedf97:
 * https://github.com/braintrustdata/agentbehavior/blob/1866cffb530c93412719b7d3e243612a11bedf97/docs/specification.mdx
 *
 * Nothing here reads a disk or starts a process. Callers pass in the files.
 */

import { parse as parseYaml } from "yaml";
import { FILE_KINDS } from "./enforcement-audit";
import { getEnforcement } from "./enforcement-mapping";
import type { EnforcementMechanism } from "./enforcement-types";
import {
  SCENARIO_LIST,
  readMeasured,
  readScenarios,
  resolveScenarios,
  type MeasuredResult,
} from "./behaviors-measures";
import {
  GENERATE_COMMAND_HINT,
  hookRegistration,
  isPipelineStep,
  tableFilesNotRead,
  type HookRegistration,
} from "./rule-bundles";

type FileKind = (typeof FILE_KINDS)[number];
type Mapping = Record<string, unknown>;

export const BEHAVIOR_FILE_NAME = "BEHAVIOR.md";
/** Where Minsky keeps the files. */
export const BEHAVIORS_SOURCE_DIR = ".minsky/behaviors";
/** The folder the format requires. Git ignores it here, so only a copy goes there. */
export const BEHAVIORS_EXPORT_DIR = ".agents/behaviors";
export const CLAUDE_SETTINGS = ".claude/settings.json";
export const CODEX_HOOK_LIST = ".codex/hooks.json";

const NAME_MAX = 64;
const DESCRIPTION_MAX = 1024;

/** Project files by project-relative path with forward slashes. */
export interface BehaviorFiles {
  /** Names of the folders directly inside a folder; empty when it is missing. */
  listFolders(dir: string): string[];
  /** The text of a file, or null when there is no such file. */
  read(path: string): string | null;
}

export type GuidancePointer =
  | { kind: "rule"; name: string; file: string; quote: string }
  | { kind: "skill"; name: string; file: string };

/**
 * `claude-hook`: a hook that is a command of its own in the client's settings.
 * `dispatched-guard`: a guard that a guard dispatcher runs under a guard name.
 * `pre-commit-step`: one step of the git pre-commit pipeline.
 */
export type CheckKind = "eslint" | "claude-hook" | "dispatched-guard" | "pre-commit-step";

export interface CheckPointer {
  kind: CheckKind;
  /** Entry id in the rule-to-check list (./enforcement-mapping.ts). */
  entry: string;
  file: string;
  /** How the check is run, in plain words. */
  run: string;
  /** For a lint check, the file kinds it is meant to cover. */
  fileKinds?: FileKind[];
}

export interface Behavior {
  name: string;
  description: string;
  license?: string;
  /** Project-relative path of the file. */
  location: string;
  /** The Markdown after the header. */
  body: string;
  /** The whole file as read. An exported copy is this text. */
  source: string;
  guidance: GuidancePointer[];
  checks: CheckPointer[];
  tests: string[];
  /** One line, present where a check covers less than its sentence, or there is none. */
  coverage?: string;
  /** Names of benchmark behaviors (./behaviors-measures.ts); absent is none. */
  scenarios?: string[];
  measured?: MeasuredResult[];
}

/** A behavior file that cannot be loaded. The message starts with the file's path. */
export class BehaviorFileError extends Error {
  constructor(location: string, problem: string) {
    super(`${location}: ${problem}`);
    this.name = "BehaviorFileError";
  }
}

/**
 * The format's structural checks, in the order of its specification
 * ("Structural validity"). The wording is ours.
 */
export const STRUCTURAL_CHECKS = [
  { id: "location", requires: "is a folder under the behaviors folder" },
  { id: "file", requires: `holds ${BEHAVIOR_FILE_NAME}` },
  { id: "frontmatter", requires: "starts with a header between two --- lines" },
  { id: "mapping", requires: "has a header that is a YAML mapping" },
  { id: "name-present", requires: "has a name that is not empty" },
  { id: "name-length", requires: `has a name of at most ${NAME_MAX} characters` },
  { id: "name-characters", requires: "has a name of lowercase letters, digits and hyphens only" },
  { id: "name-edges", requires: "has a name with no hyphen at either end" },
  { id: "name-folder", requires: "has the folder's name as its name" },
  { id: "description-present", requires: "has a description that is not empty" },
  {
    id: "description-length",
    requires: `has a description of at most ${DESCRIPTION_MAX} characters`,
  },
  { id: "metadata", requires: "has a mapping as metadata, if it has metadata" },
] as const;

export type StructuralCheckId = (typeof STRUCTURAL_CHECKS)[number]["id"];

const isMapping = (value: unknown): value is Mapping =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const filled = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value : null;

function splitHeader(text: string): { yaml: string; body: string } | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  return match ? { yaml: match[1] ?? "", body: text.slice(match[0].length) } : null;
}

function parseHeader(yaml: string): unknown {
  try {
    return parseYaml(yaml);
  } catch {
    // intentional-swallow: a header that is not YAML is reported as "not a mapping"
    return undefined;
  }
}

interface Inspection {
  problems: StructuralCheckId[];
  text: string | null;
  body: string;
  header: Mapping | null;
}

function inspect(files: BehaviorFiles, directory: string, under: string): Inspection {
  const folder = directory.split("/").pop() ?? "";
  const parent = directory.slice(0, Math.max(0, directory.length - folder.length - 1));
  const text = files.read(`${directory}/${BEHAVIOR_FILE_NAME}`);
  const split = text === null ? null : splitHeader(text);
  const parsed = split === null ? undefined : parseHeader(split.yaml);
  const header = isMapping(parsed) ? parsed : null;
  const name = header === null ? null : filled(header["name"]);
  const description = header === null ? null : filled(header["description"]);
  const metadata = header?.["metadata"];

  // A check that depends on an earlier one passes when the earlier one fails,
  // so a broken file is reported once, at the first thing wrong with it.
  const failed: Record<StructuralCheckId, boolean> = {
    location:
      !(parent === under || parent.endsWith(`/${under}`)) ||
      !files.listFolders(parent).includes(folder),
    file: text === null,
    frontmatter: text !== null && split === null,
    mapping: split !== null && header === null,
    "name-present": header !== null && name === null,
    "name-length": name !== null && name.length > NAME_MAX,
    "name-characters": name !== null && !/^[a-z0-9-]+$/.test(name),
    "name-edges": name !== null && (name.startsWith("-") || name.endsWith("-")),
    "name-folder": name !== null && name !== folder,
    "description-present": header !== null && description === null,
    "description-length": description !== null && description.length > DESCRIPTION_MAX,
    metadata: metadata !== undefined && !isMapping(metadata),
  };
  return {
    problems: STRUCTURAL_CHECKS.map((check) => check.id).filter((id) => failed[id]),
    text,
    body: split?.body ?? "",
    header,
  };
}

/**
 * The structural checks a behavior folder fails; empty when it is valid.
 * `under` is the folder behaviors must lie in: the format's own by default.
 */
export function structuralProblems(
  files: BehaviorFiles,
  directory: string,
  under: string = BEHAVIORS_EXPORT_DIR
): StructuralCheckId[] {
  return inspect(files, directory, under).problems;
}

const GUIDANCE_FIELDS = {
  rule: ["kind", "name", "file", "quote"],
  skill: ["kind", "name", "file"],
} as const;

const HOOK_FIELDS = ["kind", "entry", "file", "run"] as const;

// The guard's name and the step's name are not fields: they stand in the entry
// of the rule-to-check list, and whether the check is registered is computed.
const CHECK_FIELDS: Record<CheckKind, readonly string[]> = {
  eslint: [...HOOK_FIELDS, "fileKinds"],
  "claude-hook": HOOK_FIELDS,
  "dispatched-guard": HOOK_FIELDS,
  "pre-commit-step": HOOK_FIELDS,
};

const POINTER_KEYS: readonly string[] = [
  "guidance",
  "checks",
  "tests",
  "coverage",
  "scenarios",
  "measured",
];

const known = (names: readonly string[]) => `(known: ${names.join(", ")})`;

/** Readers that refuse instead of dropping what they do not know. */
function pointerReader(location: string) {
  const fail = (problem: string): never => {
    throw new BehaviorFileError(location, problem);
  };
  const text = (value: unknown, where: string): string =>
    filled(value) ?? fail(`${where} must be a text that is not empty`);
  const list = (value: unknown, where: string): unknown[] =>
    Array.isArray(value) ? value : fail(`${where} must be a list`);
  const pointer = <K extends string>(
    value: unknown,
    where: string,
    what: string,
    fieldsByKind: Record<K, readonly string[]>
  ): { kind: K; fields: Mapping } => {
    if (!isMapping(value)) return fail(`${where} must be a mapping`);
    const kinds = Object.keys(fieldsByKind) as K[];
    const kind = kinds.find((candidate) => candidate === value["kind"]);
    if (kind === undefined) {
      return fail(
        `${where} has the unknown ${what} kind "${String(value["kind"])}" ${known(kinds)}`
      );
    }
    const fields = fieldsByKind[kind];
    const stray = Object.keys(value).find((field) => !fields.includes(field));
    if (stray !== undefined) {
      return fail(`${where} has the unknown field "${stray}" for kind "${kind}" ${known(fields)}`);
    }
    return { kind, fields: value };
  };
  return { fail, text, list, pointer };
}

function readPointers(
  location: string,
  header: Mapping
): Pick<Behavior, "guidance" | "checks" | "tests" | "coverage" | "scenarios" | "measured"> {
  const read = pointerReader(location);
  const metadata = header["metadata"];
  const minsky = isMapping(metadata) ? metadata["minsky"] : undefined;
  if (!isMapping(minsky)) {
    return read.fail("metadata.minsky is missing or is not a mapping; it holds the pointers");
  }
  const stray = Object.keys(minsky).find((key) => !POINTER_KEYS.includes(key));
  if (stray !== undefined) {
    read.fail(`metadata.minsky has the unknown key "${stray}" ${known(POINTER_KEYS)}`);
  }

  const guidance = read.list(minsky["guidance"], "guidance").map((value, i): GuidancePointer => {
    const where = `guidance[${i}]`;
    const { kind, fields } = read.pointer(value, where, "guidance", GUIDANCE_FIELDS);
    const name = read.text(fields["name"], `${where}.name`);
    const file = read.text(fields["file"], `${where}.file`);
    return kind === "rule"
      ? { kind, name, file, quote: read.text(fields["quote"], `${where}.quote`) }
      : { kind, name, file };
  });
  if (guidance.length === 0) read.fail("guidance must name at least one rule or skill");

  const checks = read.list(minsky["checks"], "checks").map((value, i): CheckPointer => {
    const where = `checks[${i}]`;
    const { kind, fields } = read.pointer(value, where, "check", CHECK_FIELDS);
    const fileKinds =
      fields["fileKinds"] === undefined
        ? undefined
        : read
            .list(fields["fileKinds"], `${where}.fileKinds`)
            .map(
              (value) =>
                FILE_KINDS.find((kind) => kind === value) ??
                read.fail(
                  `${where}.fileKinds has the unknown file kind "${String(value)}" ${known(FILE_KINDS)}`
                )
            );
    return {
      kind,
      entry: read.text(fields["entry"], `${where}.entry`),
      file: read.text(fields["file"], `${where}.file`),
      run: read.text(fields["run"], `${where}.run`),
      ...(fileKinds ? { fileKinds } : {}),
    };
  });

  const tests = read
    .list(minsky["tests"], "tests")
    .map((value, i) => read.text(value, `tests[${i}]`));

  const coverage = minsky["coverage"];
  if (coverage !== undefined && (filled(coverage) === null || String(coverage).includes("\n"))) {
    read.fail("coverage must be one line of text");
  }
  return {
    guidance,
    checks,
    tests,
    ...(typeof coverage === "string" ? { coverage } : {}),
    scenarios: readScenarios(minsky["scenarios"], read),
    measured: readMeasured(minsky["measured"], read),
  };
}

/**
 * Every behavior file under a folder, sorted by name. Throws a BehaviorFileError
 * for a file that fails a structural check or holds a pointer it does not know:
 * a file is loaded whole or not at all.
 */
export function loadBehaviors(
  files: BehaviorFiles,
  dir: string = BEHAVIORS_SOURCE_DIR
): Behavior[] {
  return [...files.listFolders(dir)].sort().map((folder): Behavior => {
    const directory = `${dir}/${folder}`;
    const location = `${directory}/${BEHAVIOR_FILE_NAME}`;
    const { problems, text, body, header } = inspect(files, directory, dir);
    if (problems.length > 0 || text === null || header === null) {
      const failed = STRUCTURAL_CHECKS.filter((check) => problems.includes(check.id));
      throw new BehaviorFileError(
        location,
        `fails the format's structural checks: ${failed
          .map((check) => `${check.id} (${check.requires})`)
          .join("; ")}`
      );
    }
    const license = filled(header["license"]);
    return {
      name: String(header["name"]),
      description: String(header["description"]),
      ...(license === null ? {} : { license }),
      location,
      body: body.trim(),
      source: text,
      ...readPointers(location, header),
    };
  });
}

/** The copy of each behavior for the folder the format requires. */
export function behaviorExportFiles(
  behaviors: readonly Behavior[]
): Array<{ path: string; content: string }> {
  return behaviors.map((behavior) => ({
    path: `${BEHAVIORS_EXPORT_DIR}/${behavior.name}/${BEHAVIOR_FILE_NAME}`,
    content: behavior.source,
  }));
}

export interface PartStatus {
  label: string;
  file: string;
  found: boolean;
  detail: string;
}

/**
 * `registered` and `listed` mean that a generated file holds the hook's script as
 * a command on the event the hook needs. Neither means the check has been seen to
 * refuse anything, and for Codex the entry also needs a person's approval there
 * that is not read here.
 */
export interface BehaviorCheckStatus extends PartStatus {
  /**
   * Whether the Claude Code settings register the hook; null for a lint check and
   * for a pre-commit step. For a guard of a dispatcher: the dispatcher is such a
   * command and the table beside its script names the guard.
   */
  claude: "registered" | "not registered" | typeof TABLE_NOT_FOUND | null;
  /** Whether the generated Codex hook list holds the hook, by the same two conditions. */
  codex: "listed" | "not listed" | typeof TABLE_NOT_FOUND;
  /** Whether the pre-commit pipeline names the step; null for every other kind. */
  preCommit: "registered" | "not registered" | null;
  /**
   * Set when a client's state is "table not found": which files of the dispatcher's table
   * are missing or unreadable, and the command that produces them. Nothing was compared.
   */
  notLooked?: string;
}

/** The dispatcher is registered and its table could not be read whole: no answer about the guard. */
const TABLE_NOT_FOUND = "table not found";

export interface BehaviorStatus {
  name: string;
  location: string;
  guidance: PartStatus[];
  checks: BehaviorCheckStatus[];
  tests: PartStatus[];
  coverage: string | null;
  scenarios: PartStatus[];
  /** As written in the file. No part is found or not found because of it. */
  measured: MeasuredResult[];
}

const squash = (text: string): string => text.replace(/\s+/g, " ").trim();

/** How often a rule text holds a sentence, treating any run of white space as one space. */
export function countQuote(text: string, quote: string): number {
  const sentence = squash(quote);
  return sentence === "" ? 0 : squash(text).split(sentence).length - 1;
}

/**
 * The check of one kind behind an entry id of the rule-to-check list, or
 * undefined when the entry has none of that kind. A lint check has none here.
 */
export type HookLookup = (entry: string, kind: CheckKind) => EnforcementMechanism | undefined;

/** Which entry of the list is a check of each kind. */
const IS_KIND: Record<CheckKind, (check: EnforcementMechanism) => boolean> = {
  eslint: () => false,
  "claude-hook": (check) => check.type === "claude-code-hook" && !check.dispatcherGuard,
  "dispatched-guard": (check) => check.type === "claude-code-hook" && !!check.dispatcherGuard,
  "pre-commit-step": (check) => check.type === "git-hook" && !!check.pipelineStep,
};

const hookInList: HookLookup = (entry, kind) =>
  getEnforcement(entry)?.mechanisms.find(IS_KIND[kind]);

/** Where the generated copies of the hooks lie for Codex, its dispatcher tables among them. */
const CODEX_HOOKS_DIR = ".codex/hooks";

/**
 * A settings file or hook list as the list of parsed files that `isRegistered`
 * reads; empty when the file is missing or is not JSON.
 */
function parsedJson(text: string | null): unknown[] {
  if (text === null) return [];
  try {
    const parsed: unknown = JSON.parse(text);
    return [parsed];
  } catch {
    // intentional-swallow: a file that is not JSON registers no hook
    return [];
  }
}

/**
 * Where the compile writes: a file missing from one of these is generated, not moved. A list
 * kept by hand from the compile targets' output paths, not read from them. `.claude/settings.json`
 * is not among them: no compile target writes it.
 */
const GENERATED_LOCATIONS = [
  ".claude/rules/",
  ".claude/skills/",
  ".claude/agents/",
  ".claude/hooks/",
  ".cursor/rules/",
  ".agents/",
  ".codex/hooks/",
  ".codex/agents/",
];
const GENERATED_FILES = ["CLAUDE.md", "AGENTS.md", CODEX_HOOK_LIST, ".codex/hooks.withheld.md"];

/** For a missing file the compile writes: the command that produces it. "" for any other. */
export function howToGet(file: string): string {
  const generated =
    GENERATED_FILES.includes(file) || GENERATED_LOCATIONS.some((dir) => file.startsWith(dir));
  return generated
    ? `It is a generated file, missing or not yet written: ${GENERATE_COMMAND_HINT} produces it. `
    : "";
}

/**
 * Whether each pointer of a behavior resolves in the files given.
 *
 * A hook counts as registered, or listed, by `isRegistered` of ./rule-bundles.ts:
 * its script is a command on the event the rule-to-check list records for it, and
 * hooks are not switched off in that file. The Codex hook list has the shape of a
 * Claude Code settings file, so the one function reads both.
 *
 * For a guard of a dispatcher whose table could not be read whole, the client's
 * state is "table not found" and `notLooked` says which file and which command:
 * that is no answer about the guard, and `couldNotLook` is then true.
 */
export function resolveBehavior(
  behavior: Behavior,
  files: BehaviorFiles,
  hookOf: HookLookup = hookInList
): BehaviorStatus {
  const repair = `Edit ${behavior.location} if the file has moved or the rule was reworded.`;
  const there = (label: string, file: string): PartStatus =>
    files.read(file) === null
      ? { label, file, found: false, detail: `${file} is not there. ${howToGet(file)}${repair}` }
      : { label, file, found: true, detail: "The file is there." };

  const guidance = behavior.guidance.map((pointer): PartStatus => {
    const label = `${pointer.kind} ${pointer.name}`;
    const text = files.read(pointer.file);
    if (text === null || pointer.kind === "skill") return there(label, pointer.file);
    const count = countQuote(text, pointer.quote);
    return count === 1
      ? { label, file: pointer.file, found: true, detail: "Holds the quoted sentence once." }
      : {
          label,
          file: pointer.file,
          found: false,
          detail: `Holds the quoted sentence ${count} times, not once: "${pointer.quote}". ${repair}`,
        };
  });

  const claudeSettings = parsedJson(files.read(CLAUDE_SETTINGS));
  const codexList = parsedJson(files.read(CODEX_HOOK_LIST));
  const read = (path: string): string | null => files.read(path);
  const checks = behavior.checks.map((pointer): BehaviorCheckStatus => {
    const part = there(`${pointer.kind} ${pointer.entry}`, pointer.file);
    const check = pointer.kind === "eslint" ? undefined : hookOf(pointer.entry, pointer.kind);
    if (pointer.kind === "pre-commit-step") {
      const named = check !== undefined && isPipelineStep(check, read);
      return {
        ...part,
        claude: null,
        codex: "not listed",
        preCommit: named ? "registered" : "not registered",
      };
    }
    const unread: string[] = [];
    const lookUp = (settings: unknown[], hooksDir?: string): HookRegistration => {
      if (check === undefined) return "not registered";
      const registration = hookRegistration(check, settings, read, hooksDir);
      if (registration === TABLE_NOT_FOUND) unread.push(tableFilesNotRead(check, read, hooksDir));
      return registration;
    };
    const claude = lookUp(claudeSettings);
    const codex = lookUp(codexList, CODEX_HOOKS_DIR);
    const asClaude =
      claude === "registered" || claude === TABLE_NOT_FOUND ? claude : "not registered";
    return {
      ...part,
      claude: pointer.kind === "eslint" ? null : asClaude,
      codex: codex === "registered" ? "listed" : codex === TABLE_NOT_FOUND ? codex : "not listed",
      preCommit: null,
      ...(unread.length === 0
        ? {}
        : {
            notLooked:
              `The dispatcher's table of guards could not be read whole (missing or ` +
              `unreadable: ${unread.join(", ")}), so whether it names this guard was not ` +
              `compared. The table is generated: ${GENERATE_COMMAND_HINT} produces it.`,
          }),
    };
  });

  return {
    name: behavior.name,
    location: behavior.location,
    guidance,
    checks,
    tests: behavior.tests.map((file) => there("test", file)),
    coverage: behavior.coverage ?? null,
    scenarios: resolveScenarios(
      behavior.scenarios ?? [],
      behavior.guidance.flatMap((pointer) => (pointer.kind === "rule" ? [pointer.quote] : [])),
      behavior.scenarios?.length ? files.read(SCENARIO_LIST) : null
    ),
    measured: behavior.measured ?? [],
  };
}

/** True when a part has at least one pointer and every one resolves. */
export const partFound = (parts: readonly PartStatus[]): boolean =>
  parts.length > 0 && parts.every((part) => part.found);

/**
 * A behavior without a check is advice: it may have no tests, and then a
 * scenario is what tests it.
 */
export const allPartsFound = (status: BehaviorStatus): boolean => {
  const advice = status.checks.length === 0;
  const tested =
    status.tests.length === 0 ? advice && status.scenarios.length > 0 : partFound(status.tests);
  return (
    partFound(status.guidance) &&
    (advice || partFound(status.checks)) &&
    tested &&
    status.scenarios.every((part) => part.found)
  );
};

/** True when a check's registration could not be looked up, so the status is not a full answer. */
export const couldNotLook = (status: BehaviorStatus): boolean =>
  status.checks.some((check) => check.notLooked !== undefined);
