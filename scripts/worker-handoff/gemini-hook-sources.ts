import { dirname, isAbsolute, join, resolve } from "node:path/posix";
import { z } from "zod";

export interface DiscoverySource {
  /** Start monitoring before returning an existing object. Only ENOENT means absent. */
  guard(path: string): "directory" | "file" | "link" | "absent";
  entries(path: string): string[];
  manifest(path: string): unknown;
}

const workspaceFolders = [".agents", ".agent", "_agents", "_agent"];
const nativeManifest = z
  .object({
    $schema: z.literal("https://antigravity.google/schemas/v1/plugin.json"),
    name: z.string().trim().min(1),
    version: z.string().trim().min(1),
    displayName: z.string().optional(),
    description: z.string().optional(),
    logo: z.string().optional(),
    suggestedPrompts: z.array(z.string()).optional(),
    author: z.unknown().optional(),
    homepage: z.string().optional(),
    repository: z.unknown().optional(),
    license: z.string().optional(),
    keywords: z.array(z.string()).optional(),
  })
  .strict();

const SETTINGS_SHAPE = "settings-shape";
const refusal = z.enum([
  SETTINGS_SHAPE,
  "settings-unreadable",
  "source-identity",
  "hook-source",
  "plugin-source",
  "unclassified",
]);

type SourceRefusal = z.infer<typeof refusal>;

export class HookDiscoveryRefused extends Error {
  constructor(readonly category: SourceRefusal) {
    super("Restricted review has an unsupported hook source.");
  }
}

/** Never project a path, original exception, unknown selector or injected category. */
export function discoveryReason(error: unknown): SourceRefusal {
  if (!(error instanceof HookDiscoveryRefused)) return "unclassified";
  const result = refusal.safeParse(error.category);
  return result.success ? result.data : "unclassified";
}

function requireSource(condition: boolean, reason: SourceRefusal = "source-identity"): void {
  if (!condition) throw new HookDiscoveryRefused(reason);
}

// The CLI overlays the generated --settings object on saved preferences. Unknown keys,
// access lists, external providers and customization selectors have no proof of isolation.
// Allow only this narrow set of display preferences and compatible explicit defaults.
const savedSettings = z
  .object({
    $schema: z.literal("https://antigravity.google/schemas/v1/settings.json").optional(),
    agentMode: z.literal("plan").optional(),
    allowNonWorkspaceAccess: z.literal(false).optional(),
    disableSlashCommands: z.literal(true).optional(),
    enableTerminalSandbox: z.literal(true).optional(),
    model: z
      .string()
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/)
      .optional(),
    modelProvider: z.literal("").optional(),
    showThinking: z.boolean().optional(),
    usageIndicators: z.array(z.enum(["context", "quota", "reset"])).optional(),
    useG1Credits: z.literal(false).optional(),
    verbosity: z.enum(["low", "medium", "high"]).optional(),
  })
  .strict();

const settingIssues = z.enum([
  "non-object",
  "unsupported-field",
  "invalid-value",
  "incompatible-policy",
  "mixed",
]);
type SettingIssue = z.infer<typeof settingIssues>;

class SettingsRefusal extends HookDiscoveryRefused {
  constructor(readonly settingsFailure: SettingIssue) {
    super(SETTINGS_SHAPE);
  }
}

const preferences = new Set(["showThinking", "usageIndicators", "verbosity", "model", "$schema"]);
const policySelectors = new Set(["permissions", "plugins", "hooks"]);

// Only classify a rejected parse. Never retain Zod issues, user-controlled keys or values.
function settingIssue(issues: readonly z.core.$ZodIssue[]): SettingIssue {
  const groups = new Set<SettingIssue>();
  for (const issue of issues) {
    if (issue.code === "unrecognized_keys") {
      // Zod groups all unknown keys in one issue. A selector may coexist with an extension.
      for (const key of issue.keys) {
        groups.add(policySelectors.has(key) ? "incompatible-policy" : "unsupported-field");
      }
    } else if (!issue.path.length) {
      groups.add("non-object");
    } else {
      groups.add(preferences.has(String(issue.path[0])) ? "invalid-value" : "incompatible-policy");
    }
  }
  const [first] = groups;
  return groups.size === 1 && first ? first : "mixed";
}

export function settingsFailure(error: unknown): SettingIssue | undefined {
  if (!(error instanceof SettingsRefusal) || error.category !== SETTINGS_SHAPE) return;
  const detail = settingIssues.safeParse(error.settingsFailure);
  return detail.success ? detail.data : undefined;
}

// Rebuild rather than rethrowing an error with an untrusted message, cause or extra fields.
export function sanitizedDiscoveryRefusal(error: unknown): HookDiscoveryRefused {
  const detail = settingsFailure(error);
  return detail ? new SettingsRefusal(detail) : new HookDiscoveryRefused(discoveryReason(error));
}

function inspectSettings(personal: string, source: DiscoverySource): void {
  // The already pinned .gemini directory covers a missing profile. The profile covers
  // creation or atomic replacement, and the file descriptor covers in-place writes.
  const profile = join(personal, "antigravity-cli");
  const directory = source.guard(profile);
  if (directory === "absent") return;
  requireSource(directory === "directory");
  const path = join(profile, "settings.json");
  const kind = source.guard(path);
  if (kind === "absent") return;
  requireSource(kind === "file");
  let settings: unknown;
  try {
    settings = source.manifest(path);
  } catch {
    throw new HookDiscoveryRefused("settings-unreadable");
  }
  const result = savedSettings.safeParse(settings);
  if (!result.success) throw new SettingsRefusal(settingIssue(result.error.issues));
}

function ancestors(path: string): string[] {
  requireSource(isAbsolute(path) && resolve(path) === path && path !== "/");
  const paths = [path];
  for (let current = path; current !== "/"; ) {
    current = dirname(current);
    paths.unshift(current);
  }
  return paths;
}

/**
 * Only the documented, direct native plugin layout is supported. Do not use enablement
 * settings to skip an installed plugin. An indirect manifest may add arbitrary other roots.
 */
function inspectFolder(root: string, source: DiscoverySource): void {
  const kind = source.guard(root);
  if (kind === "absent") return;
  requireSource(kind === "directory");
  for (const leaf of ["hooks.json", "plugins.json"]) {
    requireSource(
      source.guard(join(root, leaf)) === "absent",
      leaf === "hooks.json" ? "hook-source" : "plugin-source"
    );
  }
  const plugins = join(root, "plugins");
  const state = source.guard(plugins);
  if (state === "absent") return;
  requireSource(state === "directory");
  const names = source.entries(plugins);
  requireSource(new Set(names).size === names.length);
  for (const name of names) {
    requireSource(
      !!name && name !== "." && name !== ".." && !name.includes("/") && !name.includes("\uFFFD")
    );
    const folder = join(plugins, name);
    requireSource(source.guard(folder) === "directory");
    for (const leaf of [
      "hooks.json",
      "hooks",
      ".antigravity-plugin",
      ".gemini-plugin",
      "plugins.json",
    ]) {
      requireSource(
        source.guard(join(folder, leaf)) === "absent",
        leaf === "hooks" || leaf === "hooks.json" ? "hook-source" : "plugin-source"
      );
    }
    const path = join(folder, "plugin.json");
    requireSource(source.guard(path) === "file", "plugin-source");
    requireSource(nativeManifest.safeParse(source.manifest(path)).success, "plugin-source");
  }
}

/** Fail on repository or inherited instructions even if a closer directory has no hooks. */
export function inspectHookSources(
  { home, cwd }: { home: string; cwd: string },
  source: DiscoverySource
): void {
  const work = ancestors(cwd);
  // A private child in a quiet personal directory avoids unrelated writes to the system
  // temp folder. Still check every ancestor and never use home itself or the app profile.
  requireSource(cwd !== home && !work.includes(join(home, ".gemini")));
  for (const path of new Set([...ancestors(home), ...work])) {
    requireSource(source.guard(path) === "directory");
  }
  requireSource(source.entries(cwd).length === 0);
  for (const root of work) {
    for (const file of [".git", ".jj", "AGENTS.md", "GEMINI.md"]) {
      requireSource(source.guard(join(root, file)) === "absent");
    }
    for (const name of workspaceFolders) inspectFolder(join(root, name), source);
  }
  const personal = join(home, ".gemini");
  requireSource(source.guard(personal) === "directory");
  for (const file of ["AGENTS.md", "GEMINI.md"]) {
    requireSource(source.guard(join(personal, file)) === "absent");
  }
  inspectSettings(personal, source);
  inspectFolder(join(personal, "config"), source);
}
