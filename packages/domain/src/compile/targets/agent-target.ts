/**
 * Shared agent compile target (mt#3854)
 *
 * `claude-agents` and `codex-agents` read the same sources — the
 * `.minsky/agents/<name>/agent.ts` definition modules — validate them the same
 * way, and differ only in what they SERIALIZE the validated definition to:
 * Markdown-with-frontmatter for Claude, TOML for Codex.
 *
 * Discovery, dynamic import, schema validation and the dirName↔agent.name
 * invariant therefore live here once. Extracted from `claude-agents.ts`
 * (behaviour preserved exactly) for the same reason `hook-copy-target.ts` was:
 * mt#3854 exists because a hand-made second copy of the harness config drifted,
 * and answering that with a second copy of the target would move the drift into
 * code rather than remove it.
 *
 * The per-harness serializer is the injected part, because it is the only part
 * that genuinely differs.
 *
 * @see mt#3854 — the extraction and the codex sibling
 * @see mt#2280 / ADR-016 — compile pipeline convergence
 */

import { basename, join } from "path";
import realFs from "fs/promises";
import { agentDefinitionSchema } from "../../definitions/schemas";
import type { AgentDefinition } from "../../definitions/types";
import { createSkipRecorder } from "./skip-recorder";
import type { DynamicImportFn } from "../shared-seams";
import type {
  MinskyCompileTarget,
  MinskyCompileResult,
  MinskyTargetOptions,
  MinskyCompileFsDeps,
} from "../types";

export type { DynamicImportFn };

export const realDynamicImport: DynamicImportFn = (path: string) => import(path);

/**
 * Source directory where agents are authored — the same for every harness.
 * Pattern: `.minsky/agents/<name>/agent.ts`
 */
export function agentSourceDir(workspacePath: string): string {
  return join(workspacePath, ".minsky", "agents");
}

function isNotFoundError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

interface AgentDiscoveryResult {
  dirNames: string[];
  hadDiscoveryError: boolean;
  discoveryErrors: string[];
}

/**
 * Discover `.minsky/agents/<name>/agent.ts` directories while distinguishing
 * genuine absence (`ENOENT`/`ENOTDIR`) from filesystem errors (`EACCES`, `EIO`,
 * etc.) so obsolete-profile retirement never deletes valid outputs when source
 * discovery fails (mt#7032).
 */
async function discoverAgentDirNamesWithStatus(
  workspacePath: string,
  fs: MinskyCompileFsDeps
): Promise<AgentDiscoveryResult> {
  const sourceDir = agentSourceDir(workspacePath);
  let entries: string[];
  try {
    entries = await fs.readdir(sourceDir);
  } catch (error) {
    if (isNotFoundError(error)) {
      return { dirNames: [], hadDiscoveryError: false, discoveryErrors: [] };
    }
    const reason = error instanceof Error ? error.message : String(error);
    return {
      dirNames: [],
      hadDiscoveryError: true,
      discoveryErrors: [`failed to read ${sourceDir}: ${reason}`],
    };
  }

  const agentDirNames: string[] = [];
  const discoveryErrors: string[] = [];
  for (const entry of entries) {
    const agentTsPath = join(sourceDir, entry, "agent.ts");
    try {
      await fs.access(agentTsPath);
      agentDirNames.push(entry);
    } catch (error) {
      if (isNotFoundError(error)) {
        // No agent.ts here — skip
        continue;
      }
      const reason = error instanceof Error ? error.message : String(error);
      discoveryErrors.push(`failed to access ${agentTsPath}: ${reason}`);
    }
  }
  return {
    dirNames: agentDirNames,
    hadDiscoveryError: discoveryErrors.length > 0,
    discoveryErrors,
  };
}

/**
 * Discover the names of sub-directories under `.minsky/agents/` that contain an
 * `agent.ts` file.
 */
export async function discoverAgentDirNames(
  workspacePath: string,
  fs: MinskyCompileFsDeps
): Promise<string[]> {
  return (await discoverAgentDirNamesWithStatus(workspacePath, fs)).dirNames;
}

/**
 * Load and validate an agent definition from an imported module.
 * Accepts both `export default defineAgent(...)` and named `export { agent }`.
 */
export function extractAgentDefinition(
  mod: unknown,
  sourcePath: string
): { agent: AgentDefinition } | { error: string } {
  if (typeof mod !== "object" || mod === null) {
    return { error: `Module at ${sourcePath} did not export an object` };
  }

  const candidate =
    (mod as Record<string, unknown>)["default"] ?? (mod as Record<string, unknown>)["agent"];

  if (candidate === undefined) {
    return {
      error: `Module at ${sourcePath} has no default export or named 'agent' export`,
    };
  }

  const parsed = agentDefinitionSchema.safeParse(candidate);
  if (!parsed.success) {
    return {
      error: `Invalid agent definition at ${sourcePath}: ${parsed.error.message}`,
    };
  }

  return { agent: parsed.data as AgentDefinition };
}

// ---------------------------------------------------------------------------
// Target factory
// ---------------------------------------------------------------------------

export interface AgentTargetConfig {
  /** Machine identifier, e.g. `"claude-agents"`. */
  id: string;
  /** Human-readable display name, e.g. `"Claude Agents"`. */
  displayName: string;
  /** Path segments below the workspace root for the output directory. */
  outputDirSegments: readonly string[];
  /** Output file extension INCLUDING the dot, e.g. `".md"` or `".toml"`. */
  outputExtension: string;
  /**
   * True when the output directory also holds hand-authored files, so `--check`
   * must skip orphan detection there. `.claude/agents/` is shared; a harness
   * directory Minsky generates wholesale is not.
   */
  sharedOutputDirectory: boolean;
  /** Serialize a validated definition to this harness's on-disk format. */
  buildContent(agent: AgentDefinition): string;
  /**
   * Why this harness cannot faithfully emit `agent`, or null when it can. A
   * withheld agent is recorded as a skip and is not an expected output, so
   * `--check` does not report it missing. Setting this makes
   * `listOutputFiles` load every definition, since the answer depends on its
   * contents.
   */
  unsupportedReason?(agent: AgentDefinition): string | null;
  /**
   * True when `content` is exactly what this target writes for `agent` — its
   * own header, at its own position. Consulted only before deleting a withheld
   * agent's leftover file; without it, nothing is ever deleted.
   */
  isOwnOutput?(content: string, agent: AgentDefinition): boolean;
  /**
   * True when `content` carries this target's generation banner, independent
   * of any surviving agent definition. Consulted to report obsolete generated
   * profiles via `listLeftoverFiles` and unlink them on a clean compile
   * (mt#7032). Without it, obsolete-profile cleanup does not run.
   */
  isOwnBannerOutput?(content: string): boolean;
}

/**
 * Find generated profiles in `dir` whose source is no longer in `expected`.
 * Only files ending in `extension` and matching `isOwnBannerOutput` qualify;
 * hand-authored files without the banner are never reported or removed.
 */
async function listObsoleteBannerOutputs(
  expected: readonly string[],
  dir: string,
  extension: string,
  fs: MinskyCompileFsDeps,
  isOwnBannerOutput: (content: string) => boolean
): Promise<string[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    // intentional-swallow: absent or unreadable output dir has no scanable leftovers;
    // expected-file reads report directory errors directly.
    return [];
  }
  const expectedBasenames = new Set(expected.map((p) => basename(p)));
  const leftovers: string[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(extension) || expectedBasenames.has(entry)) continue;
    const entryPath = join(dir, entry);
    let existing: string;
    try {
      existing = String(await fs.readFile(entryPath, "utf-8"));
    } catch {
      // intentional-swallow: skip unreadable entries (e.g. subdirectories) rather than acting blind.
      continue;
    }
    if (isOwnBannerOutput(existing)) leftovers.push(entryPath);
  }
  return leftovers.sort();
}

/**
 * Retire the output a withheld agent left behind from an earlier compile.
 *
 * Withholding only skips the WRITE, so without this an agent that gains a
 * restriction after its profile was generated keeps the old, unrestricted
 * profile on disk, where the harness still loads it.
 *
 * Deleting is destructive, so ownership is decided by the target's OWN exact
 * header (`isOwnOutput`), not by the generated-file guard's loose patterns: one
 * of those matches ordinary prose like "do not edit this", which a hand-written
 * prompt can contain. A target that supplies no ownership test never deletes.
 *
 * Only a missing file counts as "nothing to retire". Any other read failure is
 * re-thrown naming the path, because reporting a clean skip over a profile whose
 * ownership was never checked is the failure this function exists to prevent.
 * Likewise, a generated file that cannot be removed fails the compile.
 *
 * Returns a suffix for the skip reason describing what happened.
 */
async function retireWithheldOutput(
  fs: MinskyCompileFsDeps,
  path: string,
  dryRun: boolean,
  isOwnOutput: ((content: string) => boolean) | undefined
): Promise<string> {
  let existing: string;
  try {
    existing = String(await fs.readFile(path, "utf-8"));
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "ENOENT") return "";
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `could not read ${path} to check whether it is a previously generated profile ` +
        `for a withheld agent: ${reason}`
    );
  }
  if (!isOwnOutput?.(existing)) {
    return `; left ${path} in place (not this target's generated output)`;
  }
  if (dryRun) return `; would remove previously generated ${path}`;
  if (!fs.unlink) {
    throw new Error(
      `${path} is a previously generated profile for a withheld agent and must be removed, ` +
        "but this filesystem cannot remove files"
    );
  }
  await fs.unlink(path);
  return `; removed previously generated ${path}`;
}

/** Build an agent target for one harness, injecting a dynamic-import fn for tests. */
export function makeAgentTarget(
  config: AgentTargetConfig,
  dynamicImport: DynamicImportFn = realDynamicImport
): MinskyCompileTarget {
  const outputDir = (workspacePath: string): string =>
    join(workspacePath, ...config.outputDirSegments);
  const outputPath = (workspacePath: string, agentName: string): string =>
    join(outputDir(workspacePath), `${agentName}${config.outputExtension}`);

  return {
    id: config.id,
    displayName: config.displayName,
    sharedOutputDirectory: config.sharedOutputDirectory,

    defaultOutputPath(workspacePath: string): string {
      return outputDir(workspacePath);
    },

    async listOutputFiles(
      _options: MinskyTargetOptions,
      workspacePath: string,
      fsDeps?: MinskyCompileFsDeps
    ): Promise<string[]> {
      const fs = fsDeps ?? (realFs as MinskyCompileFsDeps);
      const dirNames = await discoverAgentDirNames(workspacePath, fs);
      const unsupported = config.unsupportedReason;
      if (!unsupported) return dirNames.map((name) => outputPath(workspacePath, name));

      const expected: string[] = [];
      for (const name of dirNames) {
        const sourcePath = join(agentSourceDir(workspacePath), name, "agent.ts");
        let withheld = false;
        try {
          const extracted = extractAgentDefinition(await dynamicImport(sourcePath), sourcePath);
          withheld = !("error" in extracted) && unsupported(extracted.agent) !== null;
        } catch {
          // intentional-swallow: an unimportable definition stays EXPECTED, as it
          // was before this filter existed; `compile` reports the import failure.
        }
        if (!withheld) expected.push(outputPath(workspacePath, name));
      }
      return expected;
    },

    ...(config.isOwnBannerOutput
      ? {
          async listLeftoverFiles(
            expected: readonly string[],
            _options: MinskyTargetOptions,
            workspacePath: string,
            fsDeps: MinskyCompileFsDeps
          ): Promise<string[]> {
            const isOwnBanner = config.isOwnBannerOutput;
            if (!isOwnBanner) return [];
            const discovery = await discoverAgentDirNamesWithStatus(workspacePath, fsDeps);
            if (discovery.hadDiscoveryError) return [];
            return listObsoleteBannerOutputs(
              expected,
              outputDir(workspacePath),
              config.outputExtension,
              fsDeps,
              isOwnBanner
            );
          },
        }
      : {}),

    async compile(
      options: MinskyTargetOptions,
      workspacePath: string,
      fsDeps?: MinskyCompileFsDeps
    ): Promise<MinskyCompileResult> {
      const fs = fsDeps ?? (realFs as MinskyCompileFsDeps);
      const { dirNames, hadDiscoveryError, discoveryErrors } =
        await discoverAgentDirNamesWithStatus(workspacePath, fs);

      const filesWritten: string[] = [];
      const definitionsIncluded: string[] = [];
      const definitionsSkipped: string[] = [];
      // mt#3119: a skip must never be silent. There is no `onSkip` parameter here, so the
      // recorder's default sink (log.warn) supplies the warn half and `skipReasons` the
      // visible half.
      const recorder = createSkipRecorder(undefined, "agent");
      const { record: recordSkip, reasons: skipReasons, sources: skippedSources } = recorder;
      const label = `[compile:${config.id}]`;
      for (const discoveryError of discoveryErrors) {
        recordSkip(
          `${label} discovery error (skipping obsolete-profile cleanup): ${discoveryError}`
        );
      }
      const contentsByPath = new Map<string, string>();
      const dryRunParts: string[] = [];

      for (const dirName of dirNames) {
        const sourcePath = join(agentSourceDir(workspacePath), dirName, "agent.ts");
        // A skip through this leaves the source out because it cannot be read: it is named as
        // such. An agent that a harness cannot express is withheld through `recordSkip` instead.
        const skipSource = (message: string) => recordSkip(message, dirName);

        let mod: unknown;
        try {
          mod = await dynamicImport(sourcePath);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          skipSource(`${label} skipping "${dirName}": failed to import ${sourcePath}: ${reason}`);
          definitionsSkipped.push(dirName);
          continue;
        }

        const extracted = extractAgentDefinition(mod, sourcePath);
        if ("error" in extracted) {
          skipSource(`${label} skipping "${dirName}": ${extracted.error}`);
          definitionsSkipped.push(dirName);
          continue;
        }

        const { agent } = extracted;
        // Enforce dirName === agent.name. Without this invariant, compile output
        // would live at `<outputDir>/<agent.name><ext>` but `listOutputFiles`
        // (which only sees dirNames) would expect `<outputDir>/<dirName><ext>`,
        // causing `--check` to always flag the target as stale. Keeping them in
        // lockstep is simpler than making listOutputFiles load every definition
        // just to discover the real name.
        if (dirName !== agent.name) {
          skipSource(
            `${label} skipping "${dirName}": directory name does not match ` +
              `agent.name "${agent.name}" — rename one so they match`
          );
          definitionsSkipped.push(dirName);
          continue;
        }

        const unsupported = config.unsupportedReason?.(agent) ?? null;
        if (unsupported !== null) {
          const removal = await retireWithheldOutput(
            fs,
            outputPath(workspacePath, agent.name),
            options.dryRun === true,
            config.isOwnOutput
              ? (content) => config.isOwnOutput?.(content, agent) ?? false
              : undefined
          );
          recordSkip(`${label} withholding "${dirName}": ${unsupported}${removal}`);
          definitionsSkipped.push(dirName);
          continue;
        }

        const target = outputPath(workspacePath, agent.name);
        const content = config.buildContent(agent);

        if (options.dryRun) {
          contentsByPath.set(target, content);
          dryRunParts.push(`// ${target}\n${content}`);
        } else {
          await fs.mkdir(outputDir(workspacePath), { recursive: true });
          await fs.writeFile(target, content, "utf-8");
        }

        filesWritten.push(target);
        definitionsIncluded.push(agent.name);
      }

      if (
        !options.dryRun &&
        config.isOwnBannerOutput &&
        !hadDiscoveryError &&
        definitionsSkipped.length === 0
      ) {
        const leftovers = await listObsoleteBannerOutputs(
          filesWritten,
          outputDir(workspacePath),
          config.outputExtension,
          fs,
          config.isOwnBannerOutput
        );
        for (const leftoverPath of leftovers) {
          await fs.unlink?.(leftoverPath);
        }
      }

      return {
        target: config.id,
        filesWritten,
        definitionsIncluded,
        definitionsSkipped,
        skipReasons,
        skippedSources,
        content: options.dryRun ? dryRunParts.join("\n\n") : undefined,
        contentsByPath: options.dryRun ? contentsByPath : undefined,
      };
    },
  };
}
