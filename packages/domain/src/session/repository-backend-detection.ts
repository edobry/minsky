import { execFileSync as defaultExecFileSync } from "child_process";
import { getErrorMessage, ValidationError, getLoggableErrorSummary } from "../errors/index";
import { isInsideGitWorkTree } from "../utils/git-exec";
import { parseGitHubOwnerRepo } from "../uri-utils";
import { log } from "@minsky/shared/logger";
import {
  createRepositoryBackend,
  RepositoryBackendType,
  type RepositoryBackend,
  type RepositoryBackendConfig,
} from "../repository/index";
import type { SessionProviderInterface, SessionRecord } from "./types";

/**
 * Dependencies for repository backend detection, injectable for testing
 */
export interface RepositoryBackendDetectionDeps {
  /**
   * Run `git` with an ARGV array — never a shell command string (mt#5015).
   *
   * Renamed from `execSync` and re-shaped when PR #3684 R1 flagged the
   * inconsistency: this module had four `execSync("git remote get-url origin")`
   * calls sitting beside the argv-based `execFileSync` that the same change
   * introduced in `init/git-remote.ts`. Those four carried no live injection
   * vector — the command was a constant with nothing interpolated — so this is
   * defense in depth rather than a fix for an exploitable hole. It is still
   * worth doing: a shell-string call is an invitation to interpolate into it
   * later, which is exactly how mt#1674's class arises.
   *
   * `stdio: "pipe"` captures the child's stderr instead of inheriting it, so
   * probe failures don't leak `fatal: not a git repository` to the user (mt#1428).
   */
  execGit: (
    args: string[],
    opts?: { cwd?: string; encoding?: string; stdio?: "pipe" }
  ) => string | Buffer;
  getConfiguration?: () => object;
  /** Work-tree probe for the no-spawn short-circuit (mt#1428); injectable for tests. */
  isInsideGitWorkTree?: (dir: string) => boolean;
}

/** The one git invocation this module makes, as argv. */
const GIT_REMOTE_GET_URL_ORIGIN = ["remote", "get-url", "origin"];

const defaultDeps: RepositoryBackendDetectionDeps = {
  execGit: ((args, opts) =>
    defaultExecFileSync("git", args, opts as never)) as RepositoryBackendDetectionDeps["execGit"],
};

/**
 * Is this remote URL one Minsky can actually start a session against? (mt#5015)
 *
 * GitHub is the only repository backend Minsky IMPLEMENTS — GitLab and Bitbucket
 * are config-plumbing only, and mt#1018 is the standing task to make one of them
 * real. So this is the single question "can sessions work here", and it is
 * exported so the two places that ask it cannot drift: the error thrown by
 * `resolveRepositoryAndBackend` when the answer is no, and the warning `minsky
 * init` emits so a user learns it BEFORE investing in setup rather than at the
 * first `session start`.
 *
 * A local filesystem path is a legitimate remote and correctly answers `false`
 * here — that is the case the mt#5012 cold-agent run hit.
 */
export function isGitHubRemoteUrl(remoteUrl: string): boolean {
  return remoteUrl.includes("github.com");
}

/**
 * Detect repository backend type directly from a repository URL.
 * GitHub, GitLab, and Bitbucket are recognized; other URLs throw an error.
 * Note: GitLab and Bitbucket are config-plumbing only — runtime operations (PR/CI/review) are
 * not yet implemented and will throw when the factory is called.
 */
export function detectRepositoryBackendTypeFromUrl(repoUrl: string): RepositoryBackendType {
  if (isGitHubRemoteUrl(repoUrl)) {
    return RepositoryBackendType.GITHUB;
  }

  if (repoUrl.includes("gitlab.com")) {
    return RepositoryBackendType.GITLAB;
  }

  if (repoUrl.includes("bitbucket.org")) {
    return RepositoryBackendType.BITBUCKET;
  }

  throw new Error(
    `Unsupported repository forge for URL: ${repoUrl}. Only GitHub, GitLab, and Bitbucket repositories are recognized.`
  );
}

/**
 * Auto-detect repository backend type from git remote URL
 * Following KISS principle - simple detection based on immediate git remote URL
 * Use detectRepositoryBackendTypeFromUrl() if you already have the URL
 * @deprecated Use init-time detection via `resolveRepositoryFromGitRemote` instead
 */
export function detectRepositoryBackendType(
  workdir: string,
  deps: RepositoryBackendDetectionDeps = defaultDeps
): RepositoryBackendType {
  try {
    const remoteUrl = deps
      .execGit(GIT_REMOTE_GET_URL_ORIGIN, {
        cwd: workdir,
        encoding: "utf8",
        stdio: "pipe",
      })
      .toString()
      .trim();

    if (isGitHubRemoteUrl(remoteUrl)) {
      return RepositoryBackendType.GITHUB;
    }

    throw new Error(
      `Unsupported repository forge for remote URL: ${remoteUrl}. Only GitHub repositories are supported.`
    );
  } catch (error) {
    log.debug("Failed to detect repository backend type", {
      workdir,
      error: getLoggableErrorSummary(error),
    });
    throw new Error(
      `Could not detect repository backend type for workdir: ${workdir}. Error: ${getErrorMessage(error)}`
    );
  }
}

/**
 * Unified resolver for repository URL and backend type
 *
 * Behavior:
 * - If repoParam provided, use it and detect backend via URL
 * - Otherwise, read configuration `repository.default_repo_backend` (default to "github")
 * - If default is github, auto-detect GitHub remote URL from current working directory
 * - Else, fall back to detecting current git repo path; if that fails, use process.cwd()
 * @deprecated Use `getRepositoryBackendFromConfig()` instead
 */
export async function resolveRepositoryAndBackend(
  options?: {
    repoParam?: string;
    cwd?: string;
  },
  deps: RepositoryBackendDetectionDeps = defaultDeps
): Promise<{ repoUrl: string; backendType: RepositoryBackendType }> {
  const cwd = options?.cwd || process.cwd();

  if (options?.repoParam) {
    const repoUrl = options.repoParam;
    return { repoUrl, backendType: detectRepositoryBackendTypeFromUrl(repoUrl) };
  }

  // Use injected getConfiguration or lazy import to avoid cycles
  let defaultBackend: string | undefined;
  try {
    let getConfiguration: () => object;
    if (deps.getConfiguration) {
      getConfiguration = deps.getConfiguration;
    } else {
      const mod = await import("../configuration/index");
      getConfiguration = mod.getConfiguration;
    }
    const cfg = getConfiguration() as { repository?: { default_repo_backend?: string } };
    defaultBackend = cfg.repository?.default_repo_backend || "github";
  } catch (_err) {
    defaultBackend = "github";
  }

  if (defaultBackend === "github") {
    // No-spawn short-circuit: outside a git work tree the remote lookup is
    // knowably doomed — skip the subprocess (which would leak `fatal: not a
    // git repository` onto stderr) and fail with the actionable error (mt#1428).
    if (!(deps.isInsideGitWorkTree ?? isInsideGitWorkTree)(cwd)) {
      throw new ValidationError(
        `This command needs a git repository with a GitHub remote, but the current ` +
          `directory is not inside a git repository (cwd: ${cwd}). ` +
          `Run it from a project directory, or pass an explicit repository.`
      );
    }
    // mt#5015: the remote LOOKUP and the is-it-GitHub DECISION are separate
    // steps, and only the lookup belongs in a try.
    //
    // They used to share one: the not-a-GitHub-remote error was thrown INSIDE
    // this try, so its own catch swallowed and re-wrapped it. A user with a
    // local remote was told, verbatim:
    //
    //   Default repository backend is GitHub, but could not detect GitHub
    //   remote: Default repository backend is GitHub, but current directory
    //   does not have a GitHub remote.
    //
    // — doubled, and false in its outer half: detection did not fail, it
    // succeeded and the answer was "not GitHub". Splitting them is what lets
    // each case name an action instead of misdescribing what happened.
    let remoteUrl: string;
    try {
      remoteUrl = deps
        .execGit(GIT_REMOTE_GET_URL_ORIGIN, { cwd, encoding: "utf8", stdio: "pipe" })
        .toString()
        .trim();
    } catch (error) {
      throw new ValidationError(
        `Minsky sessions need a GitHub remote, but this repository has no 'origin' remote ` +
          `(cwd: ${cwd}). Add one that points at GitHub — ` +
          `'git remote add origin git@github.com:<owner>/<repo>.git' — then retry. ` +
          `Creating and tracking tasks works without a remote; sessions, PRs and review do not. ` +
          `(git: ${getErrorMessage(error)})`
      );
    }

    // PR #3684 R1: an empty result is "no remote", not "a remote that is not
    // GitHub". Without this it fell through to the branch below and produced
    // `'origin' is ` with nothing after it, then told the user to re-point a
    // remote they do not have. `readOriginRemote` (init's helper) already
    // normalises the same way; this keeps the two paths agreeing.
    if (remoteUrl.length === 0) {
      throw new ValidationError(
        `Minsky sessions need a GitHub remote, but this repository's 'origin' resolved to an ` +
          `empty URL (cwd: ${cwd}). Set it to a GitHub repository — ` +
          `'git remote set-url origin git@github.com:<owner>/<repo>.git' — then retry. ` +
          `Creating and tracking tasks works without this; sessions, PRs and review do not.`
      );
    }

    if (!isGitHubRemoteUrl(remoteUrl)) {
      throw new ValidationError(
        `Minsky sessions need a GitHub remote, but 'origin' is ${remoteUrl}. ` +
          `GitHub is currently the only repository backend Minsky implements, so a repository ` +
          `remoted anywhere else — including a local path — cannot start a session. ` +
          `Push this repository to GitHub and re-point origin at it ` +
          `('git remote set-url origin git@github.com:<owner>/<repo>.git'), or work in a ` +
          `repository that is already on GitHub. ` +
          `Creating and tracking tasks works without this; sessions, PRs and review do not.`
      );
    }

    return { repoUrl: remoteUrl, backendType: RepositoryBackendType.GITHUB };
  }

  // Non-GitHub default: not supported.
  //
  // mt#5015: this used to say "Configure repository.default_repo_backend=github",
  // naming a key whose value is the thing that is not true — setting it does not
  // make a non-GitHub repository into a GitHub one, it just moves the user to the
  // error above. Say what the setting actually is and what removing it does.
  throw new ValidationError(
    `GitHub is the only repository backend Minsky implements, but ` +
      `repository.default_repo_backend is set to '${defaultBackend}'. ` +
      `Remove that setting (or set it to 'github') to use the supported path — note that this ` +
      `also requires the repository's 'origin' to be a GitHub URL. ` +
      `Creating and tracking tasks works without this; sessions, PRs and review do not.`
  );
}

/**
 * Create a repository backend instance for a session using the stored repoUrl
 * More efficient than createRepositoryBackendForSession when you have the repoUrl
 */
export async function createRepositoryBackendFromSessionUrl(
  repoUrl: string,
  workdir: string,
  sessionDB: SessionProviderInterface
): Promise<RepositoryBackend> {
  const backendType = detectRepositoryBackendTypeFromUrl(repoUrl);

  const config: RepositoryBackendConfig = {
    type: backendType,
    repoUrl: repoUrl,
  };

  // Add GitHub-specific configuration if detected
  if (backendType === RepositoryBackendType.GITHUB) {
    const githubInfo = extractGitHubInfoFromUrl(repoUrl);
    if (githubInfo) {
      config.github = {
        owner: githubInfo.owner,
        repo: githubInfo.repo,
      };
    }
  }

  return await createRepositoryBackend(config, sessionDB);
}

/**
 * Create repository backend from a session record's stored configuration.
 * Only GitHub is supported; all sessions use the GitHub backend.
 *
 * This is the single canonical implementation (mt#2614). Previously this same
 * function body (doc-comment and all) was duplicated across
 * session-pr-approval-operations.ts and session-pr-operations.ts, plus a
 * reduced variant (missing the GitHub owner/repo parse) in
 * session-approve-legacy-operations.ts. The reduced variant was behaviorally
 * equivalent anyway: GitHubBackend's constructor (../repository/github.ts,
 * the "Derive owner/repo from repoUrl when not explicitly provided" block)
 * derives owner/repo from repoUrl whenever config.github is not supplied, so
 * consolidating on this (superset) implementation changes nothing observable
 * for any call path.
 */
export async function createRepositoryBackendFromSession(
  sessionRecord: SessionRecord,
  sessionDB: SessionProviderInterface
): Promise<RepositoryBackend> {
  const config: RepositoryBackendConfig = {
    type: RepositoryBackendType.GITHUB,
    repoUrl: sessionRecord.repoUrl,
  };

  // Parse GitHub owner/repo from URL
  const githubInfo = extractGitHubInfoFromUrl(sessionRecord.repoUrl);
  if (githubInfo) {
    config.github = {
      owner: githubInfo.owner,
      repo: githubInfo.repo,
    };
  }

  return await createRepositoryBackend(config, sessionDB);
}

/**
 * Create a repository backend instance based on auto-detection
 * Session commands can use this to get the appropriate backend for PR operations
 * Use createRepositoryBackendFromSessionUrl() if you already have the repoUrl
 * @deprecated Use `createRepositoryBackendFromSessionUrl()` instead
 */
export async function createRepositoryBackendForSession(
  workdir: string,
  sessionDB: SessionProviderInterface,
  deps: RepositoryBackendDetectionDeps = defaultDeps
): Promise<RepositoryBackend> {
  const backendType = detectRepositoryBackendType(workdir, deps);

  try {
    const remoteUrl = deps
      .execGit(GIT_REMOTE_GET_URL_ORIGIN, {
        cwd: workdir,
        encoding: "utf8",
        stdio: "pipe",
      })
      .toString()
      .trim();

    const config: RepositoryBackendConfig = {
      type: backendType,
      repoUrl: remoteUrl,
    };

    // Add GitHub-specific configuration if detected
    if (backendType === RepositoryBackendType.GITHUB) {
      const githubInfo = extractGitHubInfoFromUrl(remoteUrl);
      if (githubInfo) {
        config.github = {
          owner: githubInfo.owner,
          repo: githubInfo.repo,
        };
      }
    }

    return await createRepositoryBackend(config, sessionDB);
  } catch (error) {
    throw new Error(`Failed to create repository backend: ${getErrorMessage(error)}`);
  }
}

/**
 * Resolved repository configuration from git remote detection
 */
export interface ResolvedRepositoryConfig {
  backend: "github" | "gitlab" | "local";
  url?: string;
  github?: { owner: string; repo: string };
}

/**
 * Detects the repository backend by inspecting the git remote URL of the given directory.
 * This is the ONE function for init-time detection — runs once at `minsky init`, not per-session.
 *
 * - If URL contains `github.com` → returns `{ backend: "github", url, github: { owner, repo } }`
 * - If URL contains `gitlab.com` → returns `{ backend: "gitlab", url }`
 * - If no remote or error → returns `{ backend: "local" }`
 */
export function resolveRepositoryFromGitRemote(
  cwd: string,
  deps: RepositoryBackendDetectionDeps = defaultDeps
): ResolvedRepositoryConfig {
  try {
    const url = deps
      .execGit(GIT_REMOTE_GET_URL_ORIGIN, {
        cwd,
        encoding: "utf8",
        stdio: "pipe",
      })
      .toString()
      .trim();

    if (isGitHubRemoteUrl(url)) {
      const githubInfo = extractGitHubInfoFromUrl(url);
      const result: ResolvedRepositoryConfig = { backend: "github", url };
      if (githubInfo) {
        result.github = githubInfo;
      }
      return result;
    }

    if (url.includes("gitlab.com")) {
      return { backend: "gitlab", url };
    }

    return { backend: "local" };
  } catch (error) {
    log.debug("Failed to resolve repository from git remote", {
      cwd,
      error: getLoggableErrorSummary(error),
    });
    return { backend: "local" };
  }
}

/**
 * The repository-backend value object produced by config/remote detection.
 * Named so consumers (e.g. the composition root's lazy resolver, mt#1428)
 * reference a stable contract instead of deriving it structurally.
 */
export interface RepositoryBackendInfo {
  repoUrl: string;
  backendType: RepositoryBackendType;
  github?: { owner: string; repo: string };
  /**
   * A one-line drift report (mt#5159) when the recorded identity disagrees with
   * `git remote get-url origin`, or there is no origin to validate against.
   * Absent when they match. Surfaced, not fatal — a session still starts, but
   * the frozen-wrong value is no longer silently trusted.
   */
  repositoryDrift?: string;
}

/**
 * Read `git remote get-url origin` as argv (never a shell string, mt#5015),
 * or null when there is no remote / not a git tree. Used to validate the
 * recorded identity against origin (mt#5159 SC1).
 */
function readOriginUrlViaGit(cwd: string, deps: RepositoryBackendDetectionDeps): string | null {
  try {
    const url = deps
      .execGit(GIT_REMOTE_GET_URL_ORIGIN, { cwd, encoding: "utf8", stdio: "pipe" })
      .toString()
      .trim();
    return url.length > 0 ? url : null;
  } catch {
    // intentional-swallow: no origin is a valid state; the drift report says so.
    return null;
  }
}

/**
 * Read repository backend configuration from project config (written by `minsky init`).
 *
 * Falls back to `resolveRepositoryAndBackend()` detection behavior if `repository.backend`
 * is not configured — backward-compat for projects that haven't re-run init.
 *
 * **Backend precedence (mt#5159 SC3), the single documented statement:**
 * project `repository.backend` → user `repository.default_repo_backend` → the
 * backend `origin` derives to. This function reads `repository.backend` first
 * and, when it is unset, delegates to `resolveRepositoryAndBackend`, which reads
 * `repository.default_repo_backend` then detects from `origin` — so the two keys
 * compose in that order rather than being read in disagreement. The canonical
 * precedence is `resolveBackend` in `packages/domain/src/project/repository-identity.ts`
 * (with its test); `workspace_info` resolves the SAME way through
 * `resolveRepositoryIdentity`, which also validates the recorded identity against
 * `origin` and reports drift. Keep the two agreeing: a change to which key is
 * read here or there must go through `resolveBackend`.
 */
export async function getRepositoryBackendFromConfig(
  deps: RepositoryBackendDetectionDeps = defaultDeps
): Promise<RepositoryBackendInfo> {
  try {
    let getConfiguration: () => object;
    if (deps.getConfiguration) {
      getConfiguration = deps.getConfiguration;
    } else {
      const mod = await import("../configuration/index");
      getConfiguration = mod.getConfiguration;
    }
    const cfg = getConfiguration() as {
      repository?: {
        backend?: "github" | "gitlab" | "local";
        default_repo_backend?: string;
        url?: string;
        github?: { owner: string; repo: string };
      };
      project?: { slug?: string };
    };

    const repo = cfg.repository;
    if (repo?.backend || repo?.default_repo_backend) {
      // SC2: the backend DECISION goes through the one shared precedence
      // (`resolveBackend`), not a bespoke read of `repository.backend` here — so
      // session start and `workspace_info` cannot resolve from different keys.
      // origin is read only here (in the config branch), best-effort, to
      // VALIDATE identity — the backend itself is still config-determined.
      const { resolveRepositoryIdentity, describeRepositoryDrift } = await import(
        "../project/repository-identity"
      );
      const originUrl = readOriginUrlViaGit(process.cwd(), deps);
      const resolution = resolveRepositoryIdentity({
        recorded: {
          projectBackend: repo.backend,
          userDefaultBackend: repo.default_repo_backend,
          url: repo.url,
          github: repo.github,
          slug: cfg.project?.slug,
        },
        originUrl,
      });
      if (resolution.backend !== "github") {
        throw new Error(
          `Unsupported repository backend in config: "${resolution.backend}" ` +
            `(source: ${resolution.backendSource}). Only "github" is supported.`
        );
      }
      // SC1: validate the recorded identity against origin and surface drift —
      // a session still starts (drift is not fatal), but the frozen-wrong value
      // is no longer silently trusted. Logged AND returned so callers can show it.
      const repositoryDrift = describeRepositoryDrift(resolution.drift) ?? undefined;
      if (repositoryDrift) {
        log.warn("Repository identity drift detected (mt#5159)", { drift: repositoryDrift });
      }

      // repoUrl from config, else the live origin (mt#5159) — strictly better
      // than the old `repo.url || ""`, which returned empty when init recorded
      // no url. github likewise falls back to parsing the resolved url.
      const repoUrl = repo.url || originUrl || "";
      const result: RepositoryBackendInfo = {
        repoUrl,
        backendType: RepositoryBackendType.GITHUB,
      };
      const github = repo.github || (repoUrl ? extractGitHubInfoFromUrl(repoUrl) : null);
      if (github) {
        result.github = github;
      }
      if (repositoryDrift) {
        result.repositoryDrift = repositoryDrift;
      }
      return result;
    }
  } catch (err) {
    // A genuine unsupported-backend error must surface, not be swallowed as
    // "config unavailable". Only fall through to auto-detection when nothing
    // usable was configured.
    if (err instanceof Error && err.message.startsWith("Unsupported repository backend")) {
      throw err;
    }
    // Config unavailable — fall through to auto-detection
  }

  // Fallback: auto-detect using existing logic (backward compat)
  const detected = await resolveRepositoryAndBackend({ cwd: process.cwd() }, deps);
  return { repoUrl: detected.repoUrl, backendType: detected.backendType };
}

/**
 * Extract GitHub owner and repo from URL
 */
export function extractGitHubInfoFromUrl(
  remoteUrl: string
): { owner: string; repo: string } | null {
  try {
    // mt#4671: shared parser — a GitHub repo name may contain dots.
    return parseGitHubOwnerRepo(remoteUrl);
  } catch (error) {
    log.debug("Failed to extract GitHub info from URL", {
      remoteUrl,
      error: getLoggableErrorSummary(error),
    });
    return null;
  }
}
