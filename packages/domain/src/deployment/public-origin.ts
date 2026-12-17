/**
 * Where a service can be reached, read from its `deploy.config.ts` (mt#5327).
 *
 * Callers that need a service's address (the reviewer's retrigger endpoint, a
 * cockpit health probe) used to hardcode a hosting platform's URL, so moving
 * the service meant finding every copy. Reading the declaration keeps them on
 * whatever target the config names.
 */

import { existsSync } from "fs";
import { dirname, join } from "path";
import type { DeploymentConfig } from "./config";
import { resolveDeploymentConfig } from "./service-resolver";

/**
 * The public origin (`scheme://host[:port]`) of a declared deployment: the
 * tunnel URL for a local target, otherwise the origin of `healthUrl`. Null
 * when neither is declared or the URL does not parse.
 */
export function publicOriginOf(config: DeploymentConfig): string | null {
  const raw = config.platform === "local" ? config.local.publicUrl : config.healthUrl;
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    // intentional-swallow: an unparseable URL is reported as "no origin declared".
    return null;
  }
}

/**
 * The nearest directory, walking up from each start in turn, that holds
 * `services/<service>/deploy.config.ts`. Starts default to the working
 * directory and then this module's own location, so a caller running from a
 * subdirectory, a session workspace, or an unrelated directory still finds the
 * installation's declaration. Null when none holds it.
 */
export function findServiceProjectRoot(
  service: string,
  starts: string[] = [process.cwd(), import.meta.dir],
  exists: (path: string) => boolean = existsSync
): string | null {
  for (const start of starts) {
    let dir = start;
    for (;;) {
      if (exists(join(dir, "services", service, "deploy.config.ts"))) return dir;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

/**
 * Load `services/<service>/deploy.config.ts` and return what callers need to
 * reach it. With no `projectRoot`, the root is found by
 * {@link findServiceProjectRoot}. Null when no config can be loaded; callers
 * then fall back to their own default.
 */
export async function resolveDeclaredEndpoints(
  service: string,
  projectRoot: string | null = findServiceProjectRoot(service),
  load: (service: string, projectRoot: string) => Promise<DeploymentConfig> = async (s, root) =>
    (await resolveDeploymentConfig(s, root)).config
): Promise<{ origin: string | null; healthUrl: string | null } | null> {
  if (projectRoot === null) return null;
  let config: DeploymentConfig;
  try {
    config = await load(service, projectRoot);
  } catch {
    // intentional-swallow: no loadable config is the documented null result.
    return null;
  }
  return { origin: publicOriginOf(config), healthUrl: config.healthUrl ?? null };
}
