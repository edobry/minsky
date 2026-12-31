/**
 * The real dependencies of an enrolment pass (`@minsky/domain/session/cloud/enrollment`),
 * used by the cockpit's sweeper and by `scripts/cloud-workspace/claude-enrollment.ts`.
 *
 * Each pass reads the configuration from its files again, so a credential or a
 * tag that was missing when the process started is found without a restart
 * (ADR-035). Kept between passes are the GitHub token provider, which caches its
 * token until shortly before it expires, and the address of `origin`.
 */

import { createTokenProvider, type TokenProvider } from "@minsky/domain/auth";
import { type Configuration, CustomConfigFactory } from "@minsky/domain/configuration";
import {
  createBranchWithMessage,
  deleteBranch,
  listBranchesSince,
  readBranchCreator,
  readBranchHead,
} from "@minsky/domain/repository/github-branch-message";
import { createOctokit, type GitHubContext } from "@minsky/domain/repository/github-pr-operations";
import {
  ENROLL_KEY_CALL_LIMIT_MS,
  ENROLL_TOKEN_LIMIT_MS,
  type EnrollmentDeps,
  type EnrollmentReport,
  type EnrollmentSettings,
  type EnrollmentState,
  sweepEnrollments,
} from "@minsky/domain/session/cloud/enrollment";
import {
  createWorkerKey,
  deleteWorkerKey,
  type FetchLike,
  storedClientSecret,
  WorkerKeyError,
} from "@minsky/domain/tailscale/worker-keys";
import { parseGitHubOwnerRepo } from "@minsky/domain/uri-utils";

const GIT_LIMIT_MS = 5_000;
const DEFAULT_PER_DEVICE_PER_HOUR = 6;
const DEFAULT_TOTAL_PER_HOUR = 30;

type GitHubConfig = Configuration["github"];

/** What a pass takes from the world. */
export interface EnrollmentEnvironment {
  /** The configuration as its files say now. */
  loadConfig(): Promise<Pick<Configuration, "claudeCloud" | "github" | "tailscale">>;
  /** The address of the remote `origin`, or "" without one. */
  originUrl(): Promise<string>;
  tokens(github: GitHubConfig): TokenProvider;
  fetch: FetchLike;
  connect: typeof createOctokit;
  now(): number;
}

export function realEnrollmentEnvironment(directory: string): EnrollmentEnvironment {
  return {
    loadConfig: async () => {
      const provider = await new CustomConfigFactory().createProvider({
        workingDirectory: directory,
      });
      return provider.getConfig();
    },
    originUrl: async () => {
      const child = Bun.spawn(["git", "remote", "get-url", "origin"], {
        cwd: directory,
        timeout: GIT_LIMIT_MS,
        stdout: "pipe",
        stderr: "ignore",
      });
      const stdout = await new Response(child.stdout).text();
      return (await child.exited) === 0 ? stdout.trim() : "";
    },
    tokens: (github) => createTokenProvider(github ?? {}, github?.token ?? ""),
    fetch: (url, init) => fetch(url, init),
    connect: createOctokit,
    now: Date.now,
  };
}

export interface EnrollmentPassOptions {
  state: EnrollmentState;
  /** Say what a pass would do, and create nothing. */
  dryRun?: boolean;
  /** Look at this suffix's branches only. */
  only?: string;
  /** Do nothing while `claudeCloud.enrollment.enabled` is not true. */
  onlyWhenEnabled?: boolean;
}

export type EnrollmentPassOutcome =
  /**
   * Nothing was looked at. `problem` says why: something is missing, or `off`,
   * switched off for a caller that asked to respect that.
   */
  | { ran: false; off?: boolean; problem: string }
  /** `warning`: something a pass that creates keys would stop at. */
  | { ran: true; report: EnrollmentReport; warning?: string };

/** A Tailscale call that ends at the declared limit, whatever the caller's own limit is. */
function withLimit(fetch: FetchLike): FetchLike {
  return (url, init) => {
    const limit = AbortSignal.timeout(ENROLL_KEY_CALL_LIMIT_MS);
    const signal = init.signal ? AbortSignal.any([init.signal, limit]) : limit;
    return fetch(url, { ...init, signal });
  };
}

/**
 * A token request that the pass stops waiting for at the declared limit. The
 * provider's own limit is longer, and a token that arrives later is kept by it.
 */
async function inTime<T>(request: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("No GitHub token in time")), ENROLL_TOKEN_LIMIT_MS);
  });
  try {
    return await Promise.race([request, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The Tailscale credential, or the fixed text that says how to store one. */
function credentialOf(config: Pick<Configuration, "tailscale">): { secret: string } | string {
  try {
    return { secret: storedClientSecret(config) };
  } catch (error) {
    if (!(error instanceof WorkerKeyError)) throw error;
    return error.message;
  }
}

function depsOf(
  gitHub: GitHubContext,
  secret: string,
  environment: EnrollmentEnvironment
): EnrollmentDeps {
  const { connect, now } = environment;
  const fetch = withLimit(environment.fetch);
  return {
    branches: {
      list: (prefix, etag) => listBranchesSince(gitHub, prefix, etag, connect),
      read: (branch) => readBranchHead(gitHub, branch, connect),
      creator: (branch) => readBranchCreator(gitHub, branch, connect),
      publish: (to) => createBranchWithMessage(gitHub, to, connect),
      remove: (branch) => deleteBranch(gitHub, branch, connect),
    },
    keys: {
      create: (tag) => createWorkerKey({ clientSecret: secret, tag }, fetch),
      remove: (key) => deleteWorkerKey({ clientSecret: secret, key }, fetch),
    },
    now,
  };
}

/** One pass of the enrolment, resolving everything it needs first. */
export function createEnrollmentPass(
  environment: EnrollmentEnvironment
): (options: EnrollmentPassOptions) => Promise<EnrollmentPassOutcome> {
  let kept: { of: string; tokens: TokenProvider } | null = null;
  let origin = "";
  const tokensFor = (github: GitHubConfig): TokenProvider => {
    const of = JSON.stringify(github ?? {});
    if (kept?.of !== of) kept = { of, tokens: environment.tokens(github) };
    return kept.tokens;
  };

  return async ({ state, dryRun = false, only, onlyWhenEnabled = false }) => {
    let config: Pick<Configuration, "claudeCloud" | "github" | "tailscale">;
    try {
      config = await environment.loadConfig();
    } catch {
      // intentional-swallow: a configuration error can quote a value of the file.
      return { ran: false, problem: "The configuration could not be loaded" };
    }
    const set = config.claudeCloud?.enrollment ?? {};
    if (onlyWhenEnabled && set.enabled !== true) {
      return { ran: false, off: true, problem: "Switched off (claudeCloud.enrollment.enabled)" };
    }
    const tag = config.claudeCloud?.workerTag;
    if (!tag) {
      return { ran: false, problem: "No worker tag is set (claudeCloud.workerTag)" };
    }
    // Asked once; a checkout without one is asked again.
    origin ||= await environment.originUrl();
    const repository = parseGitHubOwnerRepo(origin);
    if (repository === null) {
      return { ran: false, problem: "There is no GitHub remote named origin in this checkout" };
    }
    const credential = credentialOf(config);
    // A dry run creates no key, so it can list the requests without the credential.
    if (typeof credential === "string" && !dryRun) return { ran: false, problem: credential };

    let tokens: TokenProvider;
    try {
      tokens = tokensFor(config.github);
    } catch {
      // intentional-swallow: fixed words, because the error worked on a credential.
      return { ran: false, problem: "No GitHub credential could be set up" };
    }
    // The token is not limited to one repository: the provider keeps only such a token.
    const gitHub: GitHubContext = {
      ...repository,
      getToken: (role) => inTime(tokens.getToken(role)),
      getUserToken: () => inTime(tokens.getUserToken()),
    };
    const settings: EnrollmentSettings = {
      tag,
      actorCheck: set.actorCheck ?? "enforce",
      allowedActors: set.allowedActors ?? [repository.owner],
      perDevicePerHour: set.perDevicePerHour ?? DEFAULT_PER_DEVICE_PER_HOUR,
      totalPerHour: set.totalPerHour ?? DEFAULT_TOTAL_PER_HOUR,
      dryRun,
      only,
    };
    const secret = typeof credential === "string" ? "" : credential.secret;
    const deps = depsOf(gitHub, secret, environment);
    const report = await sweepEnrollments(deps, settings, state);
    const warning = typeof credential === "string" ? credential : undefined;
    return { ran: true, report, warning };
  };
}
