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
import { isLoopbackUrl } from "@minsky/domain/deployment/loopback";

export {
  REVIEWER_PORTS,
  reviewerOwner,
  type ReadOwnership,
} from "@minsky/shared/local-service-ownership";

export interface DeclaredTarget {
  /** Declared platform ("local" | "railway"), or null when the config could not be read. */
  platform: string | null;
  /** Declared health URL, or null when unreadable / undeclared. */
  healthUrl: string | null;
  /** One sentence telling the operator how to recover the service on this platform. */
  remedy: string;
  /**
   * Where the process itself answers (mt#5483). For a `local` target this is
   * the loopback port the config declares, whatever `healthUrl` points at; for
   * any other platform it is the declared `healthUrl`. Null when unreadable.
   */
  processHealthUrl: string | null;
  /**
   * The public entry point's health URL, when the service has one that is a
   * different endpoint from {@link processHealthUrl} (the reviewer's Funnel
   * host). Null when the two are the same endpoint, so one probe answers both.
   */
  publicHealthUrl: string | null;
  /** The command that restarts the service by hand, when the config declares one. */
  restartCommand: string | null;
  /**
   * How long the service declares it takes to restart itself onto new code
   * (`local.selfRestart.expectWithinSeconds`). Null when it declares no bound.
   */
  restartExpectedWithinSeconds: number | null;
}

const LOOPBACK_ORIGIN = "http://127.0.0.1";
const DEFAULT_HEALTH_PATH = "/health";

/** The path a health URL names, so the loopback probe asks for the same resource. */
function healthPathOf(url: string | null): string {
  if (!url) return DEFAULT_HEALTH_PATH;
  try {
    const { pathname, search } = new URL(url);
    return `${pathname}${search}`;
  } catch {
    // intentional-swallow: an unparseable declared URL falls back to the conventional path.
    return DEFAULT_HEALTH_PATH;
  }
}

/** Whether `url` is this machine's loopback on `port`: the same endpoint as the process probe. */
function isLoopbackOnPort(url: string, port: number): boolean {
  if (!isLoopbackUrl(url)) return false;
  const parsed = new URL(url);
  const defaultPort = parsed.protocol === "https:" ? 443 : 80;
  return (parsed.port === "" ? defaultPort : Number(parsed.port)) === port;
}

/** Remedy used when the declaration cannot be read. */
export const GENERIC_REMEDY = "Check the service's logs.";

/** What a widget gets when the declaration cannot be read: nothing declared, the generic remedy. */
export const UNREADABLE_TARGET: DeclaredTarget = {
  platform: null,
  healthUrl: null,
  remedy: GENERIC_REMEDY,
  processHealthUrl: null,
  publicHealthUrl: null,
  restartCommand: null,
  restartExpectedWithinSeconds: null,
};

/** Pure: project a loaded deploy config onto what the widgets need. */
export function describeDeclaredTarget(config: DeploymentConfig): DeclaredTarget {
  const platform = config.platform;
  const healthUrl = config.healthUrl ?? null;
  if (config.platform === "local") {
    const { port, startCommand, selfRestart, rollout } = config.local;
    const processHealthUrl = `${LOOPBACK_ORIGIN}:${port}${healthPathOf(healthUrl)}`;
    return {
      platform,
      healthUrl,
      // A service whose versions arrive as images has no restart to offer here.
      remedy: rollout
        ? `It does not run from a checkout: tell ${rollout.runBy}.`
        : `Restart the local daemon: ${startCommand}.`,
      processHealthUrl,
      publicHealthUrl: healthUrl !== null && !isLoopbackOnPort(healthUrl, port) ? healthUrl : null,
      restartCommand: rollout ? null : startCommand,
      restartExpectedWithinSeconds: selfRestart?.expectWithinSeconds ?? null,
    };
  }
  return {
    platform,
    healthUrl,
    remedy: config.platform === "railway" ? "Check Railway logs." : GENERIC_REMEDY,
    processHealthUrl: healthUrl,
    publicHealthUrl: null,
    restartCommand: null,
    restartExpectedWithinSeconds: null,
  };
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
    return UNREADABLE_TARGET;
  }
}
