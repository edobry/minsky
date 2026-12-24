/**
 * Types shared by `config doctor`'s project-scope checks (mt#5154). See
 * `project-checks.ts` for what the checks are and why they exist.
 */

import type { RuleVersionTable } from "../init/shipped-rule-versions";
import type { CorpusRule } from "../rules/corpus";
import type { AgentHarness } from "../runtime/harness-detection";
import type { RecordedRepositoryIdentity } from "../project/repository-drift";
import type { AppRoleCoverage, AppRoleDescriptor } from "../setup/app-coverage";
import type { TokenRepoAccess } from "../setup/token-repo-access";
import type { DefaultBranchRead, RepositoryProfile } from "./default-branch-standard";

export interface ProjectDoctorDiagnostic {
  check: string;
  status: "pass" | "warning" | "error";
  message: string;
  suggestion?: string;
  scope: "project";
}

/** The slice of the merged project configuration the checks read. */
export interface ProjectDoctorConfig {
  workspace?: { harness?: string; harnessSource?: string };
  repository?: RecordedRepositoryIdentity & {
    /** What the repository is, for the default-branch standard (mt#6327). */
    defaultBranchProtection?: RepositoryProfile;
  };
  project?: { slug?: string };
  tasks?: { backend?: string };
  github?: {
    token?: string;
    serviceAccount?: { installationId?: number };
    reviewer?: { serviceAccount?: { installationId?: number } };
  };
  /** The project's `packs` list as written; checked by `packs-check.ts`, applied by nothing. */
  packs?: unknown;
}

export interface ProjectDoctorInput {
  workspacePath: string;
  config: ProjectDoctorConfig;
  /** The ADR-006 agent id the daemon injected for an MCP call; absent on the CLI. */
  callerAgentId?: string | null;
}

/** What `minsky compile --check` reports, reduced to what the doctor renders. */
export interface CompileCheckSummary {
  /** Targets the recorded harness needs, each with whether its output is stale or missing. */
  targets: Array<{ target: string; stale: boolean }>;
  /** Targets the harness gate skipped — not failures. */
  gatedOut: Array<{ target: string; kind: string }>;
}

export interface ProjectDoctorDeps {
  resolveCallerHarness?: (callerAgentId?: string | null) => AgentHarness;
  readOriginUrl?: (workspacePath: string) => string | null;
  compileCheck?: (workspacePath: string) => Promise<CompileCheckSummary>;
  appCoverage?: (
    ownerRepo: string,
    roles: readonly AppRoleDescriptor[]
  ) => Promise<AppRoleCoverage[]>;
  tokenRepoAccess?: (ownerRepo: string, token: string) => Promise<TokenRepoAccess>;
  /** Reads the default branch's live rule; never throws in production. */
  readDefaultBranch?: (ownerRepo: string, token: string) => Promise<DefaultBranchRead>;
  hookInstallDir?: string;
  pathExists?: (p: string) => boolean;
  readTextFile?: (p: string) => string;
  listDir?: (p: string) => string[];
  /** The rules that ship with this Minsky. */
  ruleCorpus?: () => Promise<CorpusRule[]>;
  /** Every version of them that has shipped. */
  ruleVersions?: RuleVersionTable;
}

export type Deps = Required<ProjectDoctorDeps>;

export const PROJECT_CHECKS = {
  harness: "Project Harness",
  compiled: "Compiled Outputs",
  identity: "Repository Identity",
  coverage: "GitHub App Coverage",
  hooks: "Observability Hooks",
  ruleChecks: "Rule Checks",
  token: "Token Repository Access",
  defaultBranch: "Default Branch Protection",
  packs: "Packs",
} as const;
