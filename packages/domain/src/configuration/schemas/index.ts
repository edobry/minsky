/**
 * Root Configuration Schema
 *
 * Combines all domain-specific configuration schemas into a complete, type-safe
 * configuration system with validation and TypeScript integration.
 */

import { z } from "zod";

// Import all domain schemas
import {
  backendSchema,
  backendConfigSchema,
  repositoryConfigSchema,
  type Backend,
  type BackendConfig,
  type RepositoryConfig,
} from "./backend";

import { persistenceConfigSchema, type PersistenceConfig } from "./persistence";

import { githubConfigSchema, type GitHubConfig } from "./github";

import { aiConfigSchema, type AIConfig } from "./ai";

import { loggerConfigSchema, type LoggerConfig } from "./logger";

import { tasksConfigSchema, type TasksConfig } from "./tasks";
import { embeddingsConfigSchema, type EmbeddingsConfig } from "./embeddings";
import { workspaceConfigSchema, type WorkspaceConfig } from "./workspace";
import { rulesConfigSchema, type RulesConfig } from "./rules";
import { skillsConfigSchema, type SkillsConfig } from "./skills";
import { packsConfigSchema } from "./packs";
import { mcpConfigSchema, type McpConfig } from "./mcp";
import {
  knowledgeBasesConfigSchema,
  type KnowledgeBasesConfig,
  type KnowledgeBaseEntry,
} from "./knowledge-bases";
import { memoryConfigSchema, type MemoryConfig, type MemoryLoadingMode } from "./memory";
import {
  knowledgeReconciliationSchema,
  type KnowledgeReconciliationConfig,
} from "./knowledge-reconciliation";
import { supabaseConfigSchema, type SupabaseConfig } from "./supabase";
import { transcriptArchiveConfigSchema, type TranscriptArchiveConfig } from "./transcript-archive";
import { transcriptCaptureConfigSchema, type TranscriptCaptureConfig } from "./transcript-capture";
import { railwayConfigSchema, type RailwayConfig } from "./railway";
import { tailscaleConfigSchema, type TailscaleConfig } from "./tailscale";
import { reviewerConfigSchema, type ReviewerConfig } from "./reviewer";
import { claudeCloudConfigSchema, type ClaudeCloudConfig } from "./claude-cloud";
import {
  oauthConfigSchema,
  oauthProviderSchema,
  type OAuthConfig,
  type OAuthProvider,
} from "./oauth";

import {
  observabilityConfigSchema,
  type ObservabilityConfig,
  type BraintrustConfig,
  type ObservabilityProviderConfig,
  type ObservabilityProvidersConfig,
} from "./observability";

import { projectConfigSchema, type ProjectConfig } from "./project";

import { deploymentConfigSchema, type DeploymentSectionConfig } from "./deployment";
import { mergeConfigSchema, type MergeConfig } from "./merge";
import { compileConfigSchema } from "./compile";
import { principalChannelConfigSchema, type PrincipalChannelConfig } from "./principal-channel";
import { cockpitConfigSchema, type CockpitConfig } from "./cockpit";

/**
 * Complete application configuration schema
 *
 * This is the root schema that defines the entire configuration structure
 * for the Minsky application, combining all domain-specific configurations.
 *
 * Strictness policy (mt#2161, replaces mt#1612): the top-level shape uses
 * `object` (not `strictObject`) so unknown top-level keys are STRIPPED and
 * WARNED, not rejected. This makes the config file resilient to multi-version
 * writers (cockpit credential widget, CLI, MCP servers at different code
 * versions) while preserving typo detection via the warning signal. Nested
 * schemas inherit whatever strictness their domain file declares.
 *
 * The `KNOWN_TOP_LEVEL_KEYS` export lets the loader detect and warn about
 * stripped keys before they vanish silently.
 */
export const configurationSchema = z.object({
  // Schema version marker for the config-file format. Optional;
  // present in user/repo YAML files written before this field was tracked.
  version: z.number().optional(),

  // Note: Deprecated root 'backend' property removed - use tasks.backend instead
  backendConfig: backendConfigSchema,

  // Modern persistence configuration
  persistence: persistenceConfigSchema.optional(),

  // GitHub integration configuration
  github: githubConfigSchema,

  // AI providers configuration
  ai: aiConfigSchema,

  // Embeddings configuration
  embeddings: embeddingsConfigSchema,

  // Logging configuration
  logger: loggerConfigSchema,

  // Tasks configuration
  tasks: tasksConfigSchema,

  // Workspace configuration
  workspace: workspaceConfigSchema,

  // Rules configuration
  rules: rulesConfigSchema,

  // Skills configuration (which shipped skills this project leaves out)
  skills: skillsConfigSchema,

  // What a bare `minsky compile` writes in this project.
  compile: compileConfigSchema,

  // The project's pack list. Shown by `config doctor`; applied by nothing yet.
  packs: packsConfigSchema,

  // Repository backend configuration (project-level, set during minsky init)
  repository: repositoryConfigSchema.optional(),

  // MCP transport configuration (project-level invariants set during minsky init)
  mcp: mcpConfigSchema,

  // Knowledge base sources configuration
  knowledgeBases: knowledgeBasesConfigSchema,

  // Memory loading configuration
  memory: memoryConfigSchema,

  // Knowledge reconciliation configuration (freshness + authority ranking)
  knowledgeReconciliation: knowledgeReconciliationSchema.optional(),

  // Supabase Management API credentials (developer-local; consumed by `just supabase-usage`)
  supabase: supabaseConfigSchema,

  // Transcript raw-archive settings (ADR-025 / mt#2680 — private Storage bucket)
  transcriptArchive: transcriptArchiveConfigSchema,
  transcriptCapture: transcriptCaptureConfigSchema,

  // Railway API token for Pulumi IaC management (mt#2124 / mt#2138)
  railway: railwayConfigSchema,

  // Tailscale credential that creates one-time keys for cloud workers
  tailscale: tailscaleConfigSchema,

  // Claude cloud machines that ask for a Tailnet key
  claudeCloud: claudeCloudConfigSchema,

  // Reviewer webhook-service configuration (mt#2269 — secret + URL for reviewer.retrigger)
  reviewer: reviewerConfigSchema,

  // OAuth identity provider configuration (mt#1634 / mt#1662)
  oauth: oauthConfigSchema,

  // Observability provider configuration (mt#1791 — Braintrust + future providers)
  observability: observabilityConfigSchema,

  // Project identity configuration (mt#2414 — Phase 1.1 of mt#2391)
  // Stamped by `minsky init` / `minsky setup` with the project slug.
  project: projectConfigSchema,

  // Deployment-tooling configuration (mt#2821 — default-service disambiguation)
  deployment: deploymentConfigSchema,

  // The check of a pull request together with the newest base branch, right before the merge.
  merge: mergeConfigSchema,

  // Principal Telegram channel (mt#3228, made launch-independent by mt#3230).
  // Optional: an absent section means the channel is off, which is the correct
  // default for a surface that turns a Telegram message into a local claude turn.
  principalChannel: principalChannelConfigSchema.optional(),

  // Cockpit daemon configuration (mt#3641) — operator-configured extra
  // allowed Host name(s), e.g. a Tailscale MagicDNS name, layered onto the
  // Host-header allowlist (mt#2538). Optional: an absent section means no
  // extra hosts, which is the same restrictive default the daemon has today.
  cockpit: cockpitConfigSchema,

  // Local mode of each minsky-ops background job (`src/commands/ops/README.md`).
  // Loose on purpose: a mistyped mode must not stop every process from loading
  // its configuration. Ops checks the values itself and reports them.
  ops: z.looseObject({ jobs: z.unknown().optional() }).nullish(),
});

/**
 * Known top-level keys in the config schema. The loader uses this to detect
 * and warn about unknown keys before Zod strips them (mt#2161).
 */
export const KNOWN_TOP_LEVEL_KEYS = new Set(Object.keys(configurationSchema.shape));

/**
 * Configuration type inferred from the schema
 */
export type Configuration = z.infer<typeof configurationSchema>;

/**
 * Deeply partial configuration type for overrides and partial updates
 */
export type PartialConfiguration = z.input<typeof configurationSchema>;

/**
 * Configuration validation result
 */
export interface ConfigurationValidationResult {
  success: boolean;
  data?: Configuration;
  error?: z.ZodError;
  issues?: z.ZodIssue[];
}

// Re-export all types for convenience
export type {
  Backend,
  BackendConfig,
  RepositoryConfig,
  PersistenceConfig,
  GitHubConfig,
  AIConfig,
  LoggerConfig,
  TasksConfig,
  EmbeddingsConfig,
  WorkspaceConfig,
  RulesConfig,
  SkillsConfig,
  McpConfig,
  KnowledgeBasesConfig,
  KnowledgeBaseEntry,
  MemoryConfig,
  MemoryLoadingMode,
  KnowledgeReconciliationConfig,
  SupabaseConfig,
  TranscriptArchiveConfig,
  TranscriptCaptureConfig,
  RailwayConfig,
  TailscaleConfig,
  ClaudeCloudConfig,
  ReviewerConfig,
  OAuthConfig,
  OAuthProvider,
  ObservabilityConfig,
  BraintrustConfig,
  ObservabilityProviderConfig,
  ObservabilityProvidersConfig,
  ProjectConfig,
  DeploymentSectionConfig,
  MergeConfig,
  PrincipalChannelConfig,
  CockpitConfig,
};

// Re-export schemas for external use
export {
  backendSchema,
  backendConfigSchema,
  repositoryConfigSchema,
  persistenceConfigSchema,
  githubConfigSchema,
  aiConfigSchema,
  loggerConfigSchema,
  tasksConfigSchema,
  embeddingsConfigSchema,
  workspaceConfigSchema,
  rulesConfigSchema,
  skillsConfigSchema,
  mcpConfigSchema,
  knowledgeBasesConfigSchema,
  memoryConfigSchema,
  knowledgeReconciliationSchema,
  supabaseConfigSchema,
  transcriptArchiveConfigSchema,
  transcriptCaptureConfigSchema,
  railwayConfigSchema,
  tailscaleConfigSchema,
  claudeCloudConfigSchema,
  reviewerConfigSchema,
  oauthConfigSchema,
  oauthProviderSchema,
  observabilityConfigSchema,
  projectConfigSchema,
  deploymentConfigSchema,
  mergeConfigSchema,
  principalChannelConfigSchema,
  cockpitConfigSchema,
};

// Export the main schema as default
export default configurationSchema;
