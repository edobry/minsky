/**
 * Deployment adapter for a service run as a process on an operator's machine
 * (`platform: "local"` in `services/<svc>/deploy.config.ts`, mt#5327).
 *
 * There is no platform to ask what was deployed. The running process answers
 * for itself on its health endpoint: `commit` (git HEAD when it started),
 * `startedAt`, `host`. That maps onto a `DeploymentRecord` whose `createdAt` is
 * the process start, so the caller's existing `notBefore` and `expectCommitSha`
 * checks work unchanged.
 *
 * Nothing restarts the process on merge. So `waitForLatestDeployment` does not
 * poll: an instance that predates `notBefore` will not be replaced by waiting,
 * and the wait reports the restart command at once instead of burning its
 * timeout.
 */

import { injectable } from "tsyringe";
import type { DeploymentConfig, LocalTargetConfig } from "../config";
import type {
  DeploymentPlatformAdapter,
  DeploymentRecord,
  LogLine,
  LogType,
  WaitForLatestOptions,
} from "../types";

const HEALTH_TIMEOUT_MS = 10_000;

/** The health-endpoint fields the local adapter reads. */
interface HealthBody {
  status?: unknown;
  commit?: unknown;
  startedAt?: unknown;
}

export type HealthFetcher = (
  url: string,
  timeoutMs: number
) => Promise<{ ok: boolean; status: number; body: unknown }>;

const defaultFetchHealth: HealthFetcher = async (url, timeoutMs) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // intentional-swallow: a non-JSON body is reported as a body with no identity fields.
    body = null;
  }
  return { ok: res.ok, status: res.status, body };
};

/**
 * The running instance predates the change being verified. Waiting will not
 * help: a local instance is replaced only when someone restarts it.
 */
export class LocalRestartRequiredError extends Error {
  constructor(
    public readonly notBefore: string,
    public readonly running: DeploymentRecord,
    public readonly startCommand: string,
    public readonly workingDirectory: string
  ) {
    super(
      `The local instance started at ${running.createdAt}` +
        `${running.commitHash ? ` on commit ${running.commitHash}` : ""}, before ${notBefore}, ` +
        "so it is not running this change. Nothing restarts a local deployment on merge: " +
        `update the checkout, then restart it with \`${startCommand}\` from ${workingDirectory}.`
    );
    this.name = "LocalRestartRequiredError";
  }
}

@injectable()
export class LocalDeploymentAdapter implements DeploymentPlatformAdapter {
  constructor(
    private readonly config: LocalTargetConfig,
    private readonly fetchHealth: HealthFetcher = defaultFetchHealth,
    private readonly now: () => Date = () => new Date()
  ) {}

  async getLatestDeploymentStatus(): Promise<DeploymentRecord> {
    const url = this.config.healthUrl;
    const observedAt = this.now().toISOString();
    if (!url) {
      return this.record("UNKNOWN", null, observedAt);
    }
    let response: Awaited<ReturnType<HealthFetcher>>;
    try {
      response = await this.fetchHealth(url, HEALTH_TIMEOUT_MS);
    } catch {
      // intentional-swallow: an unreachable instance is reported as CRASHED, which is the finding.
      return this.record("CRASHED", null, observedAt);
    }
    if (!response.ok) {
      return this.record("CRASHED", null, observedAt);
    }
    const body = (response.body ?? {}) as HealthBody;
    const commit = typeof body.commit === "string" && body.commit !== "" ? body.commit : null;
    const startedAt =
      typeof body.startedAt === "string" && !Number.isNaN(Date.parse(body.startedAt))
        ? body.startedAt
        : null;
    return this.record("SUCCESS", commit, startedAt ?? observedAt, startedAt !== null);
  }

  async waitForLatestDeployment(options: WaitForLatestOptions = {}): Promise<DeploymentRecord> {
    const record = await this.getLatestDeploymentStatus();
    try {
      await options.onStatusObserved?.(record);
    } catch {
      // intentional-swallow: the observer is best-effort by contract (WaitForLatestOptions).
    }
    if (
      options.notBefore !== undefined &&
      record.status === "SUCCESS" &&
      Date.parse(record.createdAt) < Date.parse(options.notBefore)
    ) {
      throw new LocalRestartRequiredError(
        options.notBefore,
        record,
        this.config.local.startCommand,
        this.config.local.workingDirectory
      );
    }
    return record;
  }

  async getDeploymentLogs(
    _deploymentId: string,
    _type: LogType,
    _lines?: number
  ): Promise<LogLine[]> {
    throw new Error(
      "A local deployment keeps no log store: its output goes to the terminal that ran " +
        `\`${this.config.local.startCommand}\` in ${this.config.local.workingDirectory}.`
    );
  }

  private record(
    status: DeploymentRecord["status"],
    commitHash: string | null,
    createdAt: string,
    startTimeKnown = false
  ): DeploymentRecord {
    return {
      id: startTimeKnown ? `local:${createdAt}` : "local:unknown",
      status,
      commitHash,
      commitMessage: null,
      imageDigest: null,
      createdAt,
      finishedAt: status === "SUCCESS" ? createdAt : null,
      durationMs: status === "SUCCESS" ? 0 : null,
      url: this.config.local.publicUrl,
    };
  }
}

/** Adapter factory used by the registry. */
export function localAdapterFactory(config: DeploymentConfig): LocalDeploymentAdapter {
  if (config.platform !== "local") {
    throw new Error(
      `localAdapterFactory invoked with non-local config (platform="${config.platform}")`
    );
  }
  return new LocalDeploymentAdapter(config);
}
