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
 * daemon's staleness detector, the reviewer's staleness exit). So
 * `waitForLatestDeployment` does not poll: an instance that predates
 * `notBefore`, does not report when it started, or cannot be shown to contain
 * `expectCommitSha` is reported at once instead of burning the timeout. What
 * the report asks for depends on the target. A service that declares
 * `local.selfRestart` is expected to restart by itself, so the caller is told
 * to update the checkout and check again, and not to ask the operator. Any
 * other is told the restart command.
 */

import { injectable } from "tsyringe";
import {
  APPLY_MIGRATIONS_COMMAND,
  CHECK_MIGRATIONS_COMMAND,
} from "../../persistence/schema-status";
import type { CommitContainmentCheck } from "../build-identity";
import { gitCommitContains } from "../commit-containment";
import {
  selfRestartOverdueMinutes,
  type DeploymentConfig,
  type LocalSelfRestart,
  type LocalTargetConfig,
} from "../config";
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
  schema?: unknown;
}

/**
 * What the instance says about its database schema, when it says anything.
 * Mirrors `SchemaStatus` (persistence/schema-status.ts) as read off the wire.
 */
type ReportedSchema =
  | { state: "current" }
  | { state: "behind"; pendingTags: string[] }
  | { state: "unknown"; reason: string };

/** Null when the body carries no recognisable `schema` (an instance that does not report one). */
function readReportedSchema(raw: unknown): ReportedSchema | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { state, pendingTags, reason } = raw as Record<string, unknown>;
  if (state === "current") return { state };
  if (state === "behind") {
    const tags = Array.isArray(pendingTags)
      ? pendingTags.filter((tag): tag is string => typeof tag === "string")
      : [];
    return { state, pendingTags: tags };
  }
  if (state === "unknown") {
    return { state, reason: typeof reason === "string" ? reason : "no reason given" };
  }
  return null;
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
 * What to do about a local instance that is not running the change, as one
 * line (the CLI prints only the first line of an error).
 *
 * A service that declares `selfRestart` restarts once its checkout holds the
 * change, so the remedy is the checkout and a second look, and asking the
 * operator for a restart is named as the wrong move: that request is what this
 * wording exists to stop. A service's own trigger can be narrower than the
 * files a merge is verified against (the MCP daemon restarts on source, not on
 * a manifest-only change), so the message also says what a restart that never
 * comes means and names the command that forces one. Any other service is
 * replaced only when someone restarts it.
 */
export function localRestartRemedy(
  startCommand: string,
  workingDirectory: string,
  selfRestart?: LocalSelfRestart
): string {
  if (selfRestart === undefined) {
    return (
      "A merge does not reach a local deployment by itself, so waiting will not help: " +
      `update the checkout that holds \`${workingDirectory}\`, then restart it with \`${startCommand}\`.`
    );
  }
  return (
    `This service restarts itself once the checkout that holds \`${workingDirectory}\` contains ` +
    `the change: ${selfRestart.how}. If that checkout is behind, update it; then run this check ` +
    `again in about ${selfRestart.expectWithinSeconds} seconds. Do not ask the operator to ` +
    `restart it. If it has still not restarted ${selfRestartOverdueMinutes(selfRestart)} minutes ` +
    "after its checkout was updated, the change did not touch what triggers its restart or the " +
    `restart failed; \`${startCommand}\` forces one.`
  );
}

/**
 * The running instance cannot be shown to run the change being verified. The
 * check does not wait: for a service that restarts itself the caller is told
 * to update the checkout and check again, and for any other, to restart it.
 */
export class LocalRestartRequiredError extends Error {
  constructor(
    public readonly reason: string,
    public readonly running: DeploymentRecord,
    public readonly startCommand: string,
    public readonly workingDirectory: string,
    /** Present when the service restarts itself; see {@link localRestartRemedy}. */
    public readonly selfRestart?: LocalSelfRestart
  ) {
    super(`${reason} ${localRestartRemedy(startCommand, workingDirectory, selfRestart)}`);
    this.name = "LocalRestartRequiredError";
  }
}

/**
 * The instance runs the change, but it has not confirmed that the database it
 * serves from has the migrations that change shipped with. Restarting will not
 * help. `kind` separates the two cases because their remedies differ: `behind`
 * is confirmed drift and is fixed by applying the migrations; `unknown` is an
 * unmade comparison, and applying DDL on it would be acting without evidence.
 */
export class LocalSchemaNotCurrentError extends Error {
  constructor(
    public readonly kind: "behind" | "unknown",
    reason: string,
    public readonly running: DeploymentRecord
  ) {
    super(
      kind === "behind"
        ? `${reason} Nothing applies migrations for a local deployment automatically: run ` +
            `\`${APPLY_MIGRATIONS_COMMAND}\`, then run this check again (the instance re-reads ` +
            "the ledger within about 30 seconds; no restart is needed)."
        : `${reason} That is not evidence of pending migrations, so do not apply any on this ` +
            "alone. Run this check again in about 30 seconds (a freshly started instance needs " +
            `a moment for its first ledger read); if it persists, resolve the reason given, and ` +
            `\`${CHECK_MIGRATIONS_COMMAND}\` shows the comparison by hand.`
    );
    this.name = "LocalSchemaNotCurrentError";
  }
}

interface Observation {
  record: DeploymentRecord;
  /** Null when the instance does not report its schema status. */
  schema: ReportedSchema | null;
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
    const { record, startTimeKnown, schema } = await this.observe();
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

    // Last, so a stale instance is told to restart first: its schema report
    // describes the old build's migrations, not the change being verified.
    if (schema?.state === "behind") {
      const tags = schema.pendingTags;
      throw new LocalSchemaNotCurrentError(
        "behind",
        `The local instance is running, but ${tags.length > 0 ? `${tags.length} ` : ""}` +
          `migration(s) shipped with it are not applied to its database` +
          `${tags.length > 0 ? `: ${tags.join(", ")}` : ""}.`,
        record
      );
    }
    if (schema?.state === "unknown") {
      throw new LocalSchemaNotCurrentError(
        "unknown",
        `The local instance is running, but has not confirmed that its migrations are applied ` +
          `(${schema.reason}).`,
        record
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
      this.config.local.workingDirectory,
      this.config.local.selfRestart
    );
  }

  private async observe(): Promise<Observation> {
    const url = this.config.healthUrl;
    const observedAt = this.now().toISOString();
    if (!url) {
      return {
        record: this.record("UNKNOWN", null, observedAt, false),
        startTimeKnown: false,
        schema: null,
      };
    }
    let response: Awaited<ReturnType<HealthFetcher>>;
    try {
      response = await this.fetchHealth(url, HEALTH_TIMEOUT_MS);
    } catch {
      // intentional-swallow: an unreachable instance is reported as CRASHED, which is the finding.
      return {
        record: this.record("CRASHED", null, observedAt, false),
        startTimeKnown: false,
        schema: null,
      };
    }
    if (!response.ok) {
      return {
        record: this.record("CRASHED", null, observedAt, false),
        startTimeKnown: false,
        schema: null,
      };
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
      schema: readReportedSchema(body.schema),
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
