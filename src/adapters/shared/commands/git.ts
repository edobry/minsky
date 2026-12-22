/**
 * Shared Git Commands
 *
 * This module contains shared git command implementations that can be
 * registered in the shared command registry and exposed through
 * multiple interfaces (CLI, MCP).
 */

import { z } from "zod";
import {
  sharedCommandRegistry,
  CommandCategory,
  type CommandParameterMap,
} from "../command-registry";
// Domain git functions are lazy-imported inside execute handlers to avoid
// loading the entire domain layer at command registration time.
import { conflictsCommandParams } from "@minsky/domain/git/commands/subcommands/conflicts-subcommand";
import { log } from "@minsky/shared/logger";
import { SESSION_DESCRIPTION } from "../../../utils/option-descriptions";
import { CommonParameters, GitParameters, composeParams } from "../common-parameters";
import { execAsync, safeShellQuote } from "@minsky/shared/exec";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { ValidationError, getLoggableErrorSummary } from "@minsky/domain/errors/index";

/**
 * Parameters for the commit command
 */
const commitCommandParams = composeParams(
  {
    repo: CommonParameters.repo,
    session: CommonParameters.session,
  },
  {
    message: {
      schema: z.string().min(1),
      description: "Commit message",
      required: true,
    },
    all: {
      schema: z.boolean(),
      description: "Stage all changes including deletions",
      required: false,
      defaultValue: false,
    },
    amend: {
      schema: z.boolean(),
      description: "Amend the previous commit",
      required: false,
      defaultValue: false,
    },
    noStage: {
      schema: z.boolean(),
      description: "Skip staging changes",
      required: false,
      defaultValue: false,
    },
    files: {
      schema: z.array(z.string().min(1)),
      description:
        "Specific file paths to stage before committing. Prefer omitting this: work should happen in a session dedicated to a single task, where all dirty files belong to that task and `all: true` is the right default. Selective commits on main indicate a workflow deviation — the correct fix is usually to move the work into a session. Use this parameter only for genuine exceptions (e.g., small harness/config tweaks on main that can't reasonably be sessionized).",
      required: false,
    },
  }
) satisfies CommandParameterMap;

/**
 * Parameters for the push command
 */
const pushCommandParams = composeParams(
  {
    repo: CommonParameters.repo,
    session: CommonParameters.session,
    force: CommonParameters.force,
    debug: CommonParameters.debug,
  },
  {
    remote: GitParameters.remote,
    // mt#3177: the standalone git.push command previously awaited the
    // underlying push subprocess with NO bound at all — the exact gap the
    // mt#3177 recurrence found (a direct git_push call hung the full
    // ~1800s MCP-transport idle-timeout). Both overrides mirror
    // session.commit's commitTimeoutMs/pushTimeoutMs pattern.
    pushTimeoutMs: {
      schema: z.number().int().positive(),
      description:
        "Override the push wall-clock bound in milliseconds. Defaults to 15 minutes, sized to clear the pre-push tests on a busy machine. " +
        "On timeout the push is stopped, and the remote branch is read before the outcome is reported in `pushState`.",
      required: false,
    },
    verifyTimeoutMs: {
      schema: z.number().int().positive(),
      description:
        "Override the remote-ref verification wall-clock bound in milliseconds (only used " +
        "when the push itself times out). Defaults to 15 seconds.",
      required: false,
    },
  }
) satisfies CommandParameterMap;

/**
 * Parameters for the clone command
 */
const cloneCommandParams = composeParams(
  {
    session: CommonParameters.session,
    branch: GitParameters.branch,
  },
  {
    url: {
      schema: z.string().url(),
      description: "URL of the Git repository to clone",
      required: true,
    },
    destination: {
      schema: z.string(),
      description: "Target directory for the clone",
      required: false,
    },
  }
) satisfies CommandParameterMap;

/**
 * Parameters for the branch command
 */
const branchCommandParams = composeParams(
  {
    preview: GitParameters.preview,
    autoResolve: GitParameters.autoResolve,
  },
  {
    session: {
      schema: z.string(),
      description: SESSION_DESCRIPTION,
      required: true,
    },
    name: {
      schema: z.string(),
      description: "Name of the branch to create",
      required: true,
    },
  }
) satisfies CommandParameterMap;

/**
 * Parameters for the merge command
 */
const mergeCommandParams = composeParams(
  {
    session: CommonParameters.session,
    repo: CommonParameters.repo,
    preview: GitParameters.preview,
    autoResolve: GitParameters.autoResolve,
  },
  {
    branch: {
      schema: z.string().min(1),
      description: "Branch to merge",
      required: true,
    },
    conflictStrategy: {
      schema: z.enum(["automatic", "guided", "manual"]),
      description: "Choose conflict resolution strategy",
      required: false,
    },
  }
) satisfies CommandParameterMap;

/**
 * NEW: Parameters for the checkout command
 */
const checkoutCommandParams = composeParams(
  {
    session: CommonParameters.session,
    repo: CommonParameters.repo,
    force: CommonParameters.force,
    preview: GitParameters.preview,
  },
  {
    branch: {
      schema: z.string(),
      description: "Branch to checkout",
      required: true,
    },
    autoStash: {
      schema: z.boolean(),
      description: "Automatically stash uncommitted changes before checkout",
      required: false,
      defaultValue: false,
    },
  }
) satisfies CommandParameterMap;

/**
 * NEW: Parameters for the rebase command
 */
const rebaseCommandParams = composeParams(
  {
    session: CommonParameters.session,
    repo: CommonParameters.repo,
    preview: GitParameters.preview,
    autoResolve: GitParameters.autoResolve,
  },
  {
    baseBranch: {
      schema: z.string(),
      description: "Base branch to rebase onto",
      required: true,
    },
    conflictStrategy: {
      schema: z.enum(["automatic", "guided", "manual"]),
      description: "Choose conflict resolution strategy",
      required: false,
    },
  }
) satisfies CommandParameterMap;

/**
 * Parameters for the git log command
 */
const logCommandParams = composeParams(
  {
    repo: CommonParameters.repo,
  },
  {
    limit: {
      schema: z.number(),
      description: "Maximum number of commits to show",
      required: false,
      defaultValue: 20,
    },
    author: {
      schema: z.string(),
      description: "Filter commits by author name or email",
      required: false,
    },
    since: {
      schema: z.string(),
      description:
        "Show commits more recent than a specific date (e.g. '2024-01-01', '1 week ago')",
      required: false,
    },
    until: {
      schema: z.string(),
      description: "Show commits older than a specific date",
      required: false,
    },
    path: {
      schema: z.string(),
      description: "Filter commits that affect the specified file path",
      required: false,
    },
    grep: {
      schema: z.string(),
      description: "Filter commits by message text",
      required: false,
    },
    format: {
      schema: z.enum(["oneline", "short", "medium", "full"]),
      description: "Output format: oneline, short, medium, or full",
      required: false,
      defaultValue: "oneline",
    },
    ref: {
      schema: z.string(),
      description: "Branch, tag, or ref to start log from",
      required: false,
    },
  }
) satisfies CommandParameterMap;

/**
 * Build the argv-shaped `git log` command for the `git.log` command's
 * execute handler. Every dynamic (caller-controlled) segment is wrapped
 * with `safeShellQuote` before being joined into the shell command string
 * passed to `execAsync` — repoPath, author, since, until, grep, ref, and
 * path are all attacker/operator-controlled strings that may contain shell
 * metacharacters or embedded spaces (mt#2624 R2). Exported for direct unit
 * testing without mocking `execAsync`.
 */
export function buildGitLogArgs(params: {
  repo?: string;
  limit?: number;
  author?: string;
  since?: string;
  until?: string;
  path?: string;
  grep?: string;
  format?: "oneline" | "short" | "medium" | "full";
  ref?: string;
}): string[] {
  const repoPath = params.repo || process.cwd();
  // mt#5440: digits only, so a non-numeric limit that skipped the schema cannot
  // put caller text into the shell command. See renderGitCount.
  const limit = renderGitCount(params.limit, DEFAULT_GIT_LIMIT);
  const format = params.format ?? "oneline";

  const args: string[] = ["git", "-C", safeShellQuote(repoPath), "log"];

  // Format flag
  if (format === "oneline") {
    args.push("--oneline");
  } else {
    args.push(`--format=${format}`);
  }

  // Limit
  args.push(`-n`, limit);

  // Optional filters
  if (params.author) {
    args.push(`--author=${safeShellQuote(params.author)}`);
  }
  if (params.since) {
    args.push(`--since=${safeShellQuote(params.since)}`);
  }
  if (params.until) {
    args.push(`--until=${safeShellQuote(params.until)}`);
  }
  if (params.grep) {
    args.push(`--grep=${safeShellQuote(params.grep)}`);
  }
  if (params.ref) {
    args.push(safeShellQuote(params.ref));
  }
  if (params.path) {
    args.push("--", safeShellQuote(params.path));
  }

  return args;
}

/**
 * What a `git.log` path filter's history probe concluded (mt#4422).
 *
 * `checked: false` is deliberately NOT collapsed into `matched: false` — "I
 * could not find out" and "nothing ever touched this path" are different
 * findings, and conflating them would rebuild the very ambiguity this exists to
 * remove, one level up.
 */
export type GitLogPathVerdict =
  | { checked: false; reason: "no-path" | "probe-unavailable" }
  | { checked: true; matched: boolean; commitCount: number };

/**
 * Build the `git rev-list` probe that answers "did any commit in this
 * repository's history ever touch this pathspec?" (mt#4422).
 *
 * Pure and exported so the argv can be asserted without running git, in the
 * same spirit as {@link buildGitLogArgs}.
 */
export function buildGitPathHistoryProbeArgs(params: { repo?: string; path: string }): string[] {
  const repoPath = params.repo || process.cwd();
  return [
    "git",
    "-C",
    safeShellQuote(repoPath),
    "rev-list",
    "--all",
    "--count",
    "--",
    safeShellQuote(params.path),
  ];
}

/**
 * Precondition for `git.log`'s `path` filter: the pathspec must match something
 * in history (mt#4422).
 *
 * ## Why this exists
 *
 * `git log -- <pathspec>` exits 0 with EMPTY output when the pathspec matches
 * nothing — git does not signal it, and `git log` has no `--error-unmatch`
 * (that belongs to `git ls-files`). So a typo, a stale path, or a caller
 * passing several space-separated paths (which `safeShellQuote` turns into one
 * literal pathspec containing spaces) all produce output byte-identical to
 * "this file genuinely has no commits in the requested window".
 *
 * That ambiguity is load-bearing rather than cosmetic: `/plan-task` gate (g)
 * check 1 instructs the agent to run exactly this call to check for recent
 * merges touching a file, and reads an empty result as "no collision".
 *
 * ## Why `rev-list --all --count`, and not `ls-files --error-unmatch`
 *
 * `ls-files` answers "is this pathspec TRACKED RIGHT NOW", which is the wrong
 * question and would break a working call: a file deleted months ago is
 * untracked and still has legitimate history, so `git log` should return its
 * commits. Measured in this repo — for a file deleted by mt#4197,
 * `ls-files --error-unmatch` exits 1 while `rev-list --all --count` returns 2.
 *
 * `rev-list --all --count` is the exact discriminator, in one subprocess:
 *
 * | pathspec                        | count | should `git log` be informative? |
 * | ------------------------------- | ----- | -------------------------------- |
 * | tracked, with history           | > 0   | yes                              |
 * | deleted, with history           | > 0   | yes                              |
 * | present on disk but untracked   | 0     | no — nothing to show, ever       |
 * | never existed / typo / path list| 0     | no                               |
 *
 * ## Fail-open, deliberately
 *
 * If the probe ITSELF cannot run — not a git repository, git missing, a
 * permission error — this returns without throwing, and logs. An unusable probe
 * is not evidence about the path (mem#704), and converting a broken probe into
 * "your path is wrong" would be a worse error than the silence being fixed.
 * The probe is a precondition on the CALLER's argument, not a health check.
 *
 * ## Why this REPORTS rather than throws (deviation from the spec's ADR-004 shape)
 *
 * The spec proposed ADR-004's `validate()` phase, whose invariant is "throw on
 * any precondition failure — never return partial results". Implementing it that
 * way and then checking the CALLERS showed the classification was wrong: a
 * count of 0 is not a precondition failure, it is a legitimate query with an
 * uninformative answer, and the two cannot be told apart from the count alone.
 *
 * `/plan-task` gate (g) check 1 runs this over every file in a spec's
 * `## Scope` → `In scope` list, and for a new feature those files routinely DO
 * NOT EXIST YET. "No commit ever touched it" is then TRUE, USEFUL, and exactly
 * the answer the gate wants — no collision is possible. Throwing would break the
 * single most common legitimate use of the path filter to fix the rarer typo.
 *
 * So the result carries the discriminator instead: `pathMatched: false` tells a
 * caller that the empty output means "nothing has ever touched this path", which
 * is a different fact from "nothing touched it in your window". The caller
 * decides which one matters — the gate reads it as "no collision"; a human
 * chasing a file they believe exists reads it as a typo.
 */
export async function probeGitLogPathHistory(
  params: {
    repo?: string;
    path?: string;
  },
  /**
   * IO seam. The probe's DECISION (count 0 → reject; probe broken → allow) is
   * what the unit tests exercise, so the subprocess is injected rather than
   * reached for — `custom/no-real-fs-in-tests` is the rule that makes this the
   * right shape, and the testable-design checkpoint the reason.
   *
   * Git's OWN behaviour — that `git log --` exits 0 on an unmatched pathspec,
   * and that a deleted file still has history — is not asserted here at all: a
   * double reproducing that would be asserting a model of git rather than git
   * (ADR-036). `scripts/verify-git-log-path-precondition.ts` checks it against a
   * real repository instead.
   */
  deps: { exec?: (cmd: string) => Promise<{ stdout: string }> } = {}
): Promise<GitLogPathVerdict> {
  if (!params.path) return { checked: false, reason: "no-path" };

  const run = deps.exec ?? execAsync;
  const probe = buildGitPathHistoryProbeArgs({ repo: params.repo, path: params.path }).join(" ");

  let raw: string;
  try {
    const { stdout } = await run(probe);
    raw = stdout.trim();
  } catch (error) {
    log.debug("git.log path-history probe failed; result carries no path verdict", {
      path: params.path,
      error: getLoggableErrorSummary(error),
    });
    return { checked: false, reason: "probe-unavailable" };
  }

  const count = Number(raw);
  if (!Number.isFinite(count)) {
    // An unparseable count is the probe failing in a second way — same reasoning
    // as the catch above: do not turn it into a claim about the path.
    log.debug("git.log path-history probe returned a non-numeric count", {
      path: params.path,
      raw,
    });
    return { checked: false, reason: "probe-unavailable" };
  }

  return { checked: true, matched: count > 0, commitCount: count };
}

/**
 * Hint appended to a `git.log` result whose pathspec matched nothing in history
 * (mt#4422) — the one thing a caller cannot work out from `pathMatched` alone.
 */
export const GIT_LOG_PATH_UNMATCHED_NOTE =
  "No commit in this repository has ever touched this path, so the empty result says nothing " +
  "about the time window requested. If the file is new or not yet created, that IS the answer " +
  "(nothing can have collided with it). Otherwise check for a typo — and note that 'path' takes " +
  "ONE pathspec: a space-separated list is quoted as a single filename and can never match.";

/**
 * Parameters for the git search command
 */
const searchCommandParams = composeParams(
  {
    repo: CommonParameters.repo,
  },
  {
    pattern: {
      schema: z.string().min(1),
      description: "Search pattern",
      required: true,
    },
    type: {
      schema: z.enum(["content", "commits", "diff"]),
      description:
        "Search type: content (git grep), commits (git log -S pickaxe), or diff (git log -p with grep)",
      required: false,
      defaultValue: "content",
    },
    path: {
      schema: z.string(),
      description: "Restrict search to a specific file path or directory",
      required: false,
    },
    ref: {
      schema: z.string(),
      description: "Search at a specific ref (default HEAD for content search)",
      required: false,
    },
    limit: {
      schema: z.number(),
      description: "Maximum number of results to return",
      required: false,
      defaultValue: 20,
    },
    ignoreCase: {
      schema: z.boolean(),
      description: "Perform case-insensitive search",
      required: false,
      defaultValue: false,
    },
  }
) satisfies CommandParameterMap;

/**
 * Parameters for the git diff command
 */
const diffCommandParams = composeParams(
  {
    repo: CommonParameters.repo,
  },
  {
    from: {
      schema: z.string(),
      description: "Starting ref (commit, branch, tag). If omitted, shows unstaged changes",
      required: false,
    },
    to: {
      schema: z.string(),
      description: "Ending ref. If omitted with from, diffs from against working tree",
      required: false,
    },
    path: {
      schema: z.string(),
      description: "Restrict diff to a specific file or directory",
      required: false,
    },
    stat: {
      schema: z.boolean(),
      description: "Show diffstat summary only (--stat)",
      required: false,
      defaultValue: false,
    },
    nameOnly: {
      schema: z.boolean(),
      description: "Show only changed file names (--name-only)",
      required: false,
      defaultValue: false,
    },
  }
) satisfies CommandParameterMap;

/**
 * Parameters for the git blame command
 */
const blameCommandParams = composeParams(
  {
    repo: CommonParameters.repo,
  },
  {
    path: {
      schema: z.string().min(1),
      description: "File to blame",
      required: true,
    },
    ref: {
      schema: z.string(),
      description: "Blame at specific ref (default HEAD)",
      required: false,
    },
    startLine: {
      schema: z.number(),
      description: "Start of line range",
      required: false,
    },
    endLine: {
      schema: z.number(),
      description: "End of line range",
      required: false,
    },
  }
) satisfies CommandParameterMap;

/**
 * Revision-like parameters of each read command (mt#5440): the values git parses
 * in a position where a leading `-` makes them an option.
 */
export const GIT_LOG_REVISION_PARAMS = ["ref"] as const;
export const GIT_SEARCH_REVISION_PARAMS = ["ref"] as const;
export const GIT_DIFF_REVISION_PARAMS = ["from", "to"] as const;
export const GIT_BLAME_REVISION_PARAMS = ["ref"] as const;

/**
 * Find a revision-like parameter whose value git would parse as an OPTION
 * (mt#5440).
 *
 * Shell quoting does not help here: `'--output=x'` reaches git as exactly one
 * argument, and git still reads it as a flag. `git diff` and `git log` both
 * accept `--output=<file>`, so an option-shaped "ref" is a file write rather
 * than a typo. Git's own guidance is to make explicit which arguments are
 * which (gitcli(7)); for a revision the simplest explicit rule is that it never
 * starts with `-`. Nothing legitimate is lost: git itself refuses a branch name
 * that begins with a dash (`git check-ref-format --branch -foo` exits 128).
 *
 * Patterns and paths need no such check, because the builders below never put
 * them where git looks for options: a pattern is always the ARGUMENT of
 * `-e` / `-S` / `-G`, and a path always follows `--`.
 *
 * Pure, so the `validate()` phase and the handlers share one decision.
 */
export function findOptionLikeRevision(
  params: Record<string, unknown>,
  names: readonly string[]
): { name: string; value: string } | undefined {
  for (const name of names) {
    const value = params[name];
    if (typeof value === "string" && value.startsWith("-")) {
      return { name, value };
    }
  }
  return undefined;
}

/** The message both rejection paths report for an option-shaped revision. */
export function optionLikeRevisionMessage(hit: { name: string; value: string }): string {
  return (
    `Parameter '${hit.name}' must name a revision, and a revision cannot begin with '-': ` +
    `git would read ${JSON.stringify(hit.value)} as an option.`
  );
}

/**
 * ADR-004 `validate()` phase for the git read commands (mt#5440): reject an
 * option-shaped revision at the parameter boundary, before `execute()` runs.
 *
 * @throws {ValidationError} when a named parameter begins with `-`
 */
export function assertNoOptionLikeRevision(
  params: Record<string, unknown>,
  names: readonly string[]
): void {
  const hit = findOptionLikeRevision(params, names);
  if (hit) {
    throw new ValidationError(optionLikeRevisionMessage(hit));
  }
}

/** How many commits `git.log` and `git.search` return when no limit is given. */
export const DEFAULT_GIT_LIMIT = 20;

/**
 * Render a count (a commit limit) for the command line so that it cannot carry
 * caller text into the shell.
 *
 * The parameter schema makes this a number on the normal path. A caller that
 * reaches a builder or `execute` without the schema can pass anything, and
 * `String(value)` would then put that text into the shell command unquoted.
 *
 * - A NUMBER is rendered exactly as before this function existed, with
 *   `String(value)`. That is every value the schema accepts, so nothing a
 *   schema-valid call does has changed: an explicit `0` is still `-n 0` (no
 *   commits), and a negative or fractional limit still reaches git as written.
 *   The text of a number holds only digits, `.`, `-`, `+`, `e`, or the words
 *   `NaN` and `Infinity`, none of which the shell interprets.
 * - A string made of digits alone is accepted as that number.
 * - Anything else (other text, `null`, an object) becomes the fallback.
 *
 * Only an OMITTED limit is meant to select the default, so callers pass
 * `undefined` through here too and get the fallback.
 *
 * Pure and exported so that is asserted directly (mt#5440).
 */
export function renderGitCount(value: unknown, fallback: number): string {
  if (typeof value === "number") return String(value);
  if (typeof value === "string" && /^[0-9]+$/.test(value)) {
    const numeric = Number(value);
    if (Number.isSafeInteger(numeric)) return String(numeric);
  }
  return String(fallback);
}

/**
 * True when a failed `git grep` means "no match", which `git.search` reports as
 * an empty success instead of an error.
 *
 * `git grep` exits 1 when nothing matched, and `execAsync` rejects with that
 * status as a numeric `code`. Only the `content` search runs `git grep`; the
 * `commits` and `diff` searches run `git log`, which exits 0 with no output
 * when nothing matched, so an exit status of 1 there is a real failure.
 *
 * This replaces a check for the text "exit code 1" in the error message. The
 * exec layer never writes that text, so a content search with no match was
 * reported as a failure.
 *
 * Pure and exported so it is asserted without running git (mt#5440).
 */
export function isGitGrepNoMatch(
  error: unknown,
  searchType: "content" | "commits" | "diff" | undefined
): boolean {
  if ((searchType ?? "content") !== "content") return false;
  return (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    (error as { code: unknown }).code === 1
  );
}

/**
 * The repository a git read command runs in: the caller's `repo`, or the
 * process working directory. Resolved by the HANDLERS and passed in, so the
 * argument builders stay pure (same input, same output).
 */
function resolveGitRepoPath(repo: unknown): string {
  return typeof repo === "string" && repo.length > 0 ? repo : process.cwd();
}

/**
 * Build the command for `git.search` (mt#5440). Every caller-controlled value
 * is wrapped with `safeShellQuote` unconditionally, in the same way as
 * {@link buildGitLogArgs}: the joined string is run through a shell, so an
 * unquoted pattern, ref, path or repo is interpreted by that shell.
 *
 * The pattern is never a bare argument. For `content` it is the argument of
 * `-e`; for `commits` and `diff` it is attached to `-S` / `-G`. Either way git
 * cannot read a pattern that begins with `-` as a flag.
 *
 * Pure and exported so the quoting is asserted without running git.
 */
export function buildGitSearchArgs(params: {
  /** The repository to search. Required: the builder reads no ambient state. */
  repo: string;
  pattern: string;
  type?: "content" | "commits" | "diff";
  path?: string;
  ref?: string;
  limit?: number;
  ignoreCase?: boolean;
}): string[] {
  const type = params.type ?? "content";
  const limit = renderGitCount(params.limit, DEFAULT_GIT_LIMIT);
  const ignoreCase = params.ignoreCase ?? false;
  const pattern = safeShellQuote(params.pattern);

  const args: string[] = ["git", "-C", safeShellQuote(params.repo)];

  if (type === "content") {
    args.push("grep");
    if (ignoreCase) args.push("-i");
    args.push("-n", "-e", pattern);
  } else if (type === "commits") {
    // Pickaxe search: find commits that added/removed the pattern
    args.push("log", "-n", limit, "--oneline");
    if (ignoreCase) args.push("-i");
    args.push(`-S${pattern}`);
  } else {
    // type === "diff": search in diffs
    args.push("log", "-n", limit, "--oneline", "-p");
    if (ignoreCase) args.push("-i");
    args.push(`-G${pattern}`);
  }

  if (params.ref) args.push(safeShellQuote(params.ref));
  if (params.path) args.push("--", safeShellQuote(params.path));

  return args;
}

/**
 * Build the command for `git.diff` (mt#5440). Same quoting contract as
 * {@link buildGitSearchArgs}. A `from..to` range is quoted as ONE token, so a
 * metacharacter in either end cannot split it.
 */
export function buildGitDiffArgs(params: {
  /** The repository to diff. Required: the builder reads no ambient state. */
  repo: string;
  from?: string;
  to?: string;
  path?: string;
  stat?: boolean;
  nameOnly?: boolean;
}): string[] {
  const args: string[] = ["git", "-C", safeShellQuote(params.repo), "diff"];

  // Output format flags
  if (params.stat) {
    args.push("--stat");
  } else if (params.nameOnly) {
    args.push("--name-only");
  }

  // Ref range
  if (params.from && params.to) {
    args.push(safeShellQuote(`${params.from}..${params.to}`));
  } else if (params.from) {
    args.push(safeShellQuote(params.from));
  }
  // No from/to: show unstaged changes (plain `git diff`)

  // Path restriction
  if (params.path) {
    args.push("--", safeShellQuote(params.path));
  }

  return args;
}

/**
 * Build the command for `git.blame` (mt#5440). Same quoting contract as
 * {@link buildGitSearchArgs}.
 */
export function buildGitBlameArgs(params: {
  /** The repository to blame in. Required: the builder reads no ambient state. */
  repo: string;
  path: string;
  ref?: string;
  startLine?: number;
  endLine?: number;
}): string[] {
  const args: string[] = ["git", "-C", safeShellQuote(params.repo), "blame"];

  // Line range. Number() keeps a non-numeric value that slipped past the schema
  // from reaching the shell as text: it becomes NaN, which git rejects.
  if (params.startLine !== undefined && params.endLine !== undefined) {
    args.push("-L", `${Number(params.startLine)},${Number(params.endLine)}`);
  } else if (params.startLine !== undefined) {
    args.push("-L", `${Number(params.startLine)},${Number(params.startLine)}`);
  }

  // Ref (must come before -- path)
  if (params.ref) {
    args.push(safeShellQuote(params.ref));
  }

  // Always use -- to separate path from ref
  args.push("--", safeShellQuote(params.path));

  return args;
}

/**
 * Shared param for opting into confirm-gated index.lock auto-repair. Added
 * to every git_* main-workspace op that can hit a lock-blocked exec (mt#2820).
 */
const repairLockParam = {
  repairLock: {
    schema: z.boolean(),
    description:
      "When true, a blocked `.git/index.lock` is auto-repaired (removed ONLY when provably " +
      "stale: no live owning process AND age above the staleness threshold) and the operation " +
      "retried once. When false/omitted, a lock-blocked error is enriched with diagnostics " +
      "(age, owning-process liveness) instead of the raw git fatal — use `git.repair_lock` to " +
      "inspect or repair independently.",
    required: false,
    defaultValue: false,
  },
};

/**
 * Parameters for the git pull command
 */
const pullCommandParams = composeParams(
  {
    repo: CommonParameters.repo,
    session: CommonParameters.session,
  },
  {
    remote: {
      schema: z.string(),
      description: "Remote name (default: origin)",
      required: false,
      defaultValue: "origin",
    },
    branch: {
      schema: z.string(),
      description: "Branch to pull (default: main)",
      required: false,
      defaultValue: "main",
    },
    ...repairLockParam,
  }
) satisfies CommandParameterMap;

/**
 * Parameters for the git status command
 */
const statusCommandParams = composeParams(
  {
    repo: CommonParameters.repo,
    session: CommonParameters.session,
  },
  { ...repairLockParam }
) satisfies CommandParameterMap;

/**
 * Parameters for the git stash command
 */
const stashCommandParams = composeParams(
  {
    repo: CommonParameters.repo,
    session: CommonParameters.session,
  },
  {
    message: {
      schema: z.string(),
      description: "Optional message for the stash entry",
      required: false,
    },
    paths: {
      schema: z.array(z.string().min(1)),
      description: "Optional list of paths to stash selectively",
      required: false,
    },
    ...repairLockParam,
  }
) satisfies CommandParameterMap;

/**
 * Parameters for the git stash_pop command
 */
const stashPopCommandParams = composeParams(
  {
    repo: CommonParameters.repo,
    session: CommonParameters.session,
  },
  {
    ref: {
      schema: z.string(),
      description: "Specific stash ref to pop (e.g. stash@{1}). Defaults to most recent.",
      required: false,
    },
    ...repairLockParam,
  }
) satisfies CommandParameterMap;

/**
 * Parameters for the git stash_list command
 */
const stashListCommandParams = composeParams(
  {
    repo: CommonParameters.repo,
    session: CommonParameters.session,
  },
  {}
) satisfies CommandParameterMap;

/**
 * Parameters for the git stash_drop command
 */
const stashDropCommandParams = composeParams(
  {
    repo: CommonParameters.repo,
    session: CommonParameters.session,
  },
  {
    ref: {
      schema: z.string().min(1),
      description: "Stash ref to drop (required). E.g. stash@{0}.",
      required: true,
    },
    confirmDrop: {
      schema: z.literal(true),
      description:
        "Must be set to `true` to confirm this destructive operation. The stash entry cannot be recovered once dropped.",
      required: true,
    },
  }
) satisfies CommandParameterMap;

/**
 * Parameters for the git restore command
 */
const restoreCommandParams = composeParams(
  {
    repo: CommonParameters.repo,
    session: CommonParameters.session,
  },
  {
    paths: {
      schema: z.array(z.string().min(1)).min(1),
      description:
        "Paths to restore (discard unstaged working-tree changes). At least one required.",
      required: true,
    },
    ...repairLockParam,
  }
) satisfies CommandParameterMap;

/**
 * Parameters for the git reset command
 */
const resetCommandParams = composeParams(
  {
    repo: CommonParameters.repo,
    session: CommonParameters.session,
  },
  {
    mode: {
      schema: z.enum(["soft", "mixed", "hard"]),
      description:
        "Reset mode: soft (HEAD only), mixed (HEAD + index), hard (HEAD + index + working tree, DESTRUCTIVE).",
      required: true,
    },
    target: {
      schema: z.string(),
      description: "Target ref to reset to (default: HEAD).",
      required: false,
    },
    confirmHard: {
      schema: z.literal(true).optional(),
      description:
        "Required when mode is 'hard'. Must be set to `true` to confirm the destructive working-tree reset.",
      required: false,
    },
    ...repairLockParam,
  }
) satisfies CommandParameterMap;

/**
 * Parameters for the git repair_lock command (mt#2820)
 */
const repairLockCommandParams = composeParams(
  {
    repo: CommonParameters.repo,
    session: CommonParameters.session,
  },
  {
    confirm: {
      schema: z.literal(true).optional(),
      description:
        "Set to true to attempt removal. The lock is ONLY removed when provably stale (no " +
        "live owning process AND age above the staleness threshold); otherwise the call throws " +
        "describing why (busy, or ambiguous — present but not yet stale-eligible). Omit to just " +
        "inspect the lock's diagnostic without mutating anything.",
      required: false,
    },
    staleThresholdMs: {
      schema: z.number().int().positive(),
      description:
        "Override the default 10-minute staleness threshold (LOCK_STALE_THRESHOLD_MS) for " +
        "this call. Use when an environment's legitimate git_* operations routinely run longer " +
        "or shorter than the incident-grounded default.",
      required: false,
    },
  }
) satisfies CommandParameterMap;

/**
 * Parameters for the git repair_refs command (mt#2820)
 */
const repairRefsCommandParams = composeParams(
  {
    repo: CommonParameters.repo,
    session: CommonParameters.session,
  },
  {
    ref: {
      schema: z.string().min(1),
      description:
        "Specific ref to check/repair (e.g. refs/remotes/origin/task/mt-2304). Omit to scan " +
        "all refs under refPrefix (read-only scan, no repair possible without a specific ref).",
      required: false,
    },
    refPrefix: {
      schema: z.string(),
      description: "Ref prefix to scan when `ref` is omitted (default refs/remotes/origin).",
      required: false,
      defaultValue: "refs/remotes/origin",
    },
    confirm: {
      schema: z.literal(true).optional(),
      description:
        "Set to true, together with `ref`, to delete the confirmed-bad ref and re-fetch. " +
        "Refuses (throws) if the ref turns out to be healthy — never deletes a ref that isn't " +
        "actually corrupt.",
      required: false,
    },
    remote: {
      schema: z.string(),
      description: "Remote to re-fetch from after deleting the bad ref (default origin).",
      required: false,
      defaultValue: "origin",
    },
  }
) satisfies CommandParameterMap;

/**
 * Parameters for the git stats command (churn-by-path analytics, mt#2624)
 */
const statsCommandParams = composeParams(
  {
    repo: CommonParameters.repo,
    session: CommonParameters.session,
  },
  {
    since: {
      schema: z.string(),
      description:
        "Show commits more recent than a specific date (e.g. '2024-01-01', '1 week ago')",
      required: false,
    },
    until: {
      schema: z.string(),
      description: "Show commits older than a specific date",
      required: false,
    },
    path: {
      schema: z.string(),
      description: "Restrict the query to commits touching this path (file or directory)",
      required: false,
    },
    author: {
      schema: z.string(),
      description: "Filter commits by author name or email",
      required: false,
    },
    nameOnly: {
      schema: z.boolean(),
      description:
        "List distinct paths touched in the window without computing insertion/deletion counts (lighter-weight than the default churn aggregation)",
      required: false,
      defaultValue: false,
    },
    limit: {
      schema: z.number(),
      description:
        "Cap the number of files returned, sorted by total churn (insertions + deletions) descending",
      required: false,
    },
  }
) satisfies CommandParameterMap;

/**
 * Helper to resolve session to repo path at the adapter boundary.
 * Uses the container's sessionProvider if available.
 */
async function resolveSessionToRepo(
  session: string | undefined,
  repo: string | undefined,
  container?: AppContainerInterface
): Promise<string | undefined> {
  if (session && !repo && container?.has("sessionProvider")) {
    const sessionProvider = container.get("sessionProvider");
    return await sessionProvider.getSessionWorkdir(session);
  }
  return repo;
}

/**
 * Register the git commands in the shared command registry
 */
export function registerGitCommands(container?: AppContainerInterface): void {
  // Register git commit command
  sharedCommandRegistry.registerCommand({
    id: "git.commit",
    category: CommandCategory.GIT,
    name: "commit",
    description: "Commit changes to the repository",
    parameters: commitCommandParams,
    execute: async (params, context) => {
      log.debug("Executing git.commit command", { params });
      const { commitChangesFromParams } = await import("@minsky/domain/git");

      const repo = await resolveSessionToRepo(params.session, params.repo, container);

      const result = await commitChangesFromParams({
        message: params.message,
        all: params.all,
        amend: params.amend,
        noStage: params.noStage,
        files: params.files,
        repo,
      });

      return {
        success: true,
        commitHash: result.commitHash,
        message: result.message,
      };
    },
  });

  // Register git push command
  sharedCommandRegistry.registerCommand({
    id: "git.push",
    category: CommandCategory.GIT,
    name: "push",
    // mt#3924: drift-gated — publishes to a shared remote, which no local undo reaches.
    mutating: true,
    description: "Push changes to the remote repository",
    parameters: pushCommandParams,
    execute: async (params, context) => {
      log.debug("Executing git.push command", { params });
      // mt#3177: bounded + remote-ref-confirming, replacing the previously
      // unbounded pushFromParams call — see pushWithConfirmation's doc
      // comment in push-operations.ts for the root-cause context (a direct
      // git_push call hanging the full ~1800s MCP-transport idle-timeout
      // while the underlying push had already landed server-side).
      const { pushFromParamsWithConfirmation } = await import("@minsky/domain/git");

      const repo = await resolveSessionToRepo(params.session, params.repo, container);

      const result = await pushFromParamsWithConfirmation(
        {
          repo,
          remote: params.remote,
          force: params.force,
          debug: params.debug,
        },
        {
          pushTimeoutMs: params.pushTimeoutMs as number | undefined,
          verifyTimeoutMs: params.verifyTimeoutMs as number | undefined,
          callSignal: context.callSignal,
        }
      );

      return {
        // mt#3177: `success` now reflects the CONFIRMED outcome — true on a
        // direct success or a remote-check confirmation, false when the push
        // is genuinely unconfirmed. A caller checking only `success`/`pushed`
        // (the pre-existing contract) never sees a false positive; callers
        // that want the full diagnostic detail can read the fields below.
        success: result.pushed,
        workdir: result.workdir,
        pushed: result.pushed,
        pushState: result.pushState,
        ...(result.pushDetail !== undefined ? { pushDetail: result.pushDetail } : {}),
        ...(result.runningPush !== undefined ? { runningPush: result.runningPush } : {}),
        ...(result.pushError !== undefined ? { pushError: result.pushError } : {}),
        ...(result.pushTimedOut ? { pushTimedOut: true } : {}),
        ...(result.pushConfirmedVia ? { pushConfirmedVia: result.pushConfirmedVia } : {}),
        ...(result.pushUnconfirmed ? { pushUnconfirmed: true } : {}),
      };
    },
  });

  // Register git clone command
  sharedCommandRegistry.registerCommand({
    id: "git.clone",
    category: CommandCategory.GIT,
    name: "clone",
    description: "Clone a Git repository",
    parameters: cloneCommandParams,
    execute: async (params, context) => {
      log.debug("Executing git.clone command", { params });
      const { cloneFromParams } = await import("@minsky/domain/git");

      const result = await cloneFromParams({
        url: params.url,
        workdir: params.destination || ".",
        session: params.session,
        branch: params.branch,
      });

      return {
        success: true,
        workdir: result.workdir,
        session: result.session,
      };
    },
  });

  // Register git branch command
  sharedCommandRegistry.registerCommand({
    id: "git.branch",
    category: CommandCategory.GIT,
    name: "branch",
    description: "Create a new branch",
    parameters: branchCommandParams,
    execute: async (params, context) => {
      log.debug("Executing git.branch command", { params });
      const { branchFromParams } = await import("@minsky/domain/git");

      const result = await branchFromParams({
        session: params.session,
        name: params.name,
      });

      return {
        success: true,
        workdir: result.workdir,
        branch: result.branch,
      };
    },
  });

  // Register git merge command
  sharedCommandRegistry.registerCommand({
    id: "git.merge",
    category: CommandCategory.GIT,
    name: "merge",
    description: "Merge a branch with conflict detection",
    parameters: mergeCommandParams,
    execute: async (params, context) => {
      log.debug("Executing git.merge command", { params });
      const { mergeFromParams } = await import("@minsky/domain/git");

      const repo = await resolveSessionToRepo(params.session, params.repo, container);

      const result = await mergeFromParams({
        sourceBranch: params.branch,
        repo,
        preview: params.preview,
        autoResolve: params.autoResolve,
        conflictStrategy: params.conflictStrategy,
      });

      return {
        success: result.merged,
        workdir: result.workdir,
        message: result.conflicts
          ? result.conflictDetails || "Merge completed with conflicts"
          : "Merge completed successfully",
      };
    },
  });

  // Register git checkout command
  sharedCommandRegistry.registerCommand({
    id: "git.checkout",
    category: CommandCategory.GIT,
    name: "checkout",
    description: "Checkout a branch with conflict detection",
    parameters: checkoutCommandParams,
    execute: async (params, context) => {
      log.debug("Executing git.checkout command", { params });
      const { checkoutFromParams } = await import("@minsky/domain/git");

      const repo = await resolveSessionToRepo(params.session, params.repo, container);

      const result = await checkoutFromParams({
        branch: params.branch,
        repo,
        preview: params.preview,
        autoResolve: params.autoStash,
      });

      return {
        success: result.switched,
        workdir: result.workdir,
        message: result.conflicts
          ? result.conflictDetails || "Checkout completed with warnings"
          : "Checkout completed successfully",
      };
    },
  });

  // Register git rebase command
  sharedCommandRegistry.registerCommand({
    id: "git.rebase",
    category: CommandCategory.GIT,
    name: "rebase",
    description: "Rebase with conflict detection",
    parameters: rebaseCommandParams,
    execute: async (params, context) => {
      log.debug("Executing git.rebase command", { params });
      const { rebaseFromParams } = await import("@minsky/domain/git");

      const repo = await resolveSessionToRepo(params.session, params.repo, container);

      const result = await rebaseFromParams({
        baseBranch: params.baseBranch,
        repo,
        preview: params.preview,
        autoResolve: params.autoResolve,
        conflictStrategy: params.conflictStrategy,
      });

      return {
        success: result.rebased,
        workdir: result.workdir,
        message: result.conflicts
          ? result.conflictDetails || "Rebase completed with conflicts"
          : "Rebase completed successfully",
      };
    },
  });

  // Register git conflicts command
  sharedCommandRegistry.registerCommand({
    id: "git.conflicts",
    category: CommandCategory.GIT,
    name: "conflicts",
    description: "Detect and report merge conflicts in structured format",
    parameters: conflictsCommandParams,
    execute: async (params, context) => {
      log.debug("Executing git.conflicts command", { params });
      const { conflictsFromParams } = await import(
        "@minsky/domain/git/commands/subcommands/conflicts-subcommand"
      );

      const result = await conflictsFromParams({
        format: params.format,
        context: params.context,
        files: params.files,
      });

      if (!result.success) {
        throw new Error(result.error || "Failed to scan for conflicts");
      }

      return {
        success: true,
        data: result.data,
      };
    },
  });

  // Register git log command
  sharedCommandRegistry.registerCommand({
    id: "git.log",
    category: CommandCategory.GIT,
    name: "log",
    description: "View commit history with optional filtering",
    parameters: logCommandParams,
    validate: async (params) => {
      assertNoOptionLikeRevision(params, GIT_LOG_REVISION_PARAMS);
    },
    execute: async (params, _context) => {
      log.debug("Executing git.log command", { params });

      // mt#5440: `validate` above is the rejection at the parameter boundary.
      // This repeats the same decision for a caller that reaches `execute`
      // without the framework's validate phase, where an option-shaped ref
      // would otherwise go straight to git. It reports; it does not throw.
      const optionLike = findOptionLikeRevision(params, GIT_LOG_REVISION_PARAMS);
      if (optionLike) {
        return { success: false, error: optionLikeRevisionMessage(optionLike) };
      }

      const args = buildGitLogArgs(params);

      try {
        const { stdout } = await execAsync(args.join(" "));

        // mt#4422: an empty `output` used to be ambiguous — "no commits in your
        // window" and "this pathspec matches nothing, ever" are byte-identical,
        // and `/plan-task` gate (g) reads the second as the first ("no
        // collision"). The verdict disambiguates them. Only runs when a `path`
        // was supplied, so the common call spawns no extra process.
        const verdict = await probeGitLogPathHistory(params);

        return {
          success: true,
          output: stdout.trim(),
          ...(verdict.checked
            ? {
                pathMatched: verdict.matched,
                pathCommitCount: verdict.commitCount,
                ...(verdict.matched ? {} : { pathNote: GIT_LOG_PATH_UNMATCHED_NOTE }),
              }
            : {}),
        };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });

  // Register git search command
  sharedCommandRegistry.registerCommand({
    id: "git.search",
    category: CommandCategory.GIT,
    name: "search",
    description: "Search repository content, commits, or diffs",
    parameters: searchCommandParams,
    validate: async (params) => {
      assertNoOptionLikeRevision(params, GIT_SEARCH_REVISION_PARAMS);
    },
    execute: async (params, _context) => {
      log.debug("Executing git.search command", { params });

      // mt#5440: see the same check in git.log for why this is repeated here.
      const optionLike = findOptionLikeRevision(params, GIT_SEARCH_REVISION_PARAMS);
      if (optionLike) {
        return { success: false, error: optionLikeRevisionMessage(optionLike) };
      }

      try {
        const command = buildGitSearchArgs({
          ...params,
          repo: resolveGitRepoPath(params.repo),
        }).join(" ");

        const { stdout } = await execAsync(command);
        return {
          success: true,
          output: stdout.trim(),
        };
      } catch (error) {
        // git grep exits 1 when nothing matched: an empty success, not an error.
        if (isGitGrepNoMatch(error, params.type)) {
          return { success: true, output: "" };
        }
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });

  // Register git diff command
  sharedCommandRegistry.registerCommand({
    id: "git.diff",
    category: CommandCategory.GIT,
    name: "diff",
    description: "Show diff between refs, or unstaged changes",
    parameters: diffCommandParams,
    validate: async (params) => {
      assertNoOptionLikeRevision(params, GIT_DIFF_REVISION_PARAMS);
    },
    execute: async (params, _context) => {
      log.debug("Executing git.diff command", { params });

      // mt#5440: see the same check in git.log for why this is repeated here.
      const optionLike = findOptionLikeRevision(params, GIT_DIFF_REVISION_PARAMS);
      if (optionLike) {
        return { success: false, error: optionLikeRevisionMessage(optionLike) };
      }

      const args = buildGitDiffArgs({ ...params, repo: resolveGitRepoPath(params.repo) });

      try {
        const { stdout } = await execAsync(args.join(" "));
        return {
          success: true,
          output: stdout.trim(),
        };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });

  // Register git blame command
  sharedCommandRegistry.registerCommand({
    id: "git.blame",
    category: CommandCategory.GIT,
    name: "blame",
    description: "Show what revision and author last modified each line of a file",
    parameters: blameCommandParams,
    validate: async (params) => {
      assertNoOptionLikeRevision(params, GIT_BLAME_REVISION_PARAMS);
    },
    execute: async (params, _context) => {
      log.debug("Executing git.blame command", { params });

      // mt#5440: see the same check in git.log for why this is repeated here.
      const optionLike = findOptionLikeRevision(params, GIT_BLAME_REVISION_PARAMS);
      if (optionLike) {
        return { success: false, error: optionLikeRevisionMessage(optionLike) };
      }

      const args = buildGitBlameArgs({ ...params, repo: resolveGitRepoPath(params.repo) });

      try {
        const { stdout } = await execAsync(args.join(" "));
        return {
          success: true,
          output: stdout.trim(),
        };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });

  // Register git pull command (--ff-only, conflict-aware)
  sharedCommandRegistry.registerCommand({
    id: "git.pull",
    category: CommandCategory.GIT,
    name: "pull",
    description:
      "Pull latest changes from remote using --ff-only. Returns structured error naming conflicting files when local changes block the merge.",
    parameters: pullCommandParams,
    execute: async (params, context) => {
      log.debug("Executing git.pull command", { params });
      const { pullFromParams } = await import("@minsky/domain/git");

      const repo = await resolveSessionToRepo(params.session, params.repo, container);

      const result = await pullFromParams({
        repo,
        remote: params.remote,
        branch: params.branch,
        repairLock: params.repairLock,
      });

      return {
        success: true,
        workdir: result.workdir,
        alreadyUpToDate: result.alreadyUpToDate,
      };
    },
  });

  // Register git status command
  sharedCommandRegistry.registerCommand({
    id: "git.status",
    category: CommandCategory.GIT,
    name: "status",
    description:
      "Get structured working-tree status (branch, ahead/behind, staged/unstaged/untracked/conflicted files).",
    parameters: statusCommandParams,
    execute: async (params, context) => {
      log.debug("Executing git.status command", { params });
      const { statusFromParams } = await import("@minsky/domain/git");

      const repo = await resolveSessionToRepo(params.session, params.repo, container);

      const result = await statusFromParams({ repo, repairLock: params.repairLock });

      return {
        success: true,
        workdir: result.workdir,
        branch: result.branch,
        // mt#3164: passed through as-is, including null. Do NOT default these
        // to 0 — null means "no upstream configured", and collapsing it to 0
        // is exactly the ambiguity that made a never-pushed branch read as
        // in-sync.
        upstream: result.upstream,
        ahead: result.ahead,
        behind: result.behind,
        staged: result.staged,
        unstaged: result.unstaged,
        untracked: result.untracked,
        conflicted: result.conflicted,
      };
    },
  });

  // Register git stash command
  sharedCommandRegistry.registerCommand({
    id: "git.stash",
    category: CommandCategory.GIT,
    name: "stash",
    description: "Stash working-tree changes. Returns stashRef or null when nothing to stash.",
    parameters: stashCommandParams,
    execute: async (params, context) => {
      log.debug("Executing git.stash command", { params });
      const { stashFromParams } = await import("@minsky/domain/git");

      const repo = await resolveSessionToRepo(params.session, params.repo, container);

      const result = await stashFromParams({
        repo,
        message: params.message,
        paths: params.paths,
        repairLock: params.repairLock,
      });

      return {
        success: true,
        workdir: result.workdir,
        stashRef: result.stashRef,
        stashed: result.stashed,
      };
    },
  });

  // Register git stash_pop command
  sharedCommandRegistry.registerCommand({
    id: "git.stash_pop",
    category: CommandCategory.GIT,
    name: "stash_pop",
    description: "Pop (apply + drop) a stash entry. Returns any conflict paths.",
    parameters: stashPopCommandParams,
    execute: async (params, context) => {
      log.debug("Executing git.stash_pop command", { params });
      const { stashPopFromParams } = await import("@minsky/domain/git");

      const repo = await resolveSessionToRepo(params.session, params.repo, container);

      const result = await stashPopFromParams({
        repo,
        ref: params.ref,
        repairLock: params.repairLock,
      });

      return {
        success: true,
        workdir: result.workdir,
        popped: result.popped,
        conflicts: result.conflicts,
      };
    },
  });

  // Register git stash_list command
  sharedCommandRegistry.registerCommand({
    id: "git.stash_list",
    category: CommandCategory.GIT,
    name: "stash_list",
    description:
      "List all stash entries with structured metadata (ref, message, branch, timestamp).",
    parameters: stashListCommandParams,
    execute: async (params, context) => {
      log.debug("Executing git.stash_list command", { params });
      const { stashListFromParams } = await import("@minsky/domain/git");

      const repo = await resolveSessionToRepo(params.session, params.repo, container);

      const result = await stashListFromParams({ repo });

      return {
        success: true,
        workdir: result.workdir,
        stashes: result.stashes,
      };
    },
  });

  // Register git stash_drop command
  sharedCommandRegistry.registerCommand({
    id: "git.stash_drop",
    category: CommandCategory.GIT,
    name: "stash_drop",
    // mt#3924: drift-gated — discards a stash entry irreversibly.
    mutating: true,
    description:
      "Drop a specific stash entry. Requires confirmDrop: true (irreversible destructive operation).",
    parameters: stashDropCommandParams,
    execute: async (params, context) => {
      log.debug("Executing git.stash_drop command", { params });
      const { stashDropFromParams } = await import("@minsky/domain/git");

      const repo = await resolveSessionToRepo(params.session, params.repo, container);

      const result = await stashDropFromParams({
        repo,
        ref: params.ref,
        confirmDrop: params.confirmDrop,
      });

      return {
        success: true,
        workdir: result.workdir,
        dropped: result.dropped,
      };
    },
  });

  // Register git restore command
  sharedCommandRegistry.registerCommand({
    id: "git.restore",
    category: CommandCategory.GIT,
    name: "restore",
    // mt#3924: drift-gated — discards uncommitted working-tree changes.
    mutating: true,
    description:
      "Discard unstaged working-tree changes for specific paths (git restore). Less destructive than reset --hard.",
    parameters: restoreCommandParams,
    execute: async (params, context) => {
      log.debug("Executing git.restore command", { params });
      const { restoreFromParams } = await import("@minsky/domain/git");

      const repo = await resolveSessionToRepo(params.session, params.repo, container);

      const result = await restoreFromParams({
        repo,
        paths: params.paths,
        repairLock: params.repairLock,
      });

      return {
        success: true,
        workdir: result.workdir,
        restored: result.restored,
      };
    },
  });

  // Register git reset command
  sharedCommandRegistry.registerCommand({
    id: "git.reset",
    category: CommandCategory.GIT,
    name: "reset",
    // mt#3924: drift-gated — mode=hard discards commits and working-tree state.
    mutating: true,
    description:
      "Run git reset with explicit mode (soft/mixed/hard). mode=hard requires confirmHard: true.",
    parameters: resetCommandParams,
    execute: async (params, context) => {
      log.debug("Executing git.reset command", { params });
      const { resetFromParams } = await import("@minsky/domain/git");

      const repo = await resolveSessionToRepo(params.session, params.repo, container);

      const result = await resetFromParams({
        repo,
        mode: params.mode,
        target: params.target,
        confirmHard: params.confirmHard,
        repairLock: params.repairLock,
      });

      return {
        success: true,
        workdir: result.workdir,
        reset: result.reset,
        mode: result.mode,
        target: result.target,
      };
    },
  });

  // Register git stats command (churn-by-path analytics, mt#2624)
  sharedCommandRegistry.registerCommand({
    id: "git.stats",
    category: CommandCategory.GIT,
    name: "stats",
    description:
      "Compute per-path churn (commit count + insertions/deletions) over a window via " +
      "`git log --numstat` — the sanctioned path for repo-analytics queries the " +
      "block-git-gh-cli hook denies on Bash. Set nameOnly to list touched paths without " +
      "computing insertion/deletion counts.",
    parameters: statsCommandParams,
    execute: async (params, context) => {
      log.debug("Executing git.stats command", { params });
      const { gitStatsFromParams } = await import("@minsky/domain/git");

      const repo = await resolveSessionToRepo(params.session, params.repo, container);

      const result = await gitStatsFromParams({
        repo,
        since: params.since,
        until: params.until,
        path: params.path,
        author: params.author,
        nameOnly: params.nameOnly,
        limit: params.limit,
      });

      return {
        success: true,
        workdir: result.workdir,
        since: result.since,
        until: result.until,
        path: result.path,
        nameOnly: result.nameOnly,
        totalCommits: result.totalCommits,
        files: result.files,
      };
    },
  });

  // Register git repair_lock command (mt#2820)
  sharedCommandRegistry.registerCommand({
    id: "git.repair_lock",
    category: CommandCategory.GIT,
    name: "repair_lock",
    description:
      "Inspect (and, with confirm: true, repair) a .git/index.lock. Reports age, size, and " +
      "owning-process liveness. Only removes the lock when provably stale (no live process AND " +
      "age above the staleness threshold) — a lock held by a live process is reported busy and " +
      "never removed.",
    parameters: repairLockCommandParams,
    execute: async (params, context) => {
      log.debug("Executing git.repair_lock command", { params });
      const { repairGitLockFromParams } = await import("@minsky/domain/git");

      const repo = await resolveSessionToRepo(params.session, params.repo, container);

      const result = await repairGitLockFromParams({
        repo,
        confirm: params.confirm,
        staleThresholdMs: params.staleThresholdMs,
      });

      return {
        success: true,
        ...result,
      };
    },
  });

  // Register git repair_refs command (mt#2820)
  sharedCommandRegistry.registerCommand({
    id: "git.repair_refs",
    category: CommandCategory.GIT,
    name: "repair_refs",
    description:
      "Identify a corrupt/stale remote-tracking ref (e.g. `fatal: bad object " +
      "refs/remotes/origin/...`). Without `ref`, scans all refs under refPrefix (read-only). " +
      "With `ref` + confirm: true, deletes the confirmed-bad ref (`git update-ref -d`) and " +
      "re-fetches — refuses to delete a ref that turns out to be healthy.",
    parameters: repairRefsCommandParams,
    execute: async (params, context) => {
      log.debug("Executing git.repair_refs command", { params });

      const repo = await resolveSessionToRepo(params.session, params.repo, container);

      if (!params.ref) {
        const { scanGitRefsFromParams } = await import("@minsky/domain/git");
        const { results } = await scanGitRefsFromParams({ repo, refPrefix: params.refPrefix });
        return {
          success: true,
          scanned: true,
          results,
        };
      }

      const { repairGitRefFromParams } = await import("@minsky/domain/git");
      const result = await repairGitRefFromParams({
        repo,
        ref: params.ref,
        confirm: params.confirm,
        remote: params.remote,
      });

      return {
        success: true,
        scanned: false,
        ...result,
      };
    },
  });
}
