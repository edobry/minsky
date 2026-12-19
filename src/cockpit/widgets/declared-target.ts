/**
 * What a cockpit status widget needs to know about the deployment target a
 * service declares in `services/<service>/deploy.config.ts` (mt#5480):
 * where to probe, and what to tell the operator to do when the probe fails.
 *
 * Both the MCP-server and reviewer widgets used to hardcode Railway's URL and
 * "check Railway" wording, so after the 2026-12-15 move to local daemons they
 * probed a dead host and named a platform that no longer runs the service.
 * Reading the declaration keeps them on whatever target the config names, so
 * switching `PLATFORM` back to `railway` needs no cockpit change.
 */

import type { DeploymentConfig } from "@minsky/domain/deployment";

export interface DeclaredTarget {
  /** Declared platform ("local" | "railway"), or null when the config could not be read. */
  platform: string | null;
  /** Declared health URL, or null when unreadable / undeclared. */
  healthUrl: string | null;
  /** One sentence telling the operator how to recover the service on this platform. */
  remedy: string;
}

/** Remedy used when the declaration cannot be read. */
export const GENERIC_REMEDY = "Check the service's logs.";

/** Pure: project a loaded deploy config onto what the widgets need. */
export function describeDeclaredTarget(config: DeploymentConfig): DeclaredTarget {
  const platform = config.platform;
  let remedy: string;
  if (config.platform === "local") {
    remedy = `Restart the local daemon: ${config.local.startCommand}.`;
  } else if (config.platform === "railway") {
    remedy = "Check Railway logs.";
  } else {
    remedy = GENERIC_REMEDY;
  }
  return { platform, healthUrl: config.healthUrl ?? null, remedy };
}

/**
 * Load `services/<service>/deploy.config.ts` and describe it. Never rejects:
 * an unreadable config yields a target with null platform/healthUrl and the
 * generic remedy, so callers fall back to their own default URL.
 */
export async function resolveDeclaredTarget(
  service: string,
  load: (service: string) => Promise<DeploymentConfig> = async (s) => {
    // Lazy, so the cockpit does not pay the deployment-domain import cost at module load.
    const deployment = await import("@minsky/domain/deployment");
    const root = deployment.findServiceProjectRoot(s);
    if (root === null) throw new Error(`no deploy.config.ts found for ${s}`);
    return (await deployment.resolveDeploymentConfig(s, root)).config;
  }
): Promise<DeclaredTarget> {
  try {
    return describeDeclaredTarget(await load(service));
  } catch {
    // intentional-swallow: an unreadable declaration is the documented fallback result.
    return { platform: null, healthUrl: null, remedy: GENERIC_REMEDY };
  }
}
