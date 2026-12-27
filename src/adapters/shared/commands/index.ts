/**
 * Shared Commands Index
 *
 * Exports all command registration functions.
 * This file serves as the central point for registering all shared commands.
 */

import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { registerGitCommands } from "./git";
import { registerRepoCommands } from "./repo";
// Redirected from the deleted "./tasks" delegation shim (mt#2610 dead-code sweep) —
// this was the shim's one real caller; `tasks-modular.ts` is the module the shim
// delegated to.
import { registerTasksCommands } from "./tasks-modular";
import { registerSessionCommands } from "./session";
import { registerRulesCommands } from "./rules";
import { registerInitCommands } from "./init";
import { registerSetupCommands } from "./setup";
import { registerSetupGithubAppCommand } from "./setup-github-app";
import { registerSetupDbCommand } from "./setup-db";
import { registerSetupLocalHttpCommand } from "./setup-local-http";
import { registerConfigCommands } from "./config";
import { registerDebugCommands } from "./debug";
import { registerPersistenceCommands } from "./persistence";
import { registerAiCommands } from "./ai";
import { registerToolsCommands } from "./tools";
import { registerAsksCommands } from "./asks";
import { registerPrWatchCommands } from "./pr-watch";
import { registerReviewerWatchCommands } from "./reviewer-watch";
import { registerReviewerRetriggerCommands } from "./reviewer-retrigger";
import { registerChangesetCommands } from "./changeset";
import { registerValidateCommands } from "./validate";
import { registerMcpCommands } from "./mcp";
import { registerKnowledgeCommands, createRealKnowledgeCommandsDeps } from "./knowledge";
import { registerMemoryCommands } from "./memory";
import { registerProvenanceCommands } from "./provenance";
import { registerAuthorshipCommands } from "./authorship";
import { registerCompileCommands } from "./compile/compile-commands";
import { registerWorkspaceCommands } from "./workspace/info-command";
import { registerTranscriptCommands } from "./transcripts";
import { registerGuardEventsCommands } from "./guard-events";
import { registerReviewerCostCommands } from "./reviewer-cost";
import { registerReviewerEventsCommands } from "./reviewer-events";
import { registerAttentionCommands } from "./attention";
import { registerWindowCommands } from "./window";
import { registerUnaskedDirectionCommands } from "./unasked-direction";
import { registerEpicDecompositionCommands } from "./epic-decomposition";
import { registerDeploymentCommands } from "./deployment";
import { registerObservabilityCommands } from "./observability";
import { registerCapacityCommands } from "./capacity";
import { registerCapacityRecommendCommand } from "./capacity-recommend";
import { registerCapacityPromotionCommands } from "./capacity-promotions";
import { registerCapacityPlansCommand } from "./capacity-plans";
import { registerCapacityResetOffersCommand } from "./capacity-reset-offers";
import { registerCapacityWaitCommand } from "./capacity-wait";
import { registerCapacityPaceCommands } from "./capacity-pace";
import { registerPrincipalCorpusCommands } from "./principal-corpus";
import { registerForgeCommands } from "./forge";
import { registerEventsCommands } from "./events";
import { registerRefsCommands } from "./refs";
import { registerPrincipalCommands } from "./principal";
import { createRealComposeDeps } from "@minsky/domain/principal/compose-message";
import { createRealPrincipalChannelDeps } from "@minsky/domain/notify/principal-channel";
import { registerCalibrationCommands } from "./calibration";
import { registerSecurityCommands } from "./security";
import { sharedCommandRegistry } from "../command-registry";

/**
 * Register all shared commands in the shared command registry.
 * @param container Optional DI container — when provided, command groups can
 *   resolve services from it instead of reaching into singletons.
 */
export async function registerAllSharedCommands(container?: AppContainerInterface): Promise<void> {
  // Register git commands — pass container for DI migration (mt#929)
  registerGitCommands(container);

  // Register repo exploration commands
  registerRepoCommands();

  // Register tasks commands
  registerTasksCommands(container);

  // Register session commands (async) — pass container for DI migration (mt#761)
  await registerSessionCommands(undefined, container);

  // Register rules commands
  registerRulesCommands();

  // Register init commands
  registerInitCommands();

  // Register setup commands
  registerSetupCommands();

  // Register `setup github-app` subcommand (mt#1087)
  registerSetupGithubAppCommand();

  // Register `setup db` onboarding wizard (mt#2429)
  registerSetupDbCommand();
  registerSetupLocalHttpCommand();

  // Register config commands
  registerConfigCommands(container);

  // Register debug commands
  registerDebugCommands();

  // Register persistence commands — pass container for DI migration (mt#929)
  registerPersistenceCommands(container);

  // Register AI commands
  registerAiCommands();

  // Register tools commands
  registerToolsCommands(container);

  // Register asks commands (Ask subsystem — mt#1034 / ADR-008)
  registerAsksCommands(container);

  // Register calibration commands (hook-calibration review sweep — mt#2483)
  registerCalibrationCommands();

  // Register pr-watch commands (PR-state watcher — mt#1295)
  registerPrWatchCommands(container);

  // Register reviewer-watch commands (local missed-review alerter — mt#1310)
  registerReviewerWatchCommands();

  // Register reviewer-retrigger command (comment-command retrigger — mt#2127)
  registerReviewerRetriggerCommands();

  // Register changeset commands
  registerChangesetCommands();

  // Register validate commands (lint and typecheck) — pass the container so the
  // `task`/`sessionId` params can resolve to a session workspace (mt#2336).
  registerValidateCommands(container);

  // Register MCP commands
  registerMcpCommands();

  // Register knowledge commands. The real embedding + vector-storage resolver
  // is supplied HERE, in the composition root, rather than defaulted inside the
  // command module (ADR-026, mt#3609 — the same shape as
  // `registerPrincipalCommands(createRealPrincipalChannelDeps())` below).
  // Before mt#4946 this line read `registerKnowledgeCommands()` with no
  // arguments, which left `knowledge.search`'s optional `vectorSearch`
  // permanently undefined: the command returned a degraded empty result for
  // every query it ever served, indistinguishable from an empty corpus.
  registerKnowledgeCommands(sharedCommandRegistry, createRealKnowledgeCommandsDeps());

  // Register memory commands
  registerMemoryCommands();

  // Register provenance commands
  registerProvenanceCommands(container);

  // Register authorship commands
  registerAuthorshipCommands(container);

  // Register compile commands — the container gives `task` / `sessionId` their
  // session-workspace resolution, the same routing the validate commands carry
  // (mt#4394; mt#2336 for the contract).
  registerCompileCommands(sharedCommandRegistry, container);

  // Register workspace commands (workspace.info — always available, no setup required)
  registerWorkspaceCommands();

  // Register transcript commands (transcripts.ingest — mt#1351)
  registerTranscriptCommands(container);

  // Register guard-events commands (guard-events.ingest — mt#4035 / mt#3334 phase 3)
  registerGuardEventsCommands(container);
  registerReviewerCostCommands(container);

  // Register reviewer webhook-outcome commands (observability.reviewer-events — mt#4118)
  registerReviewerEventsCommands(container);

  // Register attention commands (attention.report — mt#1071 / ADR-008)
  registerAttentionCommands(container);

  // Register window commands (attention windows — mt#1489 / mt#1411)
  registerWindowCommands(container);

  // Register unasked-direction commands (Surface 4 weekly review — mt#1543)
  registerUnaskedDirectionCommands();

  // Register epic-decomposition audit command (Shape C of attention-allocation
  // noticer family — mt#1710)
  registerEpicDecompositionCommands(container);

  // Register deployment commands (platform-agnostic deploy observation — mt#1730)
  registerDeploymentCommands();

  // Register observability commands (Braintrust smoke-test etc. — mt#1795)
  registerObservabilityCommands();

  // Register capacity commands (capacity.assess — mt#5511)
  registerCapacityCommands();
  // capacity.recommend — advisory worker recommendation (mt#5587)
  registerCapacityRecommendCommand();
  // capacity.promotion / capacity.promotions — temporary boosts and reset grants (mt#5692)
  registerCapacityPromotionCommands();
  // capacity.plans — which AI plan each program on this Mac uses (mt#5961)
  registerCapacityPlansCommand();
  // capacity.reset-offers — the account's unused limit resets, read from its usage page
  registerCapacityResetOffersCommand();
  // capacity.wait — ends when Claude capacity is back; command line only
  registerCapacityWaitCommand();
  // capacity.pace-plan / capacity.pace — the pace plan in force and the run-out forecast (mt#6285)
  registerCapacityPaceCommands();

  // Register principal-corpus commands (principal-scoped semantic search — mt#1930).
  // No container arg — commands read persistence from ctx at execute time.
  registerPrincipalCorpusCommands();

  // Register forge commands (forge-agnostic CI / check-runs / branch-protection /
  // labels — mt#1957). Side-effect imports happen at module load; the call here
  // is a no-op but matches the convention used by every other group.
  registerForgeCommands();

  // Register events commands (system_events table — event log Phase 1a — mt#2092)
  registerEventsCommands(container);

  // Register refs commands (id-set cross-reference, mt#2819)
  registerRefsCommands(container);

  // Register principal-channel commands (agent -> principal's phone, mt#3228).
  // The real credential readers + transport are constructed HERE, in the
  // composition root, rather than fallen back to inside the domain module
  // (ADR-026, mt#3609) — this call site is what a grep for the production
  // wiring now finds.
  // The same holds for the writer behind `principal.compose`: the run that starts the `claude`
  // CLI is named here and nowhere else.
  registerPrincipalCommands(createRealPrincipalChannelDeps(), createRealComposeDeps());

  // Register security commands (callable credential-shape check, mt#4022)
  registerSecurityCommands();

  // Additional command categories can be registered here as they're implemented
}

// Export individual command registration functions to allow
// per-category registration when needed
export {
  registerGitCommands,
  registerTasksCommands,
  registerSessionCommands,
  registerRulesCommands,
  registerInitCommands,
  registerSetupCommands,
  registerSetupGithubAppCommand,
  registerSetupDbCommand,
  registerSetupLocalHttpCommand,
  registerConfigCommands,
  registerDebugCommands,
  registerPersistenceCommands,
  registerAiCommands,
  registerToolsCommands,
  registerAsksCommands,
  registerPrWatchCommands,
  registerReviewerWatchCommands,
  registerReviewerRetriggerCommands,
  registerDeploymentCommands,
  registerChangesetCommands,
  registerValidateCommands,
  registerMcpCommands,
  registerKnowledgeCommands,
  registerMemoryCommands,
  registerRepoCommands,
  registerProvenanceCommands,
  registerAuthorshipCommands,
  registerCompileCommands,
  registerWorkspaceCommands,
  registerTranscriptCommands,
  registerAttentionCommands,
  registerWindowCommands,
  registerUnaskedDirectionCommands,
  registerEpicDecompositionCommands,
  registerObservabilityCommands,
  registerPrincipalCorpusCommands,
  registerForgeCommands,
  registerEventsCommands,
  registerRefsCommands,
  registerPrincipalCommands,
  registerSecurityCommands,
};
