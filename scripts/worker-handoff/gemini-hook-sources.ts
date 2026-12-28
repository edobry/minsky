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

function requireSource(condition: boolean): void {
  if (!condition) throw new Error("Restricted review has an unsupported hook source.");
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
    requireSource(source.guard(join(root, leaf)) === "absent");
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
      requireSource(source.guard(join(folder, leaf)) === "absent");
    }
    const path = join(folder, "plugin.json");
    requireSource(source.guard(path) === "file");
    requireSource(nativeManifest.safeParse(source.manifest(path)).success);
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
  inspectFolder(join(personal, "config"), source);
}
