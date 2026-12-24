#!/usr/bin/env bun
/**
 * Preview, and with `--execute` apply, the default-branch standard for a
 * GitHub repository (mt#6327).
 *
 *   bun scripts/protect-default-branch.ts <owner/name> [what the repository is] [--execute]
 *
 * Without a repository it takes the project that holds the current directory,
 * when its origin is on github.com. What the repository is comes from that
 * project's `.minsky/config.yaml` at the top of the checkout
 * (`repository.defaultBranchProtection`) when the named repository IS that
 * project, and from these flags, which add to it. A declaration that is there
 * and cannot be used (bad YAML, a wrong value, an unknown key) ends the run
 * with exit 2: the branch is not judged against less than the project wrote.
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
import { dirname, join } from "path";
import { parse as parseYaml } from "yaml";
import { defaultBranchProtectionConfigSchema } from "@minsky/domain/configuration/schemas/backend";
import {
  applyProtectionMutation,
  planProtectionMutation,
  readDefaultBranchProtection,
  type ApplyResult,
  type ProtectionMutation,
} from "@minsky/domain/doctor/default-branch-live";
import { isGitHubOrigin } from "@minsky/domain/doctor/default-branch-check";
import {
  PLAN_REFUSED_PHRASE,
  PROTECTION_EXIT_CODES,
  appliesToAdministrators,
  describeVerdict,
  evaluateProtection,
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

export interface ProjectRead {
  /** `owner/name` of the checkout's origin when that is on github.com, else null. */
  ownerRepo: string | null;
  /** The checkout has an origin, and it is on another host. */
  otherHost: boolean;
  profile: RepositoryProfile;
  /**
   * `read`: the project's config has a valid `repository.defaultBranchProtection`.
   * `none`: no config, or no such block. `unusable`: it is there and could not be used.
   */
  declaration: { kind: "read" } | { kind: "none" } | { kind: "unusable"; reason: string };
}

export interface ProtectDeps {
  /** The token to use, or null when none is available. Its value is never printed. */
  resolveToken: (source?: TokenSource) => Promise<string | null>;
  /** The project that holds the current directory: its repository and declared profile. */
  readProject: () => ProjectRead;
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
  const usage = (error: string): ProtectOutcome => ({
    exitCode: USAGE_EXIT_CODE,
    lines: [`${error}.`, `Usage: ${SELF} <owner/name> [--execute]`],
    json: { error },
  });
  const args = parseArgs(argv);
  if ("error" in args) return usage(args.error);
  const project = deps.readProject();
  const repo = args.repo ?? project.ownerRepo;
  if (!repo) {
    return usage(
      project.otherHost
        ? "No repository named, and the origin of the current directory is not on github.com"
        : "No repository named, and the current directory has no GitHub origin"
    );
  }
  const undetermined = (reason: string, hint = ""): ProtectOutcome => {
    const verdict: ProtectionVerdict = { kind: "undetermined", reason };
    return {
      exitCode: exitCodeOf(verdict),
      lines: [...describeVerdict(repo, null, verdict), ...(hint ? [hint] : [])],
      json: { repo, branch: null, verdict, executed: false },
    };
  };
  const isThisProject = project.ownerRepo?.toLowerCase() === repo.toLowerCase();
  if (isThisProject && project.declaration.kind === "unusable") {
    // Not judged against the flags alone: that would be a lower standard than the project wrote.
    return undetermined(
      `this project's declaration could not be used, so its standard is not known: ${project.declaration.reason}`
    );
  }
  const declaredHere = isThisProject && project.declaration.kind === "read";
  const profile = mergeProfile(declaredHere ? project.profile : {}, args.flags);

  const token = await deps.resolveToken(args.tokenSource);
  if (!token) {
    return undetermined(
      `no GitHub token${args.tokenSource ? ` from "${args.tokenSource}"` : ""}`,
      "Sign in with `gh auth login` or set GH_TOKEN."
    );
  }

  const lines = [describeProfile(profile, declaredHere)];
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
  const mutation = planProtectionMutation(read, verdict.differences);
  const left = mutation?.left ?? [];
  const writes = mutation !== null && Object.keys(mutation.input).length > 0;
  json.left = left.map((entry) => ({ wanted: entry.difference.wanted, reason: entry.reason }));
  // Said in the preview too: what `--execute` will not write is part of what it would do.
  const leftPrefix = args.execute ? "Left as it is" : "`--execute` would leave as it is";
  for (const entry of left) {
    lines.push(`${leftPrefix}: ${entry.difference.wanted}: ${entry.reason}.`);
  }
  if (!args.execute) {
    lines.push(
      writes
        ? `Preview only: nothing was changed. To apply: ${rerun} --execute`
        : "Preview only: nothing was changed, and `--execute` would write nothing here."
    );
    return { exitCode: exitCodeOf(verdict), lines, json };
  }

  const result: ApplyResult =
    mutation && writes ? await deps.apply(mutation, token) : { kind: "nothing-to-write" };
  json.executed = result.kind === "applied";
  json.apply = result;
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

/** What `readProjectFrom` needs from the machine; faked in tests. */
export interface ProjectIo {
  /** The address of the `origin` remote of the checkout that holds `dir`, or null. */
  origin: (dir: string) => string | null;
  exists: (path: string) => boolean;
  readText: (path: string) => string;
}

/** `extractOwnerRepo` does not read the `ssh://` form of an address. */
const SSH_URL_ORIGIN =
  /^ssh:\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/([^/]+)\/([^/\s]+?)(?:\.git)?\/?$/i;

function ownerRepoOf(origin: string): string | null {
  const [, owner, name] = SSH_URL_ORIGIN.exec(origin) ?? [];
  return owner && name ? `${owner}/${name}` : extractOwnerRepo(origin);
}

/** The top of the checkout that holds `dir`: the nearest directory upwards with a `.git`. */
function checkoutTop(dir: string, io: ProjectIo): string | null {
  let current = dir;
  for (;;) {
    if (io.exists(join(current, ".git"))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * The project that holds `cwd`. The declaration is looked for at the top of the
 * checkout, not in `cwd`, so a run from a subdirectory finds it. A declaration
 * that is there and cannot be used is reported as such: treating it as "declares
 * nothing" would judge the branch against a lower standard than the project wrote.
 */
export function readProjectFrom(cwd: string, io: ProjectIo): ProjectRead {
  const origin = io.origin(cwd);
  const onGitHub = origin !== null && isGitHubOrigin(origin);
  const ownerRepo = origin && onGitHub ? ownerRepoOf(origin) : null;
  const base = { ownerRepo, otherHost: origin !== null && !onGitHub };
  const top = checkoutTop(cwd, io);
  const configPath = top ? join(top, ".minsky", "config.yaml") : null;
  if (!configPath || !io.exists(configPath)) {
    return { ...base, profile: {}, declaration: { kind: "none" } };
  }
  const unusable = (reason: string): ProjectRead => ({
    ...base,
    profile: {},
    declaration: { kind: "unusable", reason },
  });
  let config: { repository?: { defaultBranchProtection?: unknown } } | null;
  try {
    config = parseYaml(io.readText(configPath));
  } catch {
    // intentional-swallow: reported to the caller as an unusable declaration, with the path.
    return unusable(`${configPath} could not be read as YAML`);
  }
  const declared = config?.repository?.defaultBranchProtection;
  if (declared === undefined || declared === null) {
    return { ...base, profile: {}, declaration: { kind: "none" } };
  }
  const parsed = defaultBranchProtectionConfigSchema.safeParse(declared);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "the block"}: ${issue.message}`)
      .join("; ");
    return unusable(`repository.defaultBranchProtection in ${configPath} is not valid (${issues})`);
  }
  return { ...base, profile: parsed.data, declaration: { kind: "read" } };
}

const PROJECT_IO: ProjectIo = {
  origin: (dir) => {
    try {
      return deriveRemoteUrl(dir) ?? null;
    } catch {
      // intentional-swallow: a directory that is not a repository simply names no project.
      return null;
    }
  },
  exists: (path) => existsSync(path),
  readText: (path) => String(readFileSync(path, { encoding: "utf-8" })),
};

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
    readProject: () => readProjectFrom(process.cwd(), PROJECT_IO),
    read: (ownerRepo, token) => readDefaultBranchProtection(ownerRepo, token),
    apply: (mutation, token) => applyProtectionMutation(mutation, token),
  });
  const wantsJson = process.argv.includes("--json") && outcome.json;
  const text = wantsJson ? JSON.stringify(outcome.json, null, 2) : outcome.lines.join("\n");
  process.stdout.write(`${text}\n`);
  process.exit(outcome.exitCode);
}

if (import.meta.main) await main();
