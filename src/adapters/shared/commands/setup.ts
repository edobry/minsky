/**
 * Setup command — developer-local initialization.
 *
 * Reads the existing project config and derives local configuration
 * (MCP registration + local config file). Unlike `init`, this works
 * with an already-initialized project without requiring the full config
 * system to be initialized.
 */

import { z } from "zod";
import { confirm, isCancel, cancel } from "@clack/prompts";
import { getErrorMessage } from "@minsky/domain/errors/index";
import {
  sharedCommandRegistry,
  CommandCategory,
  defineCommand,
  type CommandParameterMap,
} from "../command-registry";
import { performSetup } from "@minsky/domain/setup";
import { generateDeclaredOutputs } from "@minsky/domain/init/generated-outputs";
import { ensureLocalDaemonForSetup } from "../../../mcp/setup/ensure-local-daemon-for-setup";
import { applyHarnessSettings } from "@minsky/domain/setup/harness-settings";
import {
  CALLER_ACTOR_ID_PARAM,
  CLIENT_PARAM,
  CLIENT_PROMPT_CANCELLED,
  resolveClientForCommand,
} from "./client-resolution";
import { ValidationError } from "@minsky/domain/errors/index";
import { CommonParameters, composeParams } from "../common-parameters";
import { isInteractive } from "../../../utils/interactive";
import { runInteractiveSetupDb } from "./setup-db";
import { readFile } from "node:fs/promises";
import { parse as yamlParse } from "yaml";
import path from "node:path";
import { getConfiguration } from "@minsky/domain/configuration";
import { createTokenProvider } from "@minsky/domain/auth";
import { GitHubAppTokenProvider } from "@minsky/domain/auth/github-app-token-provider";
import { extractOwnerRepo } from "@minsky/domain/project/slug";
import {
  checkAppRoleCoverage,
  describeConfiguredAppRoles,
  formatAppCoverage,
  type AppRoleCoverage,
} from "@minsky/domain/setup/app-coverage";
import {
  buildAppGrantRequestAsk,
  hasOpenAppGrantRequest,
  isPolicyResolved,
} from "@minsky/domain/setup/app-grant-request";
import { PENDING_REQUEST_STATES as PENDING_ASK_STATES } from "@minsky/domain/ask/presence-backed-request";
import { buildAskRepository, createAskWithFormLint } from "./asks";
import type { AskRepository } from "@minsky/domain/ask/repository";
import { log } from "@minsky/shared/logger";

/**
 * Onboarding-time GitHub App installation-coverage check (mt#4680).
 *
 * A repository the App installation does not cover otherwise announces itself
 * as a bare 404 from `pulls.create`, after the branch has already been pushed
 * and long after onboarding. Nothing in `init` or `setup` mentioned the App at
 * all, so this is the first place the gap can surface.
 *
 * Best-effort by construction: every failure path returns a message rather than
 * throwing, because a probe that cannot run must not fail a setup that
 * otherwise succeeded.
 */
async function checkGitHubAppCoverageMessage(repoPath: string): Promise<string | null> {
  try {
    const configPath = path.join(repoPath, ".minsky", "config.yaml");
    const raw = yamlParse(String(await readFile(configPath, "utf-8"))) as
      | { repository?: { url?: string } }
      | undefined;
    const url = raw?.repository?.url;
    if (!url) return null;

    // Derive owner/repo from the canonical URL rather than the denormalized
    // `repository.github.{owner,repo}` fields: those were written by whatever
    // parser ran at `init` time, and before mt#4671 that parser truncated any
    // repo name containing a dot.
    const ownerRepo = extractOwnerRepo(url);
    if (!ownerRepo) return null;

    const cfg = getConfiguration();
    const provider = createTokenProvider(cfg.github ?? {}, cfg.github?.token ?? "");
    const appProvider = provider instanceof GitHubAppTokenProvider ? provider : null;

    // Every CONFIGURED role, not just the implementer (mt#4693 D6). A
    // configured-but-uncovered reviewer App breaks the review loop with no
    // onboarding signal at all, and the single-role check could not see it.
    const roles = describeConfiguredAppRoles(cfg);
    const coverage = await checkAppRoleCoverage(ownerRepo, roles, { provider: appProvider });

    const uncovered = coverage.filter((entry) => entry.status.state === "not-covered");
    const unknown = coverage.filter((entry) => entry.status.state === "unknown");

    // Turn the detection into a durable, pollable request rather than leaving it
    // as a line in the setup output (mt#4693). `unknown` deliberately files
    // NOTHING: a probe that could not run is not a missing grant, and telling an
    // operator to grant access they already have wastes the trip.
    const outcome: AppGrantFilingOutcome =
      uncovered.length > 0
        ? await fileAppGrantRequests(uncovered, await buildAskRepository(undefined))
        : { filed: [], policyClosed: [] };

    const lines = renderCoverageLines([...uncovered, ...unknown], outcome);
    return lines.length > 0 ? lines.join("\n") : null;
  } catch {
    // intentional-swallow: coverage is advisory; setup must not fail on it.
    return null;
  }
}

/** What `setup` says when it left an agent's settings file as it was. */
function agentSettingsRefusal(result: { settingsPath: string; problem?: string }): string {
  return `Agent settings NOT applied: ${result.settingsPath} was not changed (${result.problem}).`;
}

/**
 * The operator-facing lines for one coverage pass.
 *
 * Pure, and exported, so the line that matters most is assertable: a
 * POLICY-CLOSED request must be stated here rather than left in a log the
 * operator never reads (PR #3418 R2). That outcome is the one that looks like
 * success and is not — the row reads as settled, no human was asked, and
 * because this resolves by coverage presence it will never resolve either. A
 * `log.warn` plus an empty filed-list left `setup` looking like it had done
 * something.
 */
export function renderCoverageLines(
  reportable: readonly AppRoleCoverage[],
  outcome: AppGrantFilingOutcome
): string[] {
  const lines: string[] = [];
  for (const entry of reportable) {
    // `settingsUrl` is already resolved on the entry by `checkAppRoleCoverage`
    // — the `policyClosed` loop below has consumed it since mt#4693, while this
    // one dropped it, so the coverage line sent the operator navigating for a
    // link that was in hand (mt#4695).
    lines.push(formatAppCoverage(entry.status, entry.slug, entry.settingsUrl));
  }

  if (outcome.filed.length > 0) {
    lines.push(
      `  Tracked as ${outcome.filed.length === 1 ? "an open request" : `${outcome.filed.length} open requests`} — Minsky will notice the grant on its own; nothing to confirm here.`
    );
  }

  for (const entry of outcome.policyClosed) {
    lines.push(
      `  COULD NOT file a grant request for ${entry.slug} (${entry.role}): the ask router auto-closed it in policy, so nobody was asked and it will never resolve.`,
      entry.settingsUrl
        ? `    Grant access manually at ${entry.settingsUrl}, or adjust the ask policy and re-run \`minsky setup\`.`
        : `    Grant access manually under Repository access, or adjust the ask policy and re-run \`minsky setup\`.`
    );
  }

  return lines;
}

/**
 * File one durable grant request per uncovered role, skipping any that already
 * has one open.
 *
 * **Best-effort by construction.** Persistence may legitimately be unavailable
 * at this point — `setup` is the command that CONFIGURES the database, and an
 * operator can decline that step — so a missing ask repository degrades to the
 * printed message rather than failing a setup that otherwise succeeded.
 *
 * Returns the ids actually filed, so the caller reports what happened rather
 * than asserting it.
 *
 * Takes the repository rather than resolving one, so the two behaviours that
 * are easy to get wrong — an `unknown` probe filing nothing, and a policy-closed
 * ask not being counted as filed — are assertable against a fake instead of
 * requiring the real persistence stack. Exported for that reason only.
 */
export interface AppGrantFilingOutcome {
  /** Ask ids actually filed and routed to the operator. */
  readonly filed: string[];
  /**
   * Roles whose ask the router auto-closed in policy, so no human was asked.
   *
   * Reported SEPARATELY from `filed` and surfaced in the setup output, because
   * this is the one outcome that looks like success and is not: the row reads as
   * settled, the request will never resolve, and onboarding would otherwise tell
   * the operator a request exists that nobody will ever answer.
   */
  readonly policyClosed: AppRoleCoverage[];
}

export async function fileAppGrantRequests(
  uncovered: readonly AppRoleCoverage[],
  repo: AskRepository | null
): Promise<AppGrantFilingOutcome> {
  if (!repo) return { filed: [], policyClosed: [] };

  const existing = (
    await Promise.all(PENDING_ASK_STATES.map((state) => repo.listByState(state)))
  ).flat();

  const filed: string[] = [];
  const policyClosed: AppRoleCoverage[] = [];
  for (const entry of uncovered) {
    if (entry.status.state !== "not-covered") continue;

    // Idempotency: re-running `minsky setup` on an uncovered repo must not file
    // a second ask (mt#4693; RFC 390937f0 names escalation spam as a threat).
    if (hasOpenAppGrantRequest(existing, { repo: entry.status.repo, role: entry.role })) continue;

    const draft = buildAppGrantRequestAsk({
      repo: entry.status.repo,
      role: entry.role,
      slug: entry.slug,
      ...(entry.settingsUrl ? { settingsUrl: entry.settingsUrl } : {}),
    });

    const { ask } = await createAskWithFormLint(repo, {
      kind: draft.kind,
      title: draft.title,
      question: draft.question,
      requestor: "minsky:setup",
      metadata: draft.metadata,
    } as Parameters<typeof createAskWithFormLint>[1]);

    // The router could auto-resolve `authorization.approve` in-policy and close it
    // without a human ever seeing it (mt#3233), until mt#6154 emptied the eligible
    // set. The check stays against a kind being added back. Because this resolves by COVERAGE
    // PRESENCE, that produces a request which never resolves while reading as
    // settled — so surface it rather than reporting a grant request nobody was
    // asked for.
    if (isPolicyResolved(ask)) {
      log.warn("setup: app-grant request was resolved in-policy, not routed to the operator", {
        askId: ask.id,
        repo: entry.status.repo,
        role: entry.role,
      });
      policyClosed.push(entry);
      continue;
    }

    filed.push(ask.id);
  }
  return { filed, policyClosed };
}

const setupParams = composeParams(
  {
    repo: {
      schema: z.string().optional(),
      description: "Repository path to set up",
      required: false,
    },
    workspacePath: CommonParameters.workspace,
    // mt#5017 SC4: a setup-specific description rather than
    // `CommonParameters.overwrite`'s generic "Overwrite existing resources",
    // which is shared with `init`, `mcp register` and `rules` and would be
    // mis-stated for them if edited globally. A user reading this before running
    // should be able to predict what happens to their file — the originating
    // failure was that `--overwrite` silently discarded a hand-written
    // `persistence` block, and nothing in the help text hinted it might.
    overwrite: {
      ...CommonParameters.overwrite,
      description:
        "Re-register the MCP client and refresh the workspace and mcp sections of " +
        ".minsky/config.local.yaml. Other sections you have added there, such as persistence, " +
        "are preserved, and any it keeps are named in the output.",
    },
  },
  {
    // mt#5153: shared with `init` — one enum, one refusal, one prompt.
    client: CLIENT_PARAM,
    callerActorId: CALLER_ACTOR_ID_PARAM,
    skipAgentSettings: {
      schema: z.boolean().optional(),
      description: "Skip applying recommended agent performance settings",
      required: false,
    },
    connectionString: {
      schema: z.string().optional(),
      description:
        "Postgres connection string, used only if no connection can be inherited from " + // gitleaks:allow — placeholder, not a real credential
        "existing config (otherwise captured via the setup db wizard)",
      required: false,
    },
    yes: {
      schema: z.boolean().optional(),
      description: "Skip the DB-setup confirmation prompt if the interactive wizard runs",
      required: false,
    },
  }
) satisfies CommandParameterMap;

/**
 * Test seam: dependency overrides for `setup`. Production callers leave this undefined;
 * tests inject mocks to avoid touching the filesystem, config loader, or a live DB.
 */
export interface SetupCommandDeps {
  performSetup?: typeof performSetup;
  runInteractiveSetupDb?: typeof runInteractiveSetupDb;
  generateDeclaredOutputs?: typeof generateDeclaredOutputs;
}

export function registerSetupCommands(deps: SetupCommandDeps = {}) {
  const generateDeclaredOutputsFn = deps.generateDeclaredOutputs ?? generateDeclaredOutputs;
  const performSetupFn = deps.performSetup ?? performSetup;
  const runInteractiveSetupDbFn = deps.runInteractiveSetupDb ?? runInteractiveSetupDb;

  // When called with explicit deps (i.e., from tests), allow overwrite so each test
  // re-registers cleanly. Production calls pass no deps and register exactly once.
  const allowOverwrite =
    deps.performSetup !== undefined ||
    deps.runInteractiveSetupDb !== undefined ||
    deps.generateDeclaredOutputs !== undefined;

  sharedCommandRegistry.registerCommand(
    defineCommand({
      id: "setup",
      category: CommandCategory.INIT,
      name: "setup",
      description:
        "Set up developer-local configuration for Minsky (MCP registration + local config + " +
        "DB connection inheritance)",
      parameters: setupParams,
      requiresSetup: false,
      execute: async (params, _ctx) => {
        try {
          const repoPath = params.repo || params.workspacePath || process.cwd();
          const overwrite = params.overwrite ?? false;

          // Determine which client to register with (mt#5153): the same
          // resolution `init` uses. Until now this branch never consulted the
          // environment or the MCP caller — an agent's `minsky setup` under
          // CLAUDECODE=1 on a multi-client machine failed where it could have
          // resolved — and with NO client installed it defaulted to `cursor`,
          // the one silent default `setup` still carried.
          const resolvedClient = await resolveClientForCommand({
            explicit: params.client,
            callerActorId: params.callerActorId,
            flag: "--client",
            promptMessage: "Select an MCP client to register Minsky with:",
          });
          if (resolvedClient === CLIENT_PROMPT_CANCELLED) {
            cancel("Setup cancelled.");
            return { success: false, message: "Setup cancelled by user." };
          }
          const client = resolvedClient.client;

          // mt#4707: inject the daemon-ensuring step. `performSetup` declares
          // the seam but cannot fill it — `ensureLocalDaemonForSetup` lives
          // under `src/`, which `packages/domain` may not import. It applies
          // only to `claude-code`, which `performSetup` decides; passing it
          // unconditionally here keeps that decision in one place.
          // Guarded by the parity test in `setup-daemon-injection.test.ts`.
          const result = await performSetupFn(
            { repoPath, client, harnessSource: resolvedClient.source, overwrite },
            undefined,
            {},
            {},
            { ensureLocalDaemon: ensureLocalDaemonForSetup }
          );

          // Apply recommended agent performance settings unless skipped
          const agentSettingsMessages: string[] = [];
          if (!params.skipAgentSettings) {
            // Dry-run first to see what would change
            const preview = await applyHarnessSettings({ dryRun: true });
            const toApply = preview.filter((r) => r.status === "applied");

            if (toApply.length > 0 && isInteractive()) {
              // Show what will be changed and prompt
              const changeLines = toApply.flatMap((r) =>
                r.changes.map(
                  (c) =>
                    `  ${r.harness}: ${c.key}: ${JSON.stringify(c.from)} → ${JSON.stringify(c.to)}`
                )
              );
              const shouldApply = await confirm({
                message: `Apply recommended agent performance settings?\n${changeLines.join("\n")}`,
                initialValue: true,
              });

              if (!isCancel(shouldApply) && shouldApply) {
                const applied = await applyHarnessSettings({ dryRun: false });
                for (const r of applied) {
                  if (r.status === "applied") {
                    agentSettingsMessages.push(
                      `Agent settings applied for ${r.harness} (${r.settingsPath})`
                    );
                  } else if (r.status === "unreadable") {
                    agentSettingsMessages.push(agentSettingsRefusal(r));
                  }
                }
              } else {
                agentSettingsMessages.push("Agent settings skipped.");
              }
            } else {
              // Non-interactive or nothing to apply
              for (const r of preview) {
                if (r.status === "already-configured") {
                  agentSettingsMessages.push(`Agent settings already configured for ${r.harness}.`);
                } else if (r.status === "unreadable") {
                  agentSettingsMessages.push(agentSettingsRefusal(r));
                } else if (r.status === "not-detected") {
                  // Silently skip undetected harnesses
                }
              }
            }
          }

          const agentSettingsSuffix =
            agentSettingsMessages.length > 0 ? `\n${agentSettingsMessages.join("\n")}` : "";

          // DB-connection inheritance/confirmation (mt#2502): reuse an already-configured
          // Postgres connection when the config loader resolves one (typically left in user
          // config by a prior project); otherwise fall into the interactive `setup db` wizard
          // inline so a new project on the unified instance needs zero database thought.
          // `setup db` remains available standalone for explicit/non-interactive use.
          const dbMessages: string[] = [];
          const { dbConnection } = result;
          if (dbConnection.found && dbConnection.connectivity?.ok) {
            dbMessages.push(
              `Using existing Postgres connection from ${dbConnection.source} (connectivity verified).`
            );
          } else {
            if (dbConnection.found && dbConnection.connectivity && !dbConnection.connectivity.ok) {
              dbMessages.push(
                `Found a Postgres connection in ${dbConnection.source}, but it did not pass a ` +
                  `connectivity check (${dbConnection.connectivity.error ?? "unknown error"}) — ` +
                  `falling back to interactive database setup.`
              );
            }
            const dbResult = await runInteractiveSetupDbFn({
              connectionString: params.connectionString,
              yes: params.yes,
            });
            dbMessages.push(dbResult.message);
          }
          const dbSuffix = dbMessages.length > 0 ? `\n${dbMessages.join("\n")}` : "";

          // mt#4680: surface a missing App grant here rather than letting it
          // appear as a 404 at PR-create time.
          const coverageMessage = await checkGitHubAppCoverageMessage(repoPath);
          const coverageSuffix = coverageMessage ? `\n${coverageMessage}` : "";

          // Generate the files the project declares, and say which files are whose. Last, so
          // that a failed compile does not keep the rest of the setup from being done; it
          // still fails the command, with what failed, why, and the command to run.
          const generated = await generateDeclaredOutputsFn(repoPath);
          const generatedSuffix =
            generated.lines.length > 0 ? `\n${generated.lines.join("\n")}` : "";

          return {
            success: result.success && generated.compile.status !== "failed",
            message:
              result.message + agentSettingsSuffix + dbSuffix + coverageSuffix + generatedSuffix,
            localConfigPath: result.localConfigPath,
            harnessConfigPath: result.harnessConfigPath,
            client: result.client,
            dbConnection: result.dbConnection,
            compile: generated.compile,
            ownFiles: generated.fileOwnership?.ownFiles ?? [],
            generatedFiles: generated.fileOwnership?.generatedFiles ?? [],
            trackedGenerated: generated.fileOwnership?.trackedGenerated ?? null,
          };
        } catch (error: unknown) {
          throw error instanceof ValidationError
            ? error
            : new ValidationError(getErrorMessage(error));
        }
      },
    }),
    { allowOverwrite }
  );
}
