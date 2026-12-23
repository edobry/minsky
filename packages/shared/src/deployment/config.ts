/**
 * Platform-neutral deployment configuration types and factory.
 *
 * Lives in @minsky/shared so service-boundary config files
 * (services/<svc>/deploy.config.ts) can import the factory without crossing
 * the deploy boundary (eslint-rules/no-escape-deploy-context.js).
 *
 * The runtime-side concerns (adapter registry, service resolution, adapter
 * implementations) live in src/domain/deployment/ and import these types
 * from here.
 *
 * See docs/deployment-platforms.md for the full design.
 *
 * Tracking task: mt#1730. Extended in mt#1964 with optional source + build
 * blocks for deploy-trigger reconciliation.
 */

/**
 * Registered platform discriminator. Extended by new adapters as they ship.
 */
export type PlatformName = "railway" | "local" | "not-deployed";

/**
 * Railway build-system selector.
 *
 * Structural mirror of `RailwayBuilder` in `scripts/railway/lib.ts`. The
 * synthesizer (chunk 2 / mt#2000) reads this discriminator to map to
 * Railway's `ServiceInstanceUpdateInput.builder` field. The duplication
 * here is intentional: this package must not import from scripts/ per
 * `eslint-rules/no-escape-deploy-context.js`. If new builders are added,
 * update both this type and `scripts/railway/lib.ts` together.
 */
export type RailwayBuilder = "NIXPACKS" | "DOCKERFILE" | "RAILPACK";

/**
 * Source-repo binding for a Railway service. Optional on
 * `RailwayDeploymentConfig` — services that haven't been migrated to
 * declarative deploy-trigger config (mt#1964 chunk 3 / mt#2001) omit this.
 *
 * `repo` and `branch` are optional (mt#2001 relaxation): some services
 * deploy via project-level Railway GitHub App integration and have
 * `source: null` on the serviceInstance — but `rootDirectory` (which IS
 * a top-level serviceInstance field) is still worth declaring for drift
 * detection. Such services declare `{ rootDirectory: "..." }` only.
 */
export interface RailwaySource {
  repo?: string;
  branch?: string;
  rootDirectory?: string;
  /** Optional check-suite branch filter — per Railway's source.checkSuites. */
  checkSuites?: string[];
  /** Docker image URI for image-based deploys (e.g., ghcr.io/org/repo:latest). */
  image?: string;
}

/**
 * Build configuration for a Railway service. Optional on
 * `RailwayDeploymentConfig` — services that haven't been migrated to
 * declarative deploy-trigger config omit this.
 */
export interface RailwayBuild {
  builder: RailwayBuilder;
  /** Required when builder === "DOCKERFILE". */
  dockerfilePath?: string;
  buildCommand?: string;
  watchPatterns?: string[];
  nixpacksConfigPath?: string;
}

/**
 * Railway-specific config block. Mirrors the IDs that
 * `scripts/railway/lib.ts`'s `defineRailwayConfig` declares, so Railway
 * services can import IDs from their existing `railway.config.ts` rather
 * than duplicating them.
 *
 * `source` and `build` are optional (mt#1964 chunk 1). When present, the
 * synthesizer (mt#2000) reconciles them against the live Railway service.
 * When absent, the synthesizer skips the deploy-trigger pass for that
 * service (env-var-only synthesis continues to work).
 */
export interface RailwayDeploymentConfig {
  projectId: string;
  environmentId: string;
  serviceId: string;
  /** Deploy-trigger source binding (mt#1964 chunk 1). */
  source?: RailwaySource;
  /** Build-system configuration (mt#1964 chunk 1). */
  build?: RailwayBuild;
}

/**
 * A service run as a long-lived process on an operator's own machine and
 * published through a tunnel, rather than deployed to a hosting platform.
 *
 * There is no build or release step to observe: "deployed" means the running
 * process was started from a checkout that contains the change. Nothing
 * deploys it on merge. A service that declares `selfRestart` restarts itself
 * once its checkout holds the change; any other is live only after an operator
 * reruns `startCommand`.
 */
export interface LocalDeploymentConfig {
  /**
   * Command that starts the service, run from `workingDirectory`. For a
   * service that declares `selfRestart` this is the manual fallback, not the
   * routine way a change goes live.
   */
  startCommand: string;
  /** Repo-relative directory the command runs from. */
  workingDirectory: string;
  /** Port the process listens on locally. */
  port: number;
  /** Public origin the tunnel exposes (e.g. a Tailscale Funnel host). */
  publicUrl: string;
  /**
   * Declared when the service restarts itself once the checkout it runs from
   * holds new code. Tools that report "the running instance predates this
   * change" read it to say "update the checkout and check again" instead of
   * "have the operator restart it". Leave it out for a service that only a
   * person restarts.
   */
  selfRestart?: LocalSelfRestart;
  /**
   * The name the tray app supervises this service under (`cockpit`, `mcp`,
   * `reviewer` or `ops`: the `daemon` field of its log's lifecycle records). Declared
   * so the service's restart history can be read from that log. Leave it out
   * for a service the tray does not supervise: its restart count is then
   * reported as unknown.
   */
  trayDaemon?: string;
  /**
   * Declared when a new version does not come from the checkout at all: it is
   * built elsewhere and someone has to bring it in (an image in a local
   * cluster). Tools then say that instead of "update the checkout and restart".
   */
  rollout?: LocalRollout;
}

/** How a new version gets into a service that no checkout update or restart can change. */
export interface LocalRollout {
  /** The command that brings a new version in, as a path from the repository's root. */
  command: string;
  /** Who runs it, as a noun phrase; may end with a parenthesis of conditions. */
  runBy: string;
  /**
   * Repo-relative files that change what gets built although no process loads
   * them, so a merge that changes only these still concerns the service.
   */
  imageFiles: readonly string[];
}

/** The one sentence every tool prints for a service with a {@link LocalRollout}. */
export function describeRollout({ command, runBy }: LocalRollout): string {
  return `a new version comes in only through \`${command}\`, run by ${runBy}: tell them.`;
}

/** How a local service picks up new code without a person restarting it. */
export interface LocalSelfRestart {
  /**
   * What triggers the restart, as a clause that reads after "it restarts
   * itself:" (lower-case start, no closing full stop). Say which changes
   * trigger it: a change outside that set leaves the service running, and the
   * reader is then pointed at `startCommand`.
   */
  how: string;
  /**
   * Seconds after its checkout is updated within which an idle service has
   * normally restarted. Reported to the reader as how long to wait before
   * checking again; a small multiple of it is when a missing restart stops
   * being routine.
   */
  expectWithinSeconds: number;
}

/**
 * Minutes after a checkout update past which a self-restarting service that
 * has still not restarted will not restart by waiting longer: either the
 * change did not touch what triggers its restart, or the restart failed. Five
 * times its expected delay, rounded up. One definition, so the tools that
 * quote it cannot disagree.
 */
export function selfRestartOverdueMinutes(selfRestart: LocalSelfRestart): number {
  return Math.max(1, Math.ceil((selfRestart.expectWithinSeconds * 5) / 60));
}

/**
 * Fields every platform variant shares.
 *
 * `healthUrl` is the single source of truth for a service's health URL
 * (mt#1302): monitors and tools read it rather than hardcoding URLs. When
 * absent, health probing is skipped for that service.
 */
interface DeploymentConfigBase {
  /**
   * Public HTTP URL for the health endpoint, used by the post-deploy health
   * monitor (scripts/post-deploy-health-monitor.ts, mt#1302) and, for a
   * `local` target, by the local adapter itself. Probed via GET; a 200
   * response is considered healthy. Null = no HTTP health check.
   *
   * Examples:
   *   "https://minsky-mcp-production.up.railway.app/health"
   *   "https://cockpit-preview-production.up.railway.app/api/health"
   */
  healthUrl?: string | null;
}

export type RailwayTargetConfig = DeploymentConfigBase & {
  platform: "railway";
  railway: RailwayDeploymentConfig;
  /**
   * A service that has run locally may keep its local block while on Railway,
   * mirroring {@link LocalTargetConfig.railway}, so switching either way is a
   * change of `platform` alone. Nothing reads it while `platform` is
   * `"railway"`.
   */
  local?: LocalDeploymentConfig;
};

export type LocalTargetConfig = DeploymentConfigBase & {
  platform: "local";
  local: LocalDeploymentConfig;
  /**
   * The service's Railway coordinates, kept while it runs locally so moving
   * back is a change of `platform` alone. Nothing reads this block while
   * `platform` is `"local"`.
   */
  railway?: RailwayDeploymentConfig;
};

/**
 * A service that runs nowhere at present. Deploy tools report it as "not
 * deployed" with `reason`, instead of probing a target that does not exist.
 * Moving it back to a real platform is a change of `platform` alone: any
 * `railway` or `local` block kept here is dormant, and nothing reads it.
 */
export type NotDeployedTargetConfig = DeploymentConfigBase & {
  platform: "not-deployed";
  /** Why it is not running, and what would change that. Shown to the reader of a deploy tool. */
  reason: string;
  railway?: RailwayDeploymentConfig;
  local?: LocalDeploymentConfig;
};

/**
 * Discriminated union over platform-specific config blocks. Adding a new
 * platform extends this type with a new variant and a new entry in
 * `PlatformName`. Narrow on `platform` before reading a platform block.
 */
export type DeploymentConfig = RailwayTargetConfig | LocalTargetConfig | NotDeployedTargetConfig;

/**
 * Factory used by `services/<svc>/deploy.config.ts` files. Pure pass-through
 * today; the typed shape is what catches misconfiguration at authoring time.
 *
 * ```ts
 * // services/minsky-mcp/deploy.config.ts
 * import { defineDeployment } from "@minsky/shared/deployment-config";
 *
 * export default defineDeployment({
 *   platform: "railway",
 *   railway: {
 *     projectId: "...",
 *     environmentId: "...",
 *     serviceId: "...",
 *     // Optional (mt#1964) — declare source/build for the deploy-trigger
 *     // synthesizer to reconcile. Omit for services not yet migrated.
 *     source: { repo: "edobry/minsky", branch: "main", rootDirectory: "services/site" },
 *     build: { builder: "NIXPACKS" },
 *   },
 * });
 * ```
 */
export function defineDeployment(config: DeploymentConfig): DeploymentConfig {
  return config;
}

export function isPlatformName(value: string): value is PlatformName {
  return value === "railway" || value === "local" || value === "not-deployed";
}
