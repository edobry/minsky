/**
 * Whether each Ops background job is off, in dry-run or live, and which
 * setting said so.
 *
 * Precedence, per job:
 *
 * 1. Environment variables (`<PREFIX>_ENABLED`, `<PREFIX>_EXECUTE`). If either
 *    is set for a job, the variables alone decide that job. Hosted deployments
 *    set them, and so does the tray when another process owns a job.
 * 2. The local setting `ops.jobs.<job-name>` in the user config file.
 * 3. The built-in default, which is never live for a job that has a dry-run.
 *
 * A job is live only when a setting says so: `<PREFIX>_EXECUTE`, or `live`.
 *
 * Documented in `./README.md`.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { getUserConfigDir, userConfigFiles } from "@minsky/domain/configuration/sources/user";
import { isExecuteFlagValue } from "./env";

export const OPS_JOB_MODES = ["off", "dry-run", "live"] as const;
export type OpsJobMode = (typeof OPS_JOB_MODES)[number];

/** `enrollment` is for the Conductor jobs, which have their own local opt-in. */
export type OpsJobSource = "environment" | "local" | "default" | "enrollment";

/** What the local config file says about the jobs. */
export interface OpsLocalSettings {
  /** The config file that was read, or null when there is none. */
  file: string | null;
  /** `ops.jobs` as written, keyed by job name. Values are checked per job. */
  jobs: Record<string, unknown>;
  /** What could not be read or understood. Never quotes the file's contents. */
  problems: string[];
}

export const NO_LOCAL_SETTINGS: OpsLocalSettings = { file: null, jobs: {}, problems: [] };

export interface OpsJob {
  name: string;
  envPrefix: string;
  /** Absent or null for a job that writes whenever it runs. */
  executeFlag?: string | null;
  /** False for a job with an execute flag but no dry-run: it runs only when live. */
  hasDryRun?: boolean;
}

export interface OpsJobDecision {
  mode: OpsJobMode;
  source: OpsJobSource;
  /** The variables or the config key that decided, and why the mode was lowered if it was. */
  detail: string;
}

export interface OpsJobContext {
  env: Record<string, string | undefined>;
  local: OpsLocalSettings;
  /** Whether this process runs the job when nothing says otherwise. */
  defaultOn: boolean;
  /**
   * True only in the supervised local daemon. Any other Ops process on the
   * machine reads the same config file, and must not run a job live beside it.
   */
  localLiveAllowed: boolean;
}

export function localSettingKey(jobName: string): string {
  return `ops.jobs.${jobName}`;
}

function isJobMode(value: unknown): value is OpsJobMode {
  return (OPS_JOB_MODES as readonly unknown[]).includes(value);
}

function isSet(raw: string | undefined): raw is string {
  return raw !== undefined && raw !== "";
}

export function decideOpsJob(job: OpsJob, context: OpsJobContext): OpsJobDecision {
  const { env, local, defaultOn } = context;
  const enabledName = `${job.envPrefix}_ENABLED`;
  const enabledRaw = env[enabledName];
  const executeRaw = job.executeFlag ? env[job.executeFlag] : undefined;
  const hasDryRun = Boolean(job.executeFlag) && job.hasDryRun !== false;

  if (isSet(enabledRaw) || isSet(executeRaw)) {
    const names = [
      isSet(enabledRaw) ? enabledName : null,
      isSet(executeRaw) ? job.executeFlag : null,
    ].filter(Boolean);
    const detail = names.join(", ");
    const on = isSet(enabledRaw) ? enabledRaw === "true" || enabledRaw === "1" : defaultOn;
    if (!on) return { mode: "off", source: "environment", detail };
    if (!job.executeFlag || isExecuteFlagValue(executeRaw)) {
      return { mode: "live", source: "environment", detail };
    }
    if (hasDryRun) return { mode: "dry-run", source: "environment", detail };
    return {
      mode: "off",
      source: "environment",
      detail: `${detail}; no dry-run mode, so it also needs ${job.executeFlag}=true`,
    };
  }

  if (Object.hasOwn(local.jobs, job.name)) {
    const key = localSettingKey(job.name);
    const value = local.jobs[job.name];
    if (!isJobMode(value)) {
      return {
        mode: "off",
        source: "local",
        detail: `${key} is not one of ${OPS_JOB_MODES.join(", ")}, so the job is off`,
      };
    }
    if (value === "live" && !context.localLiveAllowed) {
      return {
        mode: hasDryRun ? "dry-run" : "off",
        source: "local",
        detail: `${key}: live applies only to the supervised local daemon`,
      };
    }
    if (value === "dry-run" && !hasDryRun) {
      return { mode: "off", source: "local", detail: `${key}: this job has no dry-run mode` };
    }
    return { mode: value, source: "local", detail: key };
  }

  const mode: OpsJobMode = !defaultOn
    ? "off"
    : hasDryRun
      ? "dry-run"
      : job.executeFlag
        ? "off"
        : "live";
  return { mode, source: "default", detail: "built-in default" };
}

export interface LocalSettingsFiles {
  directory: string;
  /** Returns null when the file does not exist. */
  read(path: string): string | null;
}

function diskFiles(): LocalSettingsFiles {
  return {
    directory: getUserConfigDir(),
    read: (path) => (existsSync(path) ? readFileSync(path, "utf8") : null),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Read `ops.jobs` from the user config file, the same file the configuration
 * loader picks. Only the user file: a setting committed with the project would
 * reach every machine.
 */
export function readOpsLocalSettings(files: LocalSettingsFiles = diskFiles()): OpsLocalSettings {
  const problems: string[] = [];
  for (const name of userConfigFiles) {
    const file = join(files.directory, name);
    let parsed: unknown;
    try {
      const text = files.read(file);
      if (text === null) continue;
      parsed = parse(text);
    } catch {
      // intentional-swallow: recorded below. The parser's message quotes the
      // offending line, and this file holds credentials.
      problems.push(`${file} could not be read as config, so no job setting came from it`);
      continue;
    }
    if (!isRecord(parsed)) continue;
    const ops = parsed["ops"];
    const jobs = isRecord(ops) ? ops["jobs"] : undefined;
    if ((ops != null && !isRecord(ops)) || (jobs != null && !isRecord(jobs))) {
      problems.push(`ops.jobs in ${file} is not a map of job names to modes`);
    }
    return { file, jobs: isRecord(jobs) ? jobs : {}, problems };
  }
  return { file: null, jobs: {}, problems };
}

/** Names in the local setting that reach no job, as readable problems. */
export function unusedLocalSettingProblems(
  local: OpsLocalSettings,
  jobs: readonly { name: string; fixedSchedule?: boolean }[]
): string[] {
  return Object.keys(local.jobs).flatMap((name) => {
    const job = jobs.find((candidate) => candidate.name === name);
    const settable = jobs.filter((candidate) => !candidate.fixedSchedule).map((j) => j.name);
    if (!job) {
      return [
        `${localSettingKey(name)} names no Ops job and is ignored. Jobs: ${settable.join(", ")}`,
      ];
    }
    return job.fixedSchedule
      ? [`${localSettingKey(name)} is ignored: this job is switched by its own enrollment`]
      : [];
  });
}
