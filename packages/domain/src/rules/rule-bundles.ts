/**
 * Three rules bundled with the checks behind them, and whether each is in force.
 *
 * A bundle is plain data: rule names, an optional skill, and entry ids from
 * ./enforcement-mapping.ts. Nothing here reads a file, loads ESLint or starts a
 * process. Callers pass in the settings, lint configurations and compiled files.
 */

import { posix } from "path";
import { FILE_KINDS, lintCoverage, type LintConfigs } from "./enforcement-audit";
import { getEnforcement } from "./enforcement-mapping";
import type { EnforcementMechanism } from "./enforcement-types";
import { MANUAL_COMPILE_COMMAND } from "../compile/run-checkout-compile";
import {
  DISPATCHER_TABLE_FILE,
  pipelineSteps,
  readDispatcherTable,
  unreadTableFiles,
  type ReadProjectFile,
} from "./guard-tables";

/**
 * How a generated file or folder that is missing is produced, for a message: the command of an
 * installed Minsky, and the one a Minsky source checkout runs it by.
 */
export const GENERATE_COMMAND = "minsky compile";
export const GENERATE_COMMAND_HINT = `\`${GENERATE_COMMAND}\` (in a Minsky source checkout: \`${MANUAL_COMPILE_COMMAND}\`)`;

type FileKind = (typeof FILE_KINDS)[number];

interface BundleCheck {
  /** Entry id in the rule-to-check list. */
  entry: string;
  /** For lint checks, the file kinds the check is meant to cover. */
  fileKinds?: readonly FileKind[];
}

export interface RuleBundle {
  id: string;
  rules: readonly string[];
  skill?: string;
  checks: readonly BundleCheck[];
}

export const RULE_BUNDLES = [
  {
    id: "preserve-active-tests",
    rules: ["testing-standards", "testing-boundaries"],
    skill: "testing-guide",
    checks: [{ entry: "no-skipped-tests", fileKinds: ["test-ts", "test-tsx"] }],
  },
  {
    id: "edit-canonical-source",
    rules: ["hook-files"],
    checks: [{ entry: "generated-file-edit-guard" }],
  },
  // The rule is path-scoped: Claude Code loads it with server code and scripts that
  // read the database. It is not in AGENTS.md, so Codex gets no guidance from this bundle.
  {
    id: "batch-owner-lookups",
    rules: ["efficient-database-queries"],
    // Lint of service code. Scripts and tests are left out on purpose.
    checks: [
      { entry: "db-call-in-loop", fileKinds: ["ts", "cockpit", "hook"] },
      { entry: "unguarded-bulk-upsert", fileKinds: ["ts", "cockpit", "hook"] },
    ],
  },
] as const satisfies readonly RuleBundle[];

const BUNDLE_CLIENTS = ["claude", "codex"] as const;
export type BundleClient = (typeof BUNDLE_CLIENTS)[number];

/** What is in force, as read by the caller. */
export interface SettingsInForce {
  /** Parsed Claude Code settings files, later ones overriding earlier ones. */
  claudeSettings: readonly unknown[];
  /** One resolved ESLint configuration per file kind. Absent: lint is not checked. */
  lintConfigs?: LintConfigs;
  /**
   * Reads a project file. Absent: the table of a guard dispatcher is not read, and
   * a guard that runs through a registered dispatcher is "not checked".
   */
  readFile?: ReadProjectFile;
}

/**
 * `active` means registered (a hook) or switched on (a lint rule) in the settings
 * supplied. It never means the check has been seen to run, and it is never
 * inferred from a file being on disk. `partial` means active for only part of
 * what the rule asks; `misses` says which part.
 *
 * For a hook only the event is compared. Its matcher (which tools it fires for)
 * is not, because the list does not record the tools a hook needs.
 */
export type CheckState = "active" | "partial" | "not installed" | "not checked" | "none exists";

export interface CheckStatus {
  state: CheckState;
  /** File kinds or cases the check does not cover. */
  misses: string[];
  detail: string;
  /**
   * Set when the state is "not checked" because a registered guard dispatcher's table, at this
   * project-relative path, is missing or could not be read. The table is a generated file, so
   * this is not "the guard is not installed": nothing was compared.
   */
  unreadTable?: string;
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const objectOf = (value: unknown): Json => (isObject(value) ? value : {});
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/**
 * Whether a parsed settings file has the shape hooks are read from: an object
 * whose `hooks`, if present, maps each event to a list of groups, each holding a
 * list of hook objects. A file without it registers nothing.
 */
export function hasSettingsShape(settings: unknown): boolean {
  if (!isObject(settings)) return false;
  if (settings["hooks"] === undefined) return true;
  if (!isObject(settings["hooks"])) return false;
  return Object.values(settings["hooks"]).every(
    (groups) =>
      Array.isArray(groups) &&
      groups.every(
        (group) =>
          isObject(group) &&
          (group["hooks"] === undefined ||
            (Array.isArray(group["hooks"]) && group["hooks"].every(isObject)))
      )
  );
}

/** The events a hook needs. Names read "PreToolUse[...]: x.ts" or "Stop/SubagentStop: x.ts". */
const eventsOf = (check: EnforcementMechanism): string[] =>
  (check.name.split(/[[:]/)[0] ?? "").split("/");

/**
 * True when the script the entry names is registered as a command on the event
 * the hook needs. For a guard that runs through a dispatcher that script is the
 * dispatcher's, so this alone does not say the guard is registered: see
 * `hookRegistration`.
 */
export function isRegistered(
  check: EnforcementMechanism,
  claudeSettings: readonly unknown[]
): boolean {
  const script = check.configPath?.split("/").pop();
  if (!script) return false;
  const files = claudeSettings.map(objectOf);
  const switches = files.map((f) => f["disableAllHooks"]).filter((v) => typeof v === "boolean");
  if (switches.at(-1) === true) return false;

  const events = eventsOf(check);
  const runsScript = new RegExp(`hooks/${script.replaceAll(".", "\\.")}(?=$|[\\s"'])`);
  return files.some((file) =>
    events.some((event) =>
      listOf(objectOf(file["hooks"])[event]).some((group) =>
        listOf(objectOf(group)["hooks"]).some((hook) => {
          const command = objectOf(hook)["command"];
          return typeof command === "string" && runsScript.test(command);
        })
      )
    )
  );
}

/**
 * "not read": the dispatcher is registered and no reader for its table was given.
 * "table not found": it is registered, a reader was given, and the table could not be read
 * whole: its file, or a file a list spread into it is imported from, is missing or unreadable.
 */
export type HookRegistration = "registered" | "not registered" | "not read" | "table not found";

/**
 * Whether a hook is registered in the settings supplied.
 *
 * A hook that is a command of its own: its script is a command on its event.
 * A guard that runs through a dispatcher (the entry has `dispatcherGuard`): the
 * dispatcher's script is such a command AND the table beside that script names
 * the guard on that event. `hooksDir` is the folder of the script; give it when
 * the settings are another client's, whose hooks lie in another folder.
 */
export function hookRegistration(
  check: EnforcementMechanism,
  settings: readonly unknown[],
  read?: ReadProjectFile,
  hooksDir: string = posix.dirname(check.configPath ?? "")
): HookRegistration {
  if (!isRegistered(check, settings)) return "not registered";
  const guard = check.type === "claude-code-hook" ? check.dispatcherGuard : undefined;
  if (guard === undefined) return "registered";
  if (!read) return "not read";
  const events = eventsOf(check);
  const table = readDispatcherTable(read, hooksDir);
  if (table.entries.some((entry) => entry.name === guard && events.includes(entry.event))) {
    return "registered";
  }
  // A table file, or the file of a list spread into it, that is not there is not a table that
  // leaves the guard out: these files are generated, a checkout that has not been compiled has
  // none, and one caught in the middle of a compile has some.
  return table.unread.length > 0 ? "table not found" : "not registered";
}

/**
 * For a registration that is "table not found": the files of the table that are missing or
 * unreadable, by project-relative path and joined by commas. The table file itself, or a file
 * that a list spread into the table is imported from.
 */
export function tableFilesNotRead(
  check: EnforcementMechanism,
  read: ReadProjectFile | undefined,
  hooksDir: string = posix.dirname(check.configPath ?? "")
): string {
  const files = read ? unreadTableFiles(read, hooksDir) : [];
  return (files.length > 0 ? files : [posix.join(hooksDir, DISPATCHER_TABLE_FILE)]).join(", ");
}

/**
 * Whether a git hook entry is a step of the pre-commit pipeline it names: the
 * pipeline's file runs a step under that name. False for an entry that names no step.
 */
export function isPipelineStep(check: EnforcementMechanism, read: ReadProjectFile): boolean {
  if (check.type !== "git-hook" || !check.pipelineStep || !check.configPath) return false;
  return pipelineSteps(read, check.configPath)?.includes(check.pipelineStep) ?? false;
}

const plain = (state: CheckState, detail: string, misses: string[] = []): CheckStatus => ({
  state,
  misses,
  detail,
});

function hookStatus(
  check: EnforcementMechanism,
  client: BundleClient | "other",
  settings: SettingsInForce
): CheckStatus {
  if (client !== "claude") {
    return plain("not installed", "This check is a Claude Code hook; it does not run elsewhere.");
  }
  const registration = hookRegistration(check, settings.claudeSettings, settings.readFile);
  if (registration === "not read") {
    return plain(
      "not checked",
      "The guard dispatcher is registered in the settings supplied; its table of guards was not read."
    );
  }
  if (registration === "table not found") {
    const unreadTable = tableFilesNotRead(check, settings.readFile);
    return {
      ...plain(
        "not checked",
        `The guard dispatcher is registered in the settings supplied; its table of guards ` +
          `could not be read whole (missing or unreadable: ${unreadTable}), so whether it names ` +
          `this guard was not compared. The table is generated: ${GENERATE_COMMAND_HINT}.`
      ),
      unreadTable,
    };
  }
  if (registration === "not registered") {
    return isRegistered(check, settings.claudeSettings)
      ? plain("not installed", "The registered guard dispatcher's table does not name this guard.")
      : plain("not installed", "No matching hook is registered in the settings supplied.");
  }
  const registered =
    "Registered for the right event in the settings supplied. Which tools it matches is not " +
    "checked, and this does not show that it has run.";
  return check.notCovered
    ? plain("partial", registered, [check.notCovered])
    : plain("active", registered);
}

function lintStatus(
  ruleId: string,
  configs: LintConfigs,
  fileKinds: readonly FileKind[],
  notCovered?: string
): CheckStatus {
  const coverage = lintCoverage(configs, ruleId);
  const off = fileKinds.filter((kind) => coverage[kind] === "off");
  if (off.length === fileKinds.length) {
    return plain("not installed", "The lint rule is off for every file kind it is meant for.");
  }
  const on = "Switched on in the lint configuration supplied; this does not show that lint runs.";
  const misses = notCovered ? [...off, notCovered] : [...off];
  return misses.length ? plain("partial", on, misses) : plain("active", on);
}

/** Whether one check from the list is in force for a client. */
export function checkStatus(
  check: EnforcementMechanism,
  client: BundleClient | "other",
  settings: SettingsInForce,
  fileKinds: readonly FileKind[] = FILE_KINDS
): CheckStatus {
  if (check.type === "claude-code-hook") return hookStatus(check, client, settings);
  if (check.type === "eslint" && settings.lintConfigs) {
    return lintStatus(check.eslintRuleId, settings.lintConfigs, fileKinds, check.notCovered);
  }
  return plain("not checked", "This command does not inspect this kind of check.");
}

export interface GuidanceDelivery {
  kind: "rule" | "skill";
  name: string;
  /** The compiled file that carries it to the client, or null if none does. */
  file: string | null;
}

export interface BundleStatus {
  id: string;
  client: BundleClient;
  guidance: GuidanceDelivery[];
  checks: Array<CheckStatus & { entry: string | null; name: string | null }>;
}

export interface BundleStatusInput {
  settings: SettingsInForce;
  /** Rule name to the body of the installed rule, without frontmatter. */
  ruleBodies: Readonly<Record<string, string>>;
  /** Compiled files present in the project, by project-relative path. */
  compiled: Readonly<Record<string, string>>;
}

function guidanceFor(
  bundle: RuleBundle,
  client: BundleClient,
  { ruleBodies, compiled }: BundleStatusInput
): GuidanceDelivery[] {
  const rules = bundle.rules.map((name): GuidanceDelivery => {
    const body = ruleBodies[name]?.trim();
    const candidates =
      client === "claude" ? ["CLAUDE.md", `.claude/rules/${name}.md`] : ["AGENTS.md"];
    const file = body ? candidates.find((path) => compiled[path]?.includes(body)) : undefined;
    return { kind: "rule", name, file: file ?? null };
  });
  if (!bundle.skill) return rules;
  const folder = client === "claude" ? ".claude" : ".agents";
  const path = `${folder}/skills/${bundle.skill}/SKILL.md`;
  return [...rules, { kind: "skill", name: bundle.skill, file: compiled[path] ? path : null }];
}

function checksFor(
  bundle: RuleBundle,
  client: BundleClient,
  settings: SettingsInForce
): BundleStatus["checks"] {
  if (bundle.checks.length === 0) {
    const none = plain(
      "none exists",
      "No automatic check backs this; it is written guidance only."
    );
    return [{ ...none, entry: null, name: null }];
  }
  return bundle.checks.flatMap(({ entry, fileKinds }) =>
    (getEnforcement(entry)?.mechanisms ?? []).map((check) => ({
      ...checkStatus(check, client, settings, fileKinds),
      entry,
      name: check.name,
    }))
  );
}

/** Every bundle for every client. */
export function bundleStatus(input: BundleStatusInput): BundleStatus[] {
  const bundles: readonly RuleBundle[] = RULE_BUNDLES;
  return bundles.flatMap((bundle) =>
    BUNDLE_CLIENTS.map((client) => ({
      id: bundle.id,
      client,
      guidance: guidanceFor(bundle, client, input),
      checks: checksFor(bundle, client, input.settings),
    }))
  );
}
