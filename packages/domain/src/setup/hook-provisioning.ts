/**
 * Observability-hook provisioning for Minsky-managed projects (mt#3499).
 *
 * `minsky init` makes a project Minsky-managed; until this module, that did not
 * make it OBSERVABLE. Attach (mt#3095) and presence (mt#3201) both key on a
 * `conversation_run_state` row, and that row is only written by a hook — which
 * only existed in the Minsky repo's own `.claude/settings.json`. A project
 * initialized anywhere else read `UNKNOWN` and was refused.
 *
 * ## The product/plant split (beyond-Minsky RFC amendment 2026-08-01 §2)
 *
 * This repo's ~45 registered hooks are its own development policy — merge
 * gates, spec-read checks, dispatch guards. They are PLANT: they encode how
 * Minsky is built and would be meaningless or hostile in someone else's
 * project. {@link OBSERVABILITY_BASELINE_HOOKS} is the PRODUCT tier: the
 * minimal set that makes a project observable to its own operator's cockpit,
 * authored for that purpose. Rules already have this split (init's curated
 * template list in `init/rule-templates.ts`); this gives hooks the same one.
 *
 * ## Why the files live outside the target repo
 *
 * Claude Code's settings docs distinguish `.claude/settings.json` ("checked
 * into source control and shared with your team") from
 * `.claude/settings.local.json` ("not checked in, useful for personal
 * preferences"). The baseline POSTs to the operator's OWN cockpit daemon on
 * 127.0.0.1, so it is personal instrumentation, not team policy — it registers
 * in the local file. The hook FILES follow the registration: they install into
 * a Minsky-owned state directory rather than the user's repo, so provisioning
 * writes nothing a user would commit, needs no gitignore management, and has
 * no in-repo copy that can drift. One shared copy serves every project, since
 * the baseline is identical for all of them.
 *
 * @see mt#3503 — closed the baseline's dependency graph; these files import
 *   nothing outside the hooks directory, which is what makes them runnable
 *   from an arbitrary install path.
 */

import * as path from "path";
import * as os from "os";
import { existsSync } from "fs";
import { resolveNativeAssetDir } from "@minsky/shared/native-distribution";
import { fileURLToPath } from "url";
import {
  MANUAL_COMPILE_COMMAND,
  SESSION_COMPILE_LIMIT_MS,
  describeSkippedSource,
  isMinskySourceCheckout,
  startCompileOutputs,
  type CompileResult,
  type SourceKind,
} from "../compile/run-checkout-compile";
import type { FsLike } from "../interfaces/fs-like";
import { createRealFs } from "../interfaces/real-fs";
import { parseJsonText } from "../configuration/parse-config-text";
import { getLoggableErrorSummary } from "../errors/index";
import { OBSERVED_HOOK_EVENTS } from "../conversation-run-state/event-mapping";

// ---------------------------------------------------------------------------
// The product baseline (the mt#3499 "which hooks" declaration)
// ---------------------------------------------------------------------------

/**
 * Hooks installed into every Minsky-managed project. Deliberately minimal —
 * each entry must be justifiable as "this makes the project observable to its
 * operator", not "this is how Minsky develops Minsky".
 */
export const OBSERVABILITY_BASELINE_HOOKS = [
  /** Feeds `conversation_run_state`; what attach + presence read. */
  "record-conversation-run-state.ts",
  /** Ingests the transcript at SessionEnd so the conversation is readable. */
  "transcript-ingest-on-session-end.ts",
] as const;

/**
 * Non-entrypoint modules the baseline imports. Copied alongside so the
 * installed set is self-contained — enforced from the other direction by
 * `.minsky/hooks/self-containment.test.ts`, which walks this exact closure.
 */
export const BASELINE_SUPPORT_FILES = ["types.ts", "grok-conversation-identity.ts"] as const;

/** Every file provisioning installs. */
export const BASELINE_INSTALL_FILES: readonly string[] = [
  ...OBSERVABILITY_BASELINE_HOOKS,
  ...BASELINE_SUPPORT_FILES,
];

/**
 * Per-hook budget, matching this repo's own registration. The run-state hook
 * itself budgets 500 ms for its POST; 5 s is the harness-level ceiling that
 * keeps a wedged hook from stalling a turn.
 */
export const BASELINE_HOOK_TIMEOUT_SECONDS = 5;

/**
 * Events whose settings.json entries carry a tool-name `matcher`. The rest are
 * lifecycle events that fire unconditionally and take no matcher — mirroring
 * `.minsky/hooks/registry-matcher-pairs.ts`'s `NON_TOOL_SCOPED_EVENTS` distinction.
 */
const TOOL_SCOPED_EVENTS: ReadonlySet<string> = new Set([
  "PreToolUse",
  "PostToolUse",
  "PermissionRequest",
]);

/** The event the transcript-ingest hook registers on. */
const TRANSCRIPT_INGEST_EVENT = "SessionEnd";

// ---------------------------------------------------------------------------
// Path resolution
// ---------------------------------------------------------------------------

/** Mirrors `.minsky/hooks/dispatch-intent-store.ts`'s `getStateDir()`. */
function getStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env["MINSKY_STATE_DIR"];
  if (override) return override;
  const xdgStateHome =
    env["XDG_STATE_HOME"] || path.join(env["HOME"] || os.homedir(), ".local/state");
  return path.join(xdgStateHome, "minsky");
}

/**
 * Where provisioned hooks are installed: `<state-dir>/hooks`. Shared across
 * every Minsky-managed project on the machine.
 */
export function resolveHookInstallDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(getStateDir(env), "hooks");
}

// ---------------------------------------------------------------------------
// A generated folder of Minsky's own checkout, read by Minsky's setup code
// ---------------------------------------------------------------------------

/**
 * A folder of files that Minsky's setup code reads from its own installation and that the compile
 * generates: the hooks here, the shipped skills in `../skills/corpus`. A build copies it beside
 * the bundle; a source checkout has it only after a compile.
 */
export interface GeneratedFolder {
  /** What it holds, as the messages say it. */
  what: string;
  /** The kind of source it is generated from, as the compile's report names it. */
  kind: SourceKind;
  /** Beside the compiled module, relative to it: where a build puts the copy. */
  bundled: string;
  /** In a source checkout, relative to its root: where the compile writes. */
  generated: string;
  /** In a source checkout, relative to its root: where the sources are written by hand. */
  authored: string;
  /** A path, relative to `authored`, that is there when the sources are. */
  authoredSentinel: string;
  /** The names of the sources the reader needs, as the compile's report names them. */
  neededSources: readonly string[];
  /** The files, relative to the folder, the reader needs: a folder counts when it has all. */
  requiredFiles: readonly string[];
  /** The environment variable that overrides the lookup, and what its folder must hold. */
  overrideEnv: string;
  overrideContents: string;
}

/** What the lookup takes from outside, so that a test can pass its own. */
export interface SourceCheckoutDeps {
  /** The URL of the module whose place says where the bundle or the checkout is. */
  moduleUrl?: string;
  exists?: (path: string) => boolean;
  /** The folder among the assets of the native executable, when this is one. */
  nativeAssetDir?: (relativePath: string, requiredFile: string) => string | undefined;
  isSourceCheckout?: (root: string) => boolean;
  /** Generates the checkout's files from `.minsky/` without blocking the process. */
  compile?: (root: string, limitMs: number) => Promise<CompileResult>;
}

/**
 * From a module in `packages/domain/src/<area>/` to the repository root. In a bundle the same
 * steps lead out of the installation, to a folder that is no checkout.
 */
const CHECKOUT_ROOT_FROM_MODULE = "../../../../";

/** One place a generated folder was looked for, and the needed files that are not in it. */
export interface FolderCandidate {
  dir: string;
  /** Whether anything is at `dir`. */
  present: boolean;
  /** The files of `requiredFiles` that are not there. Empty: the folder can be read. */
  lacking: string[];
}

/** Where a generated folder was looked for, and where it is when it was found. */
export interface GeneratedFolderLookup {
  /** The first candidate that holds every file the reader needs. */
  found: string | null;
  candidates: FolderCandidate[];
  checkoutRoot: string;
  /** Asked only when nothing was found: whether the root is a Minsky source checkout. */
  isSourceCheckout: boolean;
  /** Asked only when nothing was found: whether the sources are in the root. */
  hasSources: boolean;
  /** Both of the above: the folder can be generated in the root. */
  canGenerate: boolean;
}

/**
 * Looks for the folder beside the compiled module first (a bundle, an installed package), then
 * in the source checkout the module is in. Nothing is generated here.
 *
 * A folder counts only when it holds every file the reader needs. One that is there and lacks a
 * file (a compile that was stopped half way, a source the compile left out) is no more usable
 * than one that is not there, and reading it gives a part of the files and then a bare
 * "no such file".
 */
export function lookUpGeneratedFolder(
  folder: GeneratedFolder,
  moduleUrl: string,
  deps: SourceCheckoutDeps = {}
): GeneratedFolderLookup {
  const exists = deps.exists ?? existsSync;
  const from = deps.moduleUrl ?? moduleUrl;
  const checkoutRoot = fileURLToPath(new URL(CHECKOUT_ROOT_FROM_MODULE, from));
  const candidates: FolderCandidate[] = [];
  for (const dir of [
    fileURLToPath(new URL(folder.bundled, from)),
    path.join(checkoutRoot, folder.generated),
  ]) {
    const lacking = folder.requiredFiles.filter((file) => !exists(path.join(dir, file)));
    const present = lacking.length < folder.requiredFiles.length || exists(dir);
    candidates.push({ dir, present, lacking });
    if (lacking.length === 0) {
      const none = { isSourceCheckout: false, hasSources: false, canGenerate: false };
      return { found: dir, candidates, checkoutRoot, ...none };
    }
  }
  const isSourceCheckout = (deps.isSourceCheckout ?? isMinskySourceCheckout)(checkoutRoot);
  const hasSources = exists(path.join(checkoutRoot, folder.authored, folder.authoredSentinel));
  const canGenerate = isSourceCheckout && hasSources;
  return { found: null, candidates, checkoutRoot, isSourceCheckout, hasSources, canGenerate };
}

function describeCandidate(candidate: FolderCandidate): string {
  return `${candidate.dir} (${candidate.present ? `lacks ${candidate.lacking.join(", ")}` : "not there"})`;
}

/**
 * The error for a folder that is nowhere, or nowhere whole: each place looked at with what it
 * lacks, why the folder cannot be generated where that is so, and the commands that make it.
 */
export function generatedFolderNotFound(
  folder: GeneratedFolder,
  lookup: GeneratedFolderLookup
): Error {
  const root = lookup.checkoutRoot;
  const sources = path.join(folder.authored, folder.authoredSentinel);
  const sourcesAre = `its sources: ${sources} is ${lookup.hasSources ? "there" : "not there"}`;
  const why = lookup.canGenerate
    ? `${root} is a Minsky source checkout and has the sources (${folder.authored}): ` +
      `generate ${folder.generated} there with \`${MANUAL_COMPILE_COMMAND}\`. `
    : lookup.isSourceCheckout
      ? `${root} is a Minsky source checkout, but ${folder.generated} cannot be generated ` +
        `without ${sourcesAre}. `
      : `${root} is not a Minsky source checkout (that takes src/cli.ts, Minsky's own ` +
        `package.json and compile.targets in .minsky/config.yaml), so ${folder.generated} is ` +
        `not generated there; ${sourcesAre}. `;
  return new Error(
    `Minsky ${folder.what} not found. Looked in: ` +
      `${lookup.candidates.map(describeCandidate).join("; ")}. ${why}` +
      `An installed build gets ${folder.bundled} beside the bundle from \`bun run build\`; a ` +
      `source checkout gets ${folder.generated} from \`${MANUAL_COMPILE_COMMAND}\`. ` +
      `Or set ${folder.overrideEnv} to an absolute path containing ${folder.overrideContents}.`
  );
}

/**
 * Generates the folder in the source checkout with the one compile call of
 * `../compile/run-checkout-compile`, and returns it. The compile writes every generated file of
 * the checkout, in place, as any compile of it does.
 *
 * Generated and not read from the sources: the generated file is what an installed build ships,
 * and it is not the same bytes as its source (a hook gets a header; half of the shipped skills
 * are rendered from a `skill.ts`).
 *
 * The limit is the one a session operation gives the same compile. Nothing shorter bounds
 * `minsky init`, and a compile of this repository took 0.75 seconds when that limit was set.
 *
 * Throws when the compile failed, when it left out a source the reader needs, and when a file
 * the reader needs is still not there.
 */
export async function generateFolderInCheckout(
  folder: GeneratedFolder,
  lookup: GeneratedFolderLookup,
  deps: SourceCheckoutDeps = {}
): Promise<string> {
  const exists = deps.exists ?? existsSync;
  const root = lookup.checkoutRoot;
  const what = `Generating ${folder.generated} from ${folder.authored} in ${root}`;
  const byHand = `Run it by hand in ${root}: ${MANUAL_COMPILE_COMMAND}`;

  const result = await (deps.compile ?? startCompileOutputs)(root, SESSION_COMPILE_LIMIT_MS);
  if (!result.ok) {
    throw new Error(`${what} failed${result.detail ? `: ${result.detail}` : ""}\n${byHand}`);
  }
  const leftOut = (result.skipped ?? []).filter(
    (source) => source.kind === folder.kind && folder.neededSources.includes(source.name)
  );
  if (leftOut.length > 0) {
    throw new Error(
      `${what} left out ${leftOut.length} source(s) that cannot be read: ` +
        `${leftOut.map(describeSkippedSource).join("; ")}. Repair each source. ${byHand}`
    );
  }
  const dir = path.join(root, folder.generated);
  const notWritten = folder.requiredFiles.filter((file) => !exists(path.join(dir, file)));
  if (notWritten.length > 0) {
    throw new Error(
      `${what} ended without an error and ${dir} still lacks ${notWritten.join(", ")}. ` +
        `Look at the source of each under ${folder.authored}. ${byHand}`
    );
  }
  return dir;
}

/**
 * The folder, generated first where it can be: found as `lookUpGeneratedFolder` finds it (whole),
 * and otherwise generated in a source checkout that has its sources. A folder of the checkout
 * that lacks a needed file is generated again on every call until it is whole, so the run after
 * a compile that failed half way gets the same check and the same error as the first.
 */
export async function findOrGenerateFolder(
  folder: GeneratedFolder,
  moduleUrl: string,
  deps: SourceCheckoutDeps = {}
): Promise<string> {
  const lookup = lookUpGeneratedFolder(folder, moduleUrl, deps);
  if (lookup.found) return lookup.found;
  if (!lookup.canGenerate) throw generatedFolderNotFound(folder, lookup);
  return generateFolderInCheckout(folder, lookup, deps);
}

const HOOK_SOURCE_DIR_ENV = "MINSKY_HOOK_SOURCE_DIR";

/** The compiled baseline hooks: `hooks/` beside a bundle, `.claude/hooks` in a checkout. */
export const BASELINE_HOOKS_FOLDER: GeneratedFolder = {
  what: "hook sources",
  kind: "hook",
  bundled: "./hooks",
  generated: ".claude/hooks",
  authored: ".minsky/hooks",
  authoredSentinel: OBSERVABILITY_BASELINE_HOOKS[0],
  neededSources: BASELINE_INSTALL_FILES,
  requiredFiles: BASELINE_INSTALL_FILES,
  overrideEnv: HOOK_SOURCE_DIR_ENV,
  overrideContents: BASELINE_INSTALL_FILES.join(", "),
};

/** The override's folder or the native executable's, when either applies. */
function overrideOrNativeHooks(env: NodeJS.ProcessEnv, deps: SourceCheckoutDeps): string | null {
  const override = env[HOOK_SOURCE_DIR_ENV];
  if (override) {
    if (!(deps.exists ?? existsSync)(override)) {
      throw new Error(
        `${HOOK_SOURCE_DIR_ENV}=${override} but that directory does not exist. ` +
          `Point it at a directory containing ${BASELINE_INSTALL_FILES.join(", ")}, or unset it to use the default.`
      );
    }
    return override;
  }
  const native = (deps.nativeAssetDir ?? resolveNativeAssetDir)(
    "hooks",
    OBSERVABILITY_BASELINE_HOOKS[0]
  );
  return native ?? null;
}

/**
 * Locate the compiled baseline hook sources inside the Minsky installation.
 *
 * Mirrors `resolveMigrationsFolder()` (mt#1767): an ordered candidate list
 * ending in a LOUD failure naming every path tried, rather than a silent
 * skip. Provisioning that quietly installs nothing would reproduce exactly the
 * invisible-project bug this task exists to fix.
 *
 * Candidates. The override and the native assets are taken as they are; of the two folders the
 * first that holds every baseline file wins:
 *   1. `MINSKY_HOOK_SOURCE_DIR` override (errors loud if set but missing).
 *   2. Native executable embedded assets (when running the native entry).
 *   3. `./hooks` beside the compiled module — the bundled-install layout.
 *   4. `../../../../.claude/hooks` — the dev/source layout: this file sits at
 *      `packages/domain/src/setup/`, so four levels up is the repo root.
 *
 * A lookup only: nothing is generated. In a source checkout whose `.claude/hooks` is not there
 * or lacks a baseline file the error names the file and the command; `ensureHookSourceDir` runs it.
 */
export function resolveHookSourceDir(
  env: NodeJS.ProcessEnv = process.env,
  deps: SourceCheckoutDeps = {}
): string {
  const given = overrideOrNativeHooks(env, deps);
  if (given) return given;
  const lookup = lookUpGeneratedFolder(BASELINE_HOOKS_FOLDER, import.meta.url, deps);
  if (lookup.found) return lookup.found;
  throw generatedFolderNotFound(BASELINE_HOOKS_FOLDER, lookup);
}

/**
 * The same candidates, and where none is there in a source checkout that has `.minsky/hooks`,
 * the checkout's compile first. What provisioning calls.
 */
export async function ensureHookSourceDir(
  env: NodeJS.ProcessEnv = process.env,
  deps: SourceCheckoutDeps = {}
): Promise<string> {
  return (
    overrideOrNativeHooks(env, deps) ??
    (await findOrGenerateFolder(BASELINE_HOOKS_FOLDER, import.meta.url, deps))
  );
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

interface HookCommandEntry {
  type: "command";
  command: string;
  timeout: number;
}

interface HookGroup {
  matcher?: string;
  hooks: HookCommandEntry[];
}

/**
 * Build the `hooks` fragment registering the baseline at `installDir`.
 *
 * Run-state's event set is derived from `OBSERVED_HOOK_EVENTS` — the same
 * constant `mapHookEventToRunState` branches on — so the registration cannot
 * drift from the events the ingest path actually understands.
 */
export function buildBaselineRegistration(installDir: string): Record<string, HookGroup[]> {
  const commandFor = (hookFile: string): HookCommandEntry => ({
    type: "command",
    command: path.join(installDir, hookFile),
    timeout: BASELINE_HOOK_TIMEOUT_SECONDS,
  });

  const registration: Record<string, HookGroup[]> = {};

  for (const event of OBSERVED_HOOK_EVENTS) {
    const group: HookGroup = TOOL_SCOPED_EVENTS.has(event)
      ? { matcher: "*", hooks: [commandFor("record-conversation-run-state.ts")] }
      : { hooks: [commandFor("record-conversation-run-state.ts")] };
    registration[event] = [group];
  }

  const ingestGroup: HookGroup = { hooks: [commandFor("transcript-ingest-on-session-end.ts")] };
  registration[TRANSCRIPT_INGEST_EVENT] = [
    ...(registration[TRANSCRIPT_INGEST_EVENT] ?? []),
    ingestGroup,
  ];

  return registration;
}

/** True when every command in the group points into `installDir` — i.e. it is ours. */
function isMinskyOwnedGroup(group: unknown, installDir: string): boolean {
  if (typeof group !== "object" || group === null) return false;
  const hooks = (group as { hooks?: unknown }).hooks;
  if (!Array.isArray(hooks) || hooks.length === 0) return false;
  return hooks.every(
    (h) =>
      typeof h === "object" &&
      h !== null &&
      typeof (h as { command?: unknown }).command === "string" &&
      (h as { command: string }).command.startsWith(installDir)
  );
}

/** One baseline command the settings file does not register (mt#5154). */
export interface MissingBaselineRegistration {
  event: string;
  command: string;
}

/**
 * Which baseline commands `currentHooks` (a settings file's `hooks` value)
 * does NOT register, per event — the read-only inverse of
 * {@link mergeHookRegistration}, for `config doctor` (mt#5154). A command is
 * registered when any group under that event carries it; matcher differences
 * are not drift (the baseline's matcher is `*`, and a narrower one is the
 * operator's choice).
 */
export function findMissingBaselineRegistration(
  currentHooks: unknown,
  registration: Record<string, HookGroup[]>
): MissingBaselineRegistration[] {
  const missing: MissingBaselineRegistration[] = [];
  const hooksByEvent =
    typeof currentHooks === "object" && currentHooks !== null
      ? (currentHooks as Record<string, unknown>)
      : {};
  for (const [event, ourGroups] of Object.entries(registration)) {
    const existing = Array.isArray(hooksByEvent[event]) ? (hooksByEvent[event] as unknown[]) : [];
    const registered = new Set<string>();
    for (const group of existing) {
      const hooks = (group as { hooks?: unknown } | null)?.hooks;
      if (!Array.isArray(hooks)) continue;
      for (const h of hooks) {
        const command = (h as { command?: unknown } | null)?.command;
        if (typeof command === "string") registered.add(command);
      }
    }
    for (const group of ourGroups) {
      for (const h of group.hooks) {
        if (!registered.has(h.command)) missing.push({ event, command: h.command });
      }
    }
  }
  return missing;
}

/**
 * Merge `registration` into an existing settings object.
 *
 * Non-destructive and idempotent: unrelated top-level keys and unrelated hook
 * groups are preserved untouched, and a re-run REPLACES Minsky's own groups
 * rather than appending duplicates (identified by their command path, not by
 * position).
 */
export function mergeHookRegistration(
  current: Record<string, unknown>,
  registration: Record<string, HookGroup[]>,
  installDir: string
): Record<string, unknown> {
  const currentHooks =
    typeof current["hooks"] === "object" && current["hooks"] !== null
      ? ({ ...(current["hooks"] as Record<string, unknown>) } as Record<string, unknown>)
      : {};

  for (const [event, ourGroups] of Object.entries(registration)) {
    const existing = Array.isArray(currentHooks[event]) ? (currentHooks[event] as unknown[]) : [];
    const foreign = existing.filter((g) => !isMinskyOwnedGroup(g, installDir));
    currentHooks[event] = [...foreign, ...ourGroups];
  }

  return { ...current, hooks: currentHooks };
}

// ---------------------------------------------------------------------------
// Provisioning
// ---------------------------------------------------------------------------

export interface ProvisionHooksOptions {
  /** The project being initialized. */
  repoPath: string;
  /** Override the environment used for path resolution (testing). */
  env?: NodeJS.ProcessEnv;
  /** Override where hook sources are read from (testing). */
  sourceDir?: string;
  /** Override where hooks are installed (testing). */
  installDir?: string;
  /** Override how the hook sources are looked for and generated (testing). */
  sourceDeps?: SourceCheckoutDeps;
}

export interface ProvisionHooksResult {
  installDir: string;
  settingsPath: string;
  filesInstalled: string[];
  /** Events registered, for the caller's report. */
  eventsRegistered: string[];
}

/** The settings file provisioning writes — personal, gitignored by Claude Code. */
export const PROJECT_LOCAL_SETTINGS_FILENAME = "settings.local.json";

/**
 * Install the observability baseline for `repoPath` and register it.
 *
 * Automatic per ask#6671 (2026-08-01): a project set up with Minsky is
 * observable, with no extra flag. The hooks fail open — they POST to the local
 * cockpit daemon on a 500 ms budget and no-op when it is not running — so a
 * project whose operator never starts the cockpit pays nothing but the spawn.
 */
export async function provisionObservabilityHooks(
  options: ProvisionHooksOptions,
  fileSystem: FsLike = createRealFs()
): Promise<ProvisionHooksResult> {
  const env = options.env ?? process.env;
  const sourceDir = options.sourceDir ?? (await ensureHookSourceDir(env, options.sourceDeps));
  const installDir = options.installDir ?? resolveHookInstallDir(env);

  // 1. Install the hook files into the Minsky-owned directory.
  await fileSystem.mkdir(installDir, { recursive: true });
  const filesInstalled: string[] = [];
  for (const fileName of BASELINE_INSTALL_FILES) {
    const from = path.join(sourceDir, fileName);
    const to = path.join(installDir, fileName);
    const contents = await fileSystem.readFile(from, "utf-8");
    await fileSystem.writeFile(to, contents);
    // The hooks carry a `#!/usr/bin/env bun` shebang and are invoked by path,
    // so the executable bit is load-bearing. `chmod` is optional on FsLike so
    // in-memory test doubles need not implement it.
    await fileSystem.chmod?.(to, 0o755);
    filesInstalled.push(to);
  }

  // 2. Register them in the project-local settings file, merging.
  const claudeDir = path.join(options.repoPath, ".claude");
  const settingsPath = path.join(claudeDir, PROJECT_LOCAL_SETTINGS_FILENAME);
  await fileSystem.mkdir(claudeDir, { recursive: true });

  let current: Record<string, unknown> = {};
  if (await fileSystem.exists(settingsPath)) {
    const raw = await fileSystem.readFile(settingsPath, "utf-8");
    // An empty file has nothing to lose. Anything else that is no settings
    // object would be replaced by the hook entries alone, permissions and all,
    // so it is left as it is; `init` reports the refusal and goes on (mt#6005).
    if (raw.trim() !== "") {
      let parsed: unknown;
      let problem = "it does not hold a JSON object";
      try {
        parsed = parseJsonText(raw);
      } catch (error) {
        problem = getLoggableErrorSummary(error);
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error(
          `${settingsPath} was not changed: ${problem}. Fix the file and run 'minsky init' again.`
        );
      }
      current = parsed as Record<string, unknown>;
    }
  }

  const registration = buildBaselineRegistration(installDir);
  const merged = mergeHookRegistration(current, registration, installDir);
  await fileSystem.writeFile(settingsPath, `${JSON.stringify(merged, null, 2)}\n`);

  return {
    installDir,
    settingsPath,
    filesInstalled,
    eventsRegistered: Object.keys(registration),
  };
}
