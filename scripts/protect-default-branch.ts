#!/usr/bin/env bun
/**
 * Preview, and with `--execute` apply, the default-branch standard for a
 * GitHub repository (mt#6327).
 *
 *   bun scripts/protect-default-branch.ts <owner/name> [what the repository is] [--execute]
 *
 * Without a repository it takes the project in the current directory. What the
 * repository is comes from that project's `.minsky/config.yaml`
 * (`repository.defaultBranchProtection`) when the named repository IS that
 * project, and from these flags, which add to it:
 *
 *   --pull-requests           changes reach the default branch through pull requests
 *   --require-check <name>    one of this repository's own checks (repeatable; implies --pull-requests)
 *   --cluster                 a cluster deploys what is on the default branch
 *   --admins-exempt | --enforce-admins   override the default for administrators
 *   --token-source <env|gh|config>       which token to read and write with (default: the first present)
 *   --json                    one JSON object in place of the text
 *
 * Preview is the default and changes nothing. `--execute` writes, then reads
 * the rule again and reports what is live, so the exit code is about the
 * outcome and not about the request having been accepted.
 *
 * Exit codes: 0 meets the standard, 1 differs from it, 2 could not be
 * determined, 3 GitHub refuses this on the current plan, 4 applying failed,
 * 64 wrong arguments.
 *
 * Data flow: the token goes to api.github.com in the Authorization header and
 * nowhere else. It is never written to stdout, stderr or a file, and no error
 * text printed here contains it.
 *
 * It does not touch `scripts/set-branch-protection.ts`, which stays the
 * read-only audit of the Minsky repository (docs/pr-workflow.md).
 */

// First on purpose: a domain module imported below reaches tsyringe, which
// refuses to load without the polyfill. The test preload hides this.
import "reflect-metadata";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { parse as parseYaml } from "yaml";
import { defaultBranchProtectionConfigSchema } from "@minsky/domain/configuration/schemas/backend";
import {
  applyProtectionMutation,
  planProtectionMutation,
  readDefaultBranchProtection,
  type ApplyResult,
  type ProtectionMutation,
} from "@minsky/domain/doctor/default-branch-live";
import {
  PLAN_REFUSED_PHRASE,
  PROTECTION_EXIT_CODES,
  appliesToAdministrators,
  describeVerdict,
  evaluateProtection,
  profileNotes,
  type DefaultBranchRead,
  type ProtectionVerdict,
  type RepositoryProfile,
} from "@minsky/domain/doctor/default-branch-standard";
import { deriveRemoteUrl, extractOwnerRepo } from "@minsky/domain/project/slug";

export const USAGE_EXIT_CODE = 64;
const SELF = "bun scripts/protect-default-branch.ts";
const TOKEN_SOURCES = ["env", "gh", "config"] as const;
type TokenSource = (typeof TOKEN_SOURCES)[number];

export interface ProtectArgs {
  repo?: string;
  flags: RepositoryProfile;
  execute: boolean;
  json: boolean;
  tokenSource?: TokenSource;
}

export interface ProtectDeps {
  /** The token to use, or null when none is available. Its value is never printed. */
  resolveToken: (source?: TokenSource) => Promise<string | null>;
  /** The project in the current directory: its repository and declared profile. */
  readProject: () => { ownerRepo: string | null; profile: RepositoryProfile };
  read: (ownerRepo: string, token: string) => Promise<DefaultBranchRead>;
  apply: (mutation: ProtectionMutation, token: string) => Promise<ApplyResult>;
}

export interface ProtectOutcome {
  exitCode: number;
  lines: string[];
  json?: Record<string, unknown>;
}

export function parseArgs(argv: readonly string[]): ProtectArgs | { error: string } {
  const args: ProtectArgs = { flags: {}, execute: false, json: false };
  const checks: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    switch (arg) {
      case "--execute":
        args.execute = true;
        break;
      case "--json":
        args.json = true;
        break;
      case "--pull-requests":
        args.flags.pullRequests = true;
        break;
      case "--cluster":
        args.flags.clusterFollows = true;
        break;
      case "--admins-exempt":
        args.flags.adminsExempt = true;
        break;
      case "--enforce-admins":
        args.flags.adminsExempt = false;
        break;
      case "--require-check": {
        const name = argv[++i]?.trim();
        if (!name) return { error: "--require-check needs a check name" };
        checks.push(name);
        break;
      }
      case "--token-source": {
        const source = argv[++i];
        const known = TOKEN_SOURCES.find((candidate) => candidate === source);
        if (!known) return { error: `--token-source is one of ${TOKEN_SOURCES.join(", ")}` };
        args.tokenSource = known;
        break;
      }
      default:
        if (arg.startsWith("-")) return { error: `unknown option ${arg}` };
        if (args.repo) return { error: `one repository at a time (got ${args.repo} and ${arg})` };
        if (!/^[\w.-]+\/[\w.-]+$/.test(arg)) return { error: `"${arg}" is not owner/name` };
        args.repo = arg;
    }
  }
  if (checks.length > 0) {
    args.flags.pullRequests = true;
    args.flags.requiredChecks = checks;
  }
  return args;
}

function mergeProfile(declared: RepositoryProfile, flags: RepositoryProfile): RepositoryProfile {
  const requiredChecks = [...(declared.requiredChecks ?? []), ...(flags.requiredChecks ?? [])];
  return {
    ...declared,
    ...flags,
    ...(requiredChecks.length > 0 ? { requiredChecks: [...new Set(requiredChecks)] } : {}),
  };
}

function describeProfile(profile: RepositoryProfile, declaredHere: boolean): string {
  const parts = ["every repository (no force pushes, no deletion of the branch)"];
  if (profile.pullRequests) {
    const checks = profile.requiredChecks ?? [];
    parts.push(
      checks.length > 0
        ? `pull requests with its own checks (${checks.join(", ")})`
        : "pull requests, no checks declared"
    );
  }
  if (profile.clusterFollows) parts.push("followed by a cluster (signed commits)");
  parts.push(
    appliesToAdministrators(profile) ? "administrators included" : "administrators exempt"
  );
  const source = declaredHere ? " [declared in this project's .minsky/config.yaml]" : "";
  return `Standard for this repository: ${parts.join("; ")}.${source}`;
}

function flagsOf(profile: RepositoryProfile, declaredHere: boolean, flags: RepositoryProfile) {
  const shown = declaredHere ? flags : profile;
  const out: string[] = [];
  if (shown.pullRequests && !(shown.requiredChecks ?? []).length) out.push("--pull-requests");
  for (const check of shown.requiredChecks ?? []) out.push(`--require-check "${check}"`);
  if (shown.clusterFollows) out.push("--cluster");
  if (shown.adminsExempt === true) out.push("--admins-exempt");
  if (shown.adminsExempt === false) out.push("--enforce-admins");
  return out.length > 0 ? ` ${out.join(" ")}` : "";
}

function exitCodeOf(verdict: ProtectionVerdict): number {
  return PROTECTION_EXIT_CODES[verdict.kind];
}

export async function runProtect(
  argv: readonly string[],
  deps: ProtectDeps
): Promise<ProtectOutcome> {
  const args = parseArgs(argv);
  if ("error" in args) {
    return {
      exitCode: USAGE_EXIT_CODE,
      lines: [`${args.error}.`, `Usage: ${SELF} <owner/name> [--execute]`],
    };
  }
  const project = deps.readProject();
  const repo = args.repo ?? project.ownerRepo;
  if (!repo) {
    return {
      exitCode: USAGE_EXIT_CODE,
      lines: [
        "No repository named, and the current directory has no GitHub origin.",
        `Usage: ${SELF} <owner/name> [--execute]`,
      ],
    };
  }
  const declaredHere = project.ownerRepo?.toLowerCase() === repo.toLowerCase();
  const profile = mergeProfile(declaredHere ? project.profile : {}, args.flags);

  const token = await deps.resolveToken(args.tokenSource);
  if (!token) {
    return {
      exitCode: PROTECTION_EXIT_CODES.undetermined,
      lines: [
        `${repo}: could not be determined: no GitHub token${args.tokenSource ? ` from "${args.tokenSource}"` : ""}. Sign in with \`gh auth login\` or set GH_TOKEN.`,
      ],
    };
  }

  const lines = [describeProfile(profile, declaredHere), ...profileNotes(profile)];
  const read = await deps.read(repo, token);
  const verdict = evaluateProtection(read, profile);
  const branch = read.kind === "read" ? read.defaultBranch : null;
  lines.push(...describeVerdict(repo, branch, verdict));
  const json: Record<string, unknown> = { repo, branch, profile, verdict, executed: false };

  if (read.kind === "read" && profile.pullRequests && !(profile.requiredChecks ?? []).length) {
    lines.push(
      read.observedChecks.length > 0
        ? `Checks seen on the newest commit, to declare with --require-check if they should be required: ${read.observedChecks.join(", ")}`
        : "No check was seen on the newest commit, so none is suggested."
    );
  }

  if (verdict.kind !== "drift" || read.kind !== "read") {
    return { exitCode: exitCodeOf(verdict), lines, json };
  }
  const rerun = `${SELF} ${repo}${flagsOf(profile, declaredHere, args.flags)}`;
  if (!args.execute) {
    lines.push(`Preview only: nothing was changed. To apply: ${rerun} --execute`);
    return { exitCode: exitCodeOf(verdict), lines, json };
  }

  const mutation = planProtectionMutation(read, verdict.differences);
  for (const entry of mutation?.left ?? []) {
    lines.push(`Left as it is: ${entry.difference.wanted}: ${entry.reason}.`);
  }
  const result: ApplyResult = mutation
    ? await deps.apply(mutation, token)
    : { kind: "nothing-to-write" };
  json.executed = result.kind === "applied";
  switch (result.kind) {
    case "plan-refused":
      lines.push(`${repo}: ${PLAN_REFUSED_PHRASE}. GitHub's answer: "${result.message}"`);
      return { exitCode: PROTECTION_EXIT_CODES["plan-refused"], lines, json };
    case "failed":
      lines.push(`Applying failed, nothing is known to have changed: ${result.reason}.`);
      return { exitCode: PROTECTION_EXIT_CODES["apply-failed"], lines, json };
    case "nothing-to-write":
      lines.push("Nothing was written.");
      return { exitCode: exitCodeOf(verdict), lines, json };
    case "applied": {
      const after = evaluateProtection(await deps.read(repo, token), profile);
      lines.push(`Written (${mutation?.kind} of the branch rule). Read again:`);
      lines.push(...describeVerdict(repo, branch, after));
      json.after = after;
      return { exitCode: exitCodeOf(after), lines, json };
    }
  }
}

// ---------------------------------------------------------------------------
// Production collaborators
// ---------------------------------------------------------------------------

function readProjectFrom(cwd: string): ReturnType<ProtectDeps["readProject"]> {
  let ownerRepo: string | null = null;
  try {
    const origin = deriveRemoteUrl(cwd);
    ownerRepo = origin ? extractOwnerRepo(origin) : null;
  } catch {
    // intentional-swallow: a directory that is not a repository simply names no project.
    ownerRepo = null;
  }
  const configPath = join(cwd, ".minsky", "config.yaml");
  if (!existsSync(configPath)) return { ownerRepo, profile: {} };
  try {
    const config = parseYaml(String(readFileSync(configPath, { encoding: "utf-8" }))) as {
      repository?: { defaultBranchProtection?: unknown };
    } | null;
    const parsed = defaultBranchProtectionConfigSchema.safeParse(
      config?.repository?.defaultBranchProtection ?? {}
    );
    return { ownerRepo, profile: parsed.success ? parsed.data : {} };
  } catch {
    // intentional-swallow: an unreadable project config declares nothing; the flags still apply.
    return { ownerRepo, profile: {} };
  }
}

function tokenFromGh(): string | null {
  try {
    const result = Bun.spawnSync({
      cmd: ["gh", "auth", "token"],
      stdout: "pipe",
      stderr: "ignore",
      timeout: 10_000,
    });
    const token = result.exitCode === 0 ? new TextDecoder().decode(result.stdout).trim() : "";
    return token || null;
  } catch {
    // intentional-swallow: no `gh` on PATH is the same as no token from it.
    return null;
  }
}

async function tokenFromConfig(): Promise<string | null> {
  try {
    // Loaded only when asked for or when nothing else gave a token: the common
    // path (gh) should not pay for loading the whole configuration.
    const { initializeConfiguration, CustomConfigFactory, getConfiguration } = await import(
      "@minsky/domain/configuration/index"
    );
    await initializeConfiguration(new CustomConfigFactory(), { workingDirectory: process.cwd() });
    return getConfiguration().github?.token?.trim() || null;
  } catch {
    // intentional-swallow: an unloadable configuration is the same as no configured token.
    return null;
  }
}

async function resolveToken(source?: TokenSource): Promise<string | null> {
  const fromEnv = (): string | null =>
    process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim() || null;
  if (source === "env") return fromEnv();
  if (source === "gh") return tokenFromGh();
  if (source === "config") return tokenFromConfig();
  return fromEnv() ?? tokenFromGh() ?? (await tokenFromConfig());
}

async function main(): Promise<void> {
  const outcome = await runProtect(process.argv.slice(2), {
    resolveToken,
    readProject: () => readProjectFrom(process.cwd()),
    read: (ownerRepo, token) => readDefaultBranchProtection(ownerRepo, token),
    apply: (mutation, token) => applyProtectionMutation(mutation, token),
  });
  const wantsJson = process.argv.includes("--json") && outcome.json;
  const text = wantsJson ? JSON.stringify(outcome.json, null, 2) : outcome.lines.join("\n");
  process.stdout.write(`${text}\n`);
  process.exit(outcome.exitCode);
}

if (import.meta.main) await main();
