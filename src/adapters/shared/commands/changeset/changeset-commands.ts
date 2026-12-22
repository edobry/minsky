/**
 * Shared Changeset Commands
 *
 * This module contains shared changeset command implementations that can be
 * registered in the shared command registry and exposed through
 * multiple interfaces (CLI, MCP).
 */

import { z } from "zod";
// Domain imports deferred to execute handlers to avoid loading at registration time.
import type {
  ChangesetListOptions,
  ChangesetSearchOptions,
  ChangesetStatus,
  ChangesetSummaryRow,
} from "@minsky/domain/changeset/types";
import {
  sharedCommandRegistry,
  CommandCategory,
  type CommandExecutionContext,
  type CommandParameterMap,
} from "../../command-registry";
import { log } from "@minsky/shared/logger";
import { getErrorMessage } from "@minsky/domain/errors/index";
import { CommonParameters, composeParams } from "../../common-parameters";
import {
  changesetLinkId,
  loadEntityLinkBases,
  withEntityLink,
  type ChangesetLinkScope,
  type EntityLinkBases,
} from "../../entity-links";

/**
 * Parameters for changeset list command
 */
const changesetListParams = composeParams(
  {
    repo: CommonParameters.repo,
    session: CommonParameters.session,
    json: CommonParameters.json,
  },
  {
    status: {
      schema: z.enum(["open", "merged", "closed", "draft"]).optional(),
      spec: "Filter by status (open, merged, closed, draft)",
      required: false,
    },
    author: {
      schema: z.string().optional(),
      spec: "Filter by author username",
      required: false,
    },
    targetBranch: {
      schema: z.string().optional(),
      spec: "Filter by target branch",
      required: false,
    },
    limit: {
      schema: z.number().optional(),
      spec: "Maximum number of results (default: 30; 100 with summary, also the summary maximum)",
      required: false,
    },
    includeClosed: {
      schema: z.boolean().optional(),
      spec: "Include closed/merged changesets",
      required: false,
    },
    summary: {
      schema: z.boolean().optional(),
      description:
        "When true, return compact rows (id, title, status, sourceBranch, targetBranch, " +
        "author, updatedAt, and link when configured) using the PR list request only, with " +
        "no per-PR review, comment or commit request. Default false returns full changesets. " +
        "Summary mode asks for 100 rows (the maximum) unless `limit` says otherwise. The " +
        "result echoes `summary`, and `truncated: true` means the list filled `limit` and " +
        "may be cut.",
      required: false,
    },
  }
) satisfies CommandParameterMap;

/**
 * Parameters for changeset search command
 */
const changesetSearchParams = composeParams(
  {
    repo: CommonParameters.repo,
    session: CommonParameters.session,
    json: CommonParameters.json,
  },
  {
    query: {
      schema: z.string(),
      spec: "Search query",
      required: true,
    },
    status: {
      schema: z.enum(["open", "merged", "closed", "draft"]).optional(),
      spec: "Filter by status (open, merged, closed, draft)",
      required: false,
    },
    author: {
      schema: z.string().optional(),
      spec: "Filter by author username",
      required: false,
    },
    limit: {
      schema: z.number().optional(),
      spec: "Maximum number of results (default: 20)",
      required: false,
    },
    searchTitle: {
      schema: z.boolean().optional(),
      spec: "Search in titles (default: true)",
      required: false,
    },
    searchDescription: {
      schema: z.boolean().optional(),
      spec: "Search in descriptions (default: true)",
      required: false,
    },
    searchComments: {
      schema: z.boolean().optional(),
      spec: "Search in comments (default: true)",
      required: false,
    },
    searchCommits: {
      schema: z.boolean().optional(),
      spec: "Search in commit messages (default: true)",
      required: false,
    },
  }
) satisfies CommandParameterMap;

/**
 * Parameters for changeset get command
 */
const changesetGetParams = composeParams(
  {
    repo: CommonParameters.repo,
    json: CommonParameters.json,
  },
  {
    id: {
      schema: z.string(),
      spec: "Changeset ID (PR number, branch name, etc.)",
      required: true,
    },
    details: {
      schema: z.boolean().optional(),
      spec: "Include detailed diff information",
      required: false,
    },
  }
) satisfies CommandParameterMap;

/**
 * Parameters for changeset info command
 */
const changesetInfoParams = composeParams(
  {
    repo: CommonParameters.repo,
    json: CommonParameters.json,
  },
  {}
) satisfies CommandParameterMap;

/**
 * Resolve the repository URL for a changeset command (mt#2745).
 *
 * Honors an explicit `repo` param via the existing `repoParam` short-circuit
 * in `resolveRepositoryAndBackend` (the same `--repo` semantic the rest of
 * the CLI uses, e.g. `session.start`); falls back to ambient config
 * resolution when absent. Before mt#2745 all four changeset handlers called
 * `getRepositoryBackendFromConfig()` unconditionally, so the DECLARED `repo`
 * param was silently ignored and callers were misrouted to the ambient repo.
 *
 * `deps` is the domain module's injection seam, threaded through both
 * branches so tests can inject `getConfiguration` without module mocks.
 * Exported for unit tests.
 */
export async function resolveChangesetRepoUrl(
  repoParam: string | undefined,
  deps?: import("@minsky/domain/session/repository-backend-detection").RepositoryBackendDetectionDeps
): Promise<string> {
  const { getRepositoryBackendFromConfig, resolveRepositoryAndBackend } = await import(
    "@minsky/domain/session/repository-backend-detection"
  );
  if (repoParam) {
    const { repoUrl } = deps
      ? await resolveRepositoryAndBackend({ repoParam }, deps)
      : await resolveRepositoryAndBackend({ repoParam });
    return repoUrl;
  }
  const { repoUrl } = deps
    ? await getRepositoryBackendFromConfig(deps)
    : await getRepositoryBackendFromConfig();
  return repoUrl;
}

/**
 * The link scope for a changeset command: `explicit` when the caller named a
 * repository (`repoUrl` is what `resolveChangesetRepoUrl` returned for it), `ambient`
 * when the rows came from the default project.
 */
export function changesetLinkScope(
  repoParam: string | undefined,
  repoUrl: string
): ChangesetLinkScope {
  return repoParam ? { kind: "explicit", repoUrl } : { kind: "ambient" };
}

/**
 * Add a web `link` to each changeset when `mcp.entityLinks` is configured (mt#5462).
 *
 * A PR number is unique only per repository, and a bare number in a link means the
 * default project's PR. So rows read from an explicitly named repository link by the
 * qualified `owner/repo#N` id, and get NO link when that id cannot be derived (see
 * `changesetLinkId`). An id the shared codec does not accept gets no link either.
 * With nothing configured every changeset is returned as the same object, so the
 * result is unchanged.
 *
 * Exported for unit tests.
 */
export function withChangesetLinks<T extends { id: string }>(
  changesets: T[],
  bases: EntityLinkBases,
  scope: ChangesetLinkScope
): Array<T & { link?: string }> {
  return changesets.map((changeset) =>
    withEntityLink(changeset, "changeset", changesetLinkId(changeset.id, scope), bases)
  );
}

/** Collaborators of `changeset.list`, injectable in tests. */
export interface ChangesetListDeps {
  createService: (
    repoUrl: string
  ) => Promise<
    Pick<
      import("@minsky/domain/changeset/changeset-service").ChangesetService,
      "list" | "listSummaries" | "getPlatform"
    >
  >;
  loadLinkBases: () => Promise<EntityLinkBases>;
}

const defaultChangesetListDeps: ChangesetListDeps = {
  createService: async (repoUrl) => {
    const { createChangesetService } = await import("@minsky/domain/changeset/index");
    return createChangesetService(repoUrl);
  },
  loadLinkBases: () => loadEntityLinkBases(),
};

/** `--session` filter: a changeset belongs to a session by id or by source branch. */
function matchesSession(
  changeset: { sessionId?: string; sourceBranch?: string },
  session: unknown
): boolean {
  return (
    changeset.sessionId === session ||
    changeset.sourceBranch === `pr/${session}` ||
    changeset.sourceBranch === session
  );
}

/**
 * The `summary: true` variant of `changeset.list`.
 */
async function listChangesetSummaries(
  params: Record<string, unknown>,
  ctx: CommandExecutionContext | undefined,
  repoUrl: string,
  options: ChangesetListOptions,
  deps: ChangesetListDeps
): Promise<Record<string, unknown>> {
  const service = await deps.createService(repoUrl);
  const list = await service.listSummaries(options);
  const rows: ChangesetSummaryRow[] = params.session
    ? list.rows.filter((row) => matchesSession(row, params.session))
    : list.rows;
  const notice = list.truncated
    ? `The list filled the limit of ${list.limit}, so it may be cut: more changesets may exist.`
    : undefined;

  if (params.json || ctx?.format === "json") {
    return {
      success: true,
      data: {
        summary: true,
        changesets: withChangesetLinks(
          rows,
          await deps.loadLinkBases(),
          changesetLinkScope(params.repo as string | undefined, repoUrl)
        ),
        count: rows.length,
        limit: list.limit,
        truncated: list.truncated,
        ...(notice ? { notice } : {}),
        repository: repoUrl,
        platform: await service.getPlatform(),
      },
    };
  }

  for (const row of rows) {
    log.cli(
      `${row.id}: ${row.title} [${row.status}] ${row.sourceBranch} → ${row.targetBranch} ` +
        `(${row.author}, updated ${row.updatedAt})`
    );
  }
  log.cli(`Found ${rows.length} changeset(s)`);
  if (notice) log.cli(notice);

  return { success: true };
}

/**
 * Build the `changeset.list` handler: list changesets in the repository.
 *
 * Exported for unit tests.
 */
export function createChangesetListExecute(deps: ChangesetListDeps = defaultChangesetListDeps) {
  return async (
    params: Record<string, unknown>,
    ctx?: CommandExecutionContext
  ): Promise<Record<string, unknown>> =>
    executeChangesetList(params, ctx, deps, () =>
      // Honors params.repo when provided (mt#2745)
      resolveChangesetRepoUrl(params.repo as string | undefined)
    );
}

async function executeChangesetList(
  params: Record<string, unknown>,
  ctx: CommandExecutionContext | undefined,
  deps: ChangesetListDeps,
  resolveRepoUrl: () => Promise<string>
): Promise<Record<string, unknown>> {
  try {
    const repoUrl = await resolveRepoUrl();

    // Build list options
    const listOptions: ChangesetListOptions = {
      status: params.status as ChangesetStatus | undefined,
      author: params.author as string | undefined,
      targetBranch: params.targetBranch as string | undefined,
      limit: params.limit as number | undefined,
      includeClosed: params.includeClosed as boolean | undefined,
    };

    if (params.summary) {
      return await listChangesetSummaries(params, ctx, repoUrl, listOptions, deps);
    }
    listOptions.limit ||= 30;

    const changesetService = await deps.createService(repoUrl);

    // Get changesets
    let changesets = await changesetService.list(listOptions);

    // Filter by session if specified
    if (params.session) {
      changesets = changesets.filter((changeset) => matchesSession(changeset, params.session));
    }

    // Changesets already filtered above

    if (params.json || ctx?.format === "json") {
      return {
        success: true,
        data: {
          changesets: withChangesetLinks(
            changesets,
            await deps.loadLinkBases(),
            changesetLinkScope(params.repo as string | undefined, repoUrl)
          ),
          count: changesets.length,
          repository: repoUrl,
          platform: changesets[0]?.platform,
        },
      };
    }

    // Human-readable output
    if (changesets.length === 0) {
      log.cli("No changesets found matching criteria");
      return { success: true };
    }

    const platform = await changesetService.getPlatform();
    log.cli(`\n📋 Changesets in ${repoUrl} (${platform})\n${"━".repeat(60)}\n`);

    for (const changeset of changesets) {
      const statusIcon =
        changeset.status === "open" ? "🟢" : changeset.status === "merged" ? "🟣" : "🔴";

      log.cli(`${statusIcon} ${changeset.id}: ${changeset.title}`);
      log.cli(
        `   Author: ${changeset.author.username} | Target: ${changeset.targetBranch} | Status: ${changeset.status}`
      );

      if (changeset.description && changeset.description !== changeset.title) {
        const shortDesc = changeset.description.substring(0, 80);
        log.cli(`   ${shortDesc}${changeset.description.length > 80 ? "..." : ""}`);
      }

      log.cli(""); // Empty line
    }

    log.cli(`Found ${changesets.length} changeset(s)`);

    return { success: true };
  } catch (error) {
    const errorMsg = `Failed to list changesets: ${getErrorMessage(error)}`;
    log.cliError(errorMsg);
    return { success: false, error: errorMsg };
  }
}

/**
 * Search changesets by query
 */
async function executeChangesetSearch(
  params: Record<string, unknown>,
  ctx?: CommandExecutionContext
): Promise<Record<string, unknown>> {
  try {
    // Resolve repository — honors params.repo when provided (mt#2745)
    const repoUrl = await resolveChangesetRepoUrl(params.repo as string | undefined);

    // Create changeset service (lazy-imported)
    const { createChangesetService } = await import("@minsky/domain/changeset/index");
    const changesetService = await createChangesetService(repoUrl);

    // Build search options
    const searchOptions: ChangesetSearchOptions = {
      query: params.query as string,
      status: params.status as ChangesetStatus | undefined,
      author: params.author as string | undefined,
      limit: (params.limit as number | undefined) || 20,
      searchTitle: params.searchTitle !== false,
      searchDescription: params.searchDescription !== false,
      searchComments: params.searchComments !== false,
      searchCommits: params.searchCommits !== false,
    };

    // Perform search
    let changesets = await changesetService.search(searchOptions);

    // Filter by session if specified
    if (params.session) {
      changesets = changesets.filter(
        (changeset) =>
          changeset.sessionId === params.session ||
          changeset.sourceBranch === `pr/${params.session}` ||
          changeset.sourceBranch === params.session
      );
    }

    if (params.json || ctx?.format === "json") {
      return {
        success: true,
        data: {
          query: params.query,
          changesets: withChangesetLinks(
            changesets,
            await loadEntityLinkBases(),
            changesetLinkScope(params.repo as string | undefined, repoUrl)
          ),
          count: changesets.length,
          repository: repoUrl,
        },
      };
    }

    // Human-readable output
    if (changesets.length === 0) {
      log.cli(`No changesets found matching "${params.query}"`);
      return { success: true };
    }

    const platform = await changesetService.getPlatform();
    log.cli(
      `\n🔍 Search results for "${params.query}" in ${repoUrl} (${platform})\n${"━".repeat(60)}\n`
    );

    for (const changeset of changesets) {
      const statusIcon =
        changeset.status === "open" ? "🟢" : changeset.status === "merged" ? "🟣" : "🔴";

      log.cli(`${statusIcon} ${changeset.id}: ${changeset.title}`);
      log.cli(`   Author: ${changeset.author.username} | Target: ${changeset.targetBranch}`);

      // Show matching context
      if (changeset.description.toLowerCase().includes((params.query as string).toLowerCase())) {
        const desc = changeset.description.substring(0, 100);
        log.cli(`   📝 ${desc}${changeset.description.length > 100 ? "..." : ""}`);
      }

      log.cli(""); // Empty line
    }

    log.cli(`Found ${changesets.length} matching changeset(s)`);

    return { success: true };
  } catch (error) {
    const errorMsg = `Failed to search changesets: ${getErrorMessage(error)}`;
    log.cliError(errorMsg);
    return { success: false, error: errorMsg };
  }
}

/**
 * Get details for a specific changeset
 */
async function executeChangesetGet(
  params: Record<string, unknown>,
  ctx?: CommandExecutionContext
): Promise<Record<string, unknown>> {
  try {
    // Resolve repository — honors params.repo when provided (mt#2745)
    const repoUrl = await resolveChangesetRepoUrl(params.repo as string | undefined);

    // Create changeset service (lazy-imported)
    const { createChangesetService } = await import("@minsky/domain/changeset/index");
    const changesetService = await createChangesetService(repoUrl);

    // Get changeset
    const changeset = params.details
      ? await changesetService.getDetails(params.id as string)
      : await changesetService.get(params.id as string);

    if (!changeset) {
      const errorMsg = `Changeset not found: ${params.id}`;
      log.cliError(errorMsg);
      return { success: false, error: errorMsg };
    }

    if (params.json || ctx?.format === "json") {
      return {
        success: true,
        data: withChangesetLinks(
          [changeset],
          await loadEntityLinkBases(),
          changesetLinkScope(params.repo as string | undefined, repoUrl)
        )[0],
      };
    }

    // Human-readable output
    const statusIcon =
      changeset.status === "open" ? "🟢" : changeset.status === "merged" ? "🟣" : "🔴";

    log.cli(`\n${statusIcon} Changeset ${changeset.id} (${changeset.platform})`);
    log.cli(`${"━".repeat(60)}`);
    log.cli(`Title: ${changeset.title}`);
    log.cli(`Author: ${changeset.author.username}`);
    log.cli(`Status: ${changeset.status}`);
    log.cli(`Target: ${changeset.targetBranch} ← ${changeset.sourceBranch || "HEAD"}`);
    log.cli(`Created: ${changeset.createdAt.toLocaleDateString()}`);
    log.cli(`Updated: ${changeset.updatedAt.toLocaleDateString()}`);

    if (changeset.description) {
      log.cli(`\nDescription:\n${changeset.description}`);
    }

    if (changeset.commits.length > 0) {
      log.cli(`\nCommits (${changeset.commits.length}):`);
      changeset.commits.forEach((commit) => {
        const shortSha = commit.sha.substring(0, 7);
        log.cli(`  ${shortSha} ${commit.message.split("\n")[0]}`);
      });
    }

    if (changeset.reviews.length > 0) {
      log.cli(`\nReviews (${changeset.reviews.length}):`);
      changeset.reviews.forEach((review) => {
        const statusIcon =
          review.status === "approved" ? "✅" : review.status === "changes_requested" ? "❌" : "⏳";
        log.cli(`  ${statusIcon} ${review.author.username}: ${review.status}`);
      });
    }

    // Show diff stats if available (for details mode)
    if ("diffStats" in changeset) {
      const details =
        changeset as import("@minsky/domain/changeset/adapter-interface").ChangesetDetails;
      log.cli(
        `\nChanges: ${details.diffStats.filesChanged} files, +${details.diffStats.additions}/-${details.diffStats.deletions}`
      );
    }

    return { success: true };
  } catch (error) {
    const errorMsg = `Failed to get changeset: ${getErrorMessage(error)}`;
    log.cliError(errorMsg);
    return { success: false, error: errorMsg };
  }
}

/**
 * Show changeset platform information and capabilities
 */
async function executeChangesetInfo(
  params: Record<string, unknown>,
  ctx?: CommandExecutionContext
): Promise<Record<string, unknown>> {
  try {
    // Resolve repository — honors params.repo when provided (mt#2745)
    const repoUrl = await resolveChangesetRepoUrl(params.repo as string | undefined);

    // Create changeset service (lazy-imported)
    const { createChangesetService } = await import("@minsky/domain/changeset/index");
    const changesetService = await createChangesetService(repoUrl);
    const platform = await changesetService.getPlatform();

    // Check supported features
    const features: Array<{ feature: string; supported: boolean }> = [];
    const featuresToCheck = [
      "approval_workflow",
      "draft_changesets",
      "file_comments",
      "suggested_changes",
      "auto_merge",
      "branch_protection",
      "status_checks",
      "assignee_management",
      "label_management",
      "milestone_tracking",
    ] as const;

    for (const feature of featuresToCheck) {
      const supported = await changesetService.supportsFeature(feature);
      features.push({ feature, supported });
    }

    if (params.json || ctx?.format === "json") {
      return {
        success: true,
        data: {
          repository: repoUrl,
          platform,
          features: features.reduce((acc, f) => ({ ...acc, [f.feature]: f.supported }), {}),
        },
      };
    }

    // Human-readable output
    log.cli(`\n📊 Changeset Platform Information\n${"━".repeat(60)}`);
    log.cli(`Repository: ${repoUrl}`);
    log.cli(`Platform: ${platform}`);
    log.cli(`\n🔧 Supported Features:`);

    for (const { feature, supported } of features) {
      const icon = supported ? "✅" : "❌";
      const displayName = feature.replace(/_/g, " ").replace(/\b\w/g, (l) => l.toUpperCase());
      log.cli(`  ${icon} ${displayName}`);
    }

    return { success: true };
  } catch (error) {
    const errorMsg = `Failed to get changeset info: ${getErrorMessage(error)}`;
    log.cliError(errorMsg);
    return { success: false, error: errorMsg };
  }
}

/**
 * Register changeset commands in the shared command registry
 */
export function registerChangesetCommands(): void {
  // Register changeset list command
  sharedCommandRegistry.registerCommand({
    id: "changeset.list",
    name: "list",
    description: "List changesets (PRs/MRs/changes) across all VCS platforms",
    category: CommandCategory.REPO,
    parameters: changesetListParams,
    execute: createChangesetListExecute(),
  });

  // Register changeset search command
  sharedCommandRegistry.registerCommand({
    id: "changeset.search",
    name: "search",
    description: "Search changesets by query across all VCS platforms",
    category: CommandCategory.REPO,
    parameters: changesetSearchParams,
    execute: executeChangesetSearch,
  });

  // Register changeset get command
  sharedCommandRegistry.registerCommand({
    id: "changeset.get",
    name: "get",
    description: "Get details for a specific changeset (VCS agnostic)",
    category: CommandCategory.REPO,
    parameters: changesetGetParams,
    execute: executeChangesetGet,
  });

  // Register changeset info command
  sharedCommandRegistry.registerCommand({
    id: "changeset.info",
    name: "info",
    description: "Show changeset platform information and capabilities",
    category: CommandCategory.REPO,
    parameters: changesetInfoParams,
    execute: executeChangesetInfo,
  });
}
