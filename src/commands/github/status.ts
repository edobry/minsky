/**
 * GitHub Status Command
 *
 * Shows GitHub backend configuration and status information
 */

import { getGitHubBackendConfig } from "@minsky/domain/tasks/githubBackendConfig";
import type { GitHubIssuesTaskBackendOptions } from "@minsky/domain/tasks/githubIssuesTaskBackend";
import { get, getConfiguration, has } from "@minsky/domain/configuration";
import { log } from "@minsky/shared/logger";

/** GitHub's token prefixes. The kind is shown, never any character of the token. */
const TOKEN_KINDS: ReadonlyArray<readonly [prefix: string, kind: string]> = [
  ["github_pat_", "fine-grained personal access token"],
  ["ghp_", "classic personal access token"],
  ["gho_", "OAuth token"],
  ["ghu_", "GitHub App user token"],
  ["ghs_", "GitHub App installation token"],
  ["ghr_", "refresh token"],
];

function describeTokenKind(token: string): string {
  return TOKEN_KINDS.find(([prefix]) => token.startsWith(prefix))?.[1] ?? "unknown kind";
}

/** An address may carry `user:password@`; this is the address without it. */
function withoutCredentials(url: string): string {
  return url.replace(/^((?:[a-z][a-z0-9+.-]*:)?\/\/)?[^/?#]*@/i, "$1");
}

interface StatusOptions {
  verbose?: boolean;
}

/**
 * Injectable dependencies (test seam — production callers use the defaults).
 * `mock.module()` is banned repo-wide (`custom/no-global-module-mocks`), so this is the
 * sanctioned way to test the check-aggregation/exit-code logic below without hitting the
 * real configuration provider or filesystem.
 */
export interface ShowGitHubStatusDeps {
  getConfiguration?: typeof getConfiguration;
  get?: typeof get;
  has?: typeof has;
  getGitHubBackendConfig?: typeof getGitHubBackendConfig;
  /** Receives every output line. */
  print?: (line: string) => void;
}

/**
 * Runs the GitHub backend status checks and prints their results.
 *
 * @returns `true` when every check completed without a genuine failure (an exception during a
 *   check); `false` when a check produced a handled failure — the caller is responsible for
 *   translating that into a non-zero process exit code. An incomplete-but-not-broken setup (no
 *   token configured, task backend not `github-issues`, no repository detected) is reported as
 *   a warning in the summary and does NOT count as a failure — consistent with how `github test`
 *   treats "not in a GitHub repository" as informational rather than fatal.
 */
export async function showGitHubStatus(
  options: StatusOptions = {},
  deps: ShowGitHubStatusDeps = {}
): Promise<boolean> {
  const { verbose } = options;
  const resolveConfiguration = deps.getConfiguration ?? getConfiguration;
  const resolveGet = deps.get ?? get;
  const resolveHas = deps.has ?? has;
  const resolveGitHubBackendConfig = deps.getGitHubBackendConfig ?? getGitHubBackendConfig;
  const print = deps.print ?? ((line: string) => log.cli(line));
  let hadFailure = false;

  /**
   * Reads the *task* backend selection (`tasks.backend` — `minsky` DB vs `github-issues`).
   *
   * `get("backend")` reads the deprecated top-level `backend` alias for this same value
   * (`packages/domain/src/configuration/schemas/backend.ts`: `@deprecated Use tasks.backend
   * instead`). Most project configs set `tasks.backend` directly and never set the deprecated
   * top-level alias, so `get("backend")` throws `Configuration path 'backend' not found` for
   * the common case (mt#4679). `tasks.backend` is defaulted to `"minsky"` by the configuration
   * provider when unset, so this can never throw for a missing value the way `get("backend")`
   * did — the `has()` guard is defense-in-depth against any other config-loading failure, not
   * a workaround for this specific path.
   */
  function getTaskBackend(): string | undefined {
    return resolveHas("tasks.backend") ? resolveGet<string>("tasks.backend") : undefined;
  }

  /**
   * Reads the backend-specific config block (status labels etc. for the `github-issues`
   * task backend). Guarded the same way as `getTaskBackend()` and for the same reason
   * (mt#4679 PR #3422 R1): an absent `backendConfig` — the normal state for a project that
   * doesn't use the `github-issues` task backend at all — must read as "nothing configured",
   * not as a check FAILURE. `resolveGet` unguarded would throw `Configuration path
   * 'backendConfig' not found` for that entirely ordinary case, which the Step 2 catch below
   * would then misclassify as `hadFailure`.
   */
  function getBackendConfig(): Record<string, { statusLabels?: Record<string, string> }> {
    return resolveHas("backendConfig")
      ? (resolveGet("backendConfig") as Record<string, { statusLabels?: Record<string, string> }>)
      : {};
  }

  /**
   * Reads the explicit `github` config block (organization/repository/baseUrl overrides).
   * Same guard, same reason: no explicit `github` config is the common case (most projects
   * rely on git-remote auto-detection instead), not a failure.
   */
  function getExplicitGithubConfig():
    | { organization?: string; repository?: string; baseUrl?: string }
    | undefined {
    return resolveHas("github")
      ? resolveGet<{ organization?: string; repository?: string; baseUrl?: string }>("github")
      : undefined;
  }

  try {
    print("📊 GitHub Backend Status\n");

    // Step 1: Check authentication setup
    const config = resolveConfiguration();
    const githubToken = config.github.token;

    if (githubToken) {
      print("✅ Authentication: GitHub token configured");
      if (verbose) {
        print(`   Token: present (${describeTokenKind(githubToken)})`);
      }
    } else {
      print("❌ Authentication: No GitHub token found");
      print("   Set up authentication via environment variables or config file");
    }

    // Step 2: Check configuration
    try {
      const taskBackend = getTaskBackend();
      const backendConfig = getBackendConfig();

      print(`\n📋 Configuration:`);
      print(`   Task backend: ${taskBackend || "Not configured"}`);

      if (taskBackend === "github-issues") {
        print("✅ GitHub Issues backend is configured");

        if (verbose && backendConfig?.["github-issues"]) {
          const ghConfig = backendConfig["github-issues"];
          if (ghConfig.statusLabels) {
            print("   Custom status labels configured:");
            Object.entries(ghConfig.statusLabels).forEach(([status, label]) => {
              print(`     ${status}: ${label}`);
            });
          }
        }
      } else {
        print("⚠️  GitHub Issues backend not configured");
        print("   Current backend will not use GitHub Issues");
      }
    } catch (error) {
      print("❌ Configuration: Failed to load configuration");
      if (verbose) {
        print(`   Error: ${(error as Error).message}`);
      }
      hadFailure = true;
    }

    // Step 3: Check repository detection
    let repoConfig: Partial<GitHubIssuesTaskBackendOptions> | null = null;
    try {
      const workdir = process.cwd();
      repoConfig = resolveGitHubBackendConfig(workdir);

      print(`\n🏗️  Repository Detection:`);

      if (repoConfig) {
        print(`✅ GitHub repository detected: ${repoConfig.owner}/${repoConfig.repo}`);
        if (verbose) {
          print(`   Owner: ${repoConfig.owner}`);
          print(`   Repository: ${repoConfig.repo}`);
          print(`   Token available: ${repoConfig.githubToken ? "Yes" : "No"}`);
        }
      } else {
        print("⚠️  No GitHub repository detected");
        print("   Current directory is not a GitHub repository");
        if (verbose) {
          print("   This is normal if you're not in a cloned GitHub repository");
        }
      }
    } catch (error) {
      print("❌ Repository detection failed");
      if (verbose) {
        print(`   Error: ${(error as Error).message}`);
      }
      hadFailure = true;
    }

    // Step 4: Check GitHub config from configuration system
    try {
      const githubConfig = getExplicitGithubConfig();

      print(`\n⚙️  GitHub Configuration:`);

      const hasExplicitConfig = githubConfig?.organization && githubConfig?.repository;
      const hasAutoDetection = !!repoConfig;

      if (hasExplicitConfig) {
        // Explicit configuration is present and complete
        print(`✅ Repository configured: ${githubConfig.organization}/${githubConfig.repository}`);
        if (hasAutoDetection && verbose) {
          print("   Note: Auto-detection also available as fallback");
        }
      } else if (hasAutoDetection) {
        // No explicit config, but auto-detection works
        print("✅ Using auto-detection from git remote");
        print(`   Auto-detected: ${repoConfig?.owner}/${repoConfig?.repo}`);
        if (verbose) {
          print("   Explicit configuration not required when auto-detection works");
        }
      } else if (githubConfig && !hasExplicitConfig) {
        // Partial explicit config and no auto-detection
        print("⚠️  GitHub configuration incomplete");
        print("   Missing organization or repository configuration");
        print("   Auto-detection also unavailable (not in a GitHub repository)");
      } else {
        // No explicit config and no auto-detection
        print("⚠️  No GitHub repository configuration found");
        print("   Set up explicit config or use in a cloned GitHub repository");
      }

      if (verbose && githubConfig) {
        print(`   Organization: ${githubConfig.organization || "Not set"}`);
        print(`   Repository: ${githubConfig.repository || "Not set"}`);
        const { baseUrl } = githubConfig;
        print(`   Base URL: ${baseUrl ? withoutCredentials(baseUrl) : "Default (github.com)"}`);
      }
    } catch (error) {
      if (verbose) {
        print("❌ GitHub configuration check failed");
        print(`   Error: ${(error as Error).message}`);
      }
      hadFailure = true;
    }

    // Step 5: Summary and recommendations
    print(`\n📝 Summary:`);

    const hasToken = !!githubToken;
    const isConfigured = getTaskBackend() === "github-issues";
    // Reuse repoConfig from Step 3 (mt#4679 PR #3422 R2) — process.cwd() here is the exact
    // same value as `workdir` in Step 3, so a second unguarded call was both redundant and a
    // fresh exposure to the same class of bug this task fixes: if it ever DID throw, it would
    // abort the whole Summary (unlike Step 3's own guarded call), landing in the outer catch
    // instead of the informational report. repoConfig already reflects "not detected" (null)
    // in both the ordinary case and the failure case, so reusing it is strictly safer, not
    // just shorter.
    const hasRepo = !!repoConfig;

    if (hasToken && isConfigured && hasRepo) {
      print("🎉 GitHub Issues backend is ready to use!");
      print("   Try: minsky tasks list");
    } else {
      print("⚠️  GitHub Issues backend needs setup:");

      if (!hasToken) {
        print('   1. Set up authentication: export GITHUB_TOKEN="your_token"');
      }

      if (!isConfigured) {
        print("   2. Configure backend in .minsky/config.yaml:");
        print("      tasks:");
        print('        backend: "github-issues"');
      }

      if (!hasRepo) {
        print("   3. Use in a GitHub repository or configure repository info");
      }
    }

    if (!verbose) {
      print("\nUse --verbose for detailed information");
    }

    print("\nFor setup help: minsky docs github-setup");

    return !hadFailure;
  } catch (error) {
    // Reaching this outer catch means a check threw an exception that wasn't
    // handled by one of the inner try/catch blocks above. Print a clean,
    // purpose-built failure message and return false rather than re-throwing
    // — a re-throw here used to propagate all the way to the CLI's generic
    // `main().catch()` handler, producing a redundant, unhelpful "Unhandled
    // error in CLI: ..." line on top of the message already printed below
    // (mt#4679).
    print("❌ Status check failed");
    print(`Error: ${(error as Error).message}`);

    if (verbose) {
      print(`Stack: ${(error as Error).stack}`);
    }

    return false;
  }
}
