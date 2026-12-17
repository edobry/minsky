/**
 * Where a service can be reached, read from its `deploy.config.ts` (mt#5327).
 *
 * Callers that need a service's address (the reviewer's retrigger endpoint, a
 * cockpit health probe) used to hardcode a hosting platform's URL, so moving
 * the service meant finding every copy. Reading the declaration keeps them on
 * whatever target the config names.
 */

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
 * Load `services/<service>/deploy.config.ts` and return what callers need to
 * reach it. Null when the config cannot be loaded, e.g. outside this
 * repository; callers then fall back to their own default.
 */
export async function resolveDeclaredEndpoints(
  service: string,
  projectRoot: string = process.cwd(),
  load: (service: string, projectRoot: string) => Promise<DeploymentConfig> = async (s, root) =>
    (await resolveDeploymentConfig(s, root)).config
): Promise<{ origin: string | null; healthUrl: string | null } | null> {
  let config: DeploymentConfig;
  try {
    config = await load(service, projectRoot);
  } catch {
    // intentional-swallow: no loadable config is the documented null result.
    return null;
  }
  return { origin: publicOriginOf(config), healthUrl: config.healthUrl ?? null };
}
