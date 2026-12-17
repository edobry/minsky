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
 * A merge does not reach the process by itself: the checkout must be updated,
 * and a process that restarts itself does so only on that update (the MCP
 * daemon's staleness detector). So `waitForLatestDeployment` does not
 * poll: an instance that predates `notBefore`, does not report when it
 * started, or cannot be shown to contain `expectCommitSha` will not be replaced
 * by waiting, and the wait reports the restart command at once instead of
 * burning its timeout.
 */

import { injectable } from "tsyringe";
import type { CommitContainmentCheck } from "../build-identity";
import { gitCommitContains } from "../commit-containment";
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
 * The running instance cannot be shown to run the change being verified.
 * Waiting will not help: a local instance is replaced only when someone
 * restarts it from an updated checkout.
 */
export class LocalRestartRequiredError extends Error {
  constructor(
    public readonly reason: string,
    public readonly running: DeploymentRecord,
    public readonly startCommand: string,
    public readonly workingDirectory: string
  ) {
    super(
      `${reason} A merge does not reach a local deployment by itself, so waiting will not help: ` +
        `update the checkout that holds \`${workingDirectory}\`, then restart it with \`${startCommand}\`.`
    );
    this.name = "LocalRestartRequiredError";
  }
}

interface Observation {
  record: DeploymentRecord;
  /** False when the instance did not report `startedAt` (or was not reached). */
  startTimeKnown: boolean;
}

@injectable()
export class LocalDeploymentAdapter implements DeploymentPlatformAdapter {
  constructor(
    private readonly config: LocalTargetConfig,
    private readonly fetchHealth: HealthFetcher = defaultFetchHealth,
    private readonly now: () => Date = () => new Date(),
    private readonly contains: CommitContainmentCheck = gitCommitContains
  ) {}

  async getLatestDeploymentStatus(): Promise<DeploymentRecord> {
    return (await this.observe()).record;
  }

  async waitForLatestDeployment(options: WaitForLatestOptions = {}): Promise<DeploymentRecord> {
    const { record, startTimeKnown } = await this.observe();
    try {
      await options.onStatusObserved?.(record);
    } catch {
      // intentional-swallow: the observer is best-effort by contract (WaitForLatestOptions).
    }
    // An unreachable or failing instance is its own answer: return it.
    if (record.status !== "SUCCESS") return record;

    if (options.notBefore !== undefined) {
      if (!startTimeKnown) {
        this.restartRequired(
          `The local instance does not report when it started, so it cannot be shown to have ` +
            `started after ${options.notBefore}; it predates the health fields that would say.`,
          record
        );
      }
      if (Date.parse(record.createdAt) < Date.parse(options.notBefore)) {
        this.restartRequired(
          `The local instance started at ${record.createdAt}` +
            `${record.commitHash ? ` on commit ${record.commitHash}` : ""}, before ` +
            `${options.notBefore}, so it is not running this change.`,
          record
        );
      }
    }

    const expected = options.expectCommitSha;
    if (expected !== undefined) {
      const running = record.commitHash;
      if (running === null) {
        this.restartRequired(
          `The local instance does not report its commit, so it cannot be shown to run ${expected}.`,
          record
        );
      } else if (!sameCommit(running, expected)) {
        const contained = await this.contains(expected, running);
        if (contained === false) {
          this.restartRequired(
            `The local instance runs ${running}, which does not contain ${expected}.`,
            record
          );
        }
        if (contained === null) {
          this.restartRequired(
            `Could not tell whether the local instance's commit ${running} contains ${expected}: ` +
              "git could not answer in this checkout (is one of them not fetched?).",
            record
          );
        }
      }
    }
    return record;
  }

  async getDeploymentLogs(
    _deploymentId: string,
    _type: LogType,
    _lines?: number
  ): Promise<LogLine[]> {
    throw new Error(
      "A local deployment keeps no log store: its output goes wherever the process running from " +
        `${this.config.local.workingDirectory} writes it, either the terminal that started it or ` +
        "the log file of the service manager that supervises it."
    );
  }

  private restartRequired(reason: string, record: DeploymentRecord): never {
    throw new LocalRestartRequiredError(
      reason,
      record,
      this.config.local.startCommand,
      this.config.local.workingDirectory
    );
  }

  private async observe(): Promise<Observation> {
    const url = this.config.healthUrl;
    const observedAt = this.now().toISOString();
    if (!url) {
      return { record: this.record("UNKNOWN", null, observedAt, false), startTimeKnown: false };
    }
    let response: Awaited<ReturnType<HealthFetcher>>;
    try {
      response = await this.fetchHealth(url, HEALTH_TIMEOUT_MS);
    } catch {
      // intentional-swallow: an unreachable instance is reported as CRASHED, which is the finding.
      return { record: this.record("CRASHED", null, observedAt, false), startTimeKnown: false };
    }
    if (!response.ok) {
      return { record: this.record("CRASHED", null, observedAt, false), startTimeKnown: false };
    }
    const body = (response.body ?? {}) as HealthBody;
    const commit = typeof body.commit === "string" && body.commit !== "" ? body.commit : null;
    const startedAt =
      typeof body.startedAt === "string" && !Number.isNaN(Date.parse(body.startedAt))
        ? body.startedAt
        : null;
    // With no reported start, createdAt is the observation time and the id is
    // `local:unknown`; the wait above refuses to treat that as a fresh start.
    return {
      record: this.record("SUCCESS", commit, startedAt ?? observedAt, startedAt !== null),
      startTimeKnown: startedAt !== null,
    };
  }

  private record(
    status: DeploymentRecord["status"],
    commitHash: string | null,
    createdAt: string,
    startTimeKnown: boolean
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

/** Same commit, allowing either side to be an abbreviated SHA. */
function sameCommit(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x.startsWith(y) || y.startsWith(x);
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
