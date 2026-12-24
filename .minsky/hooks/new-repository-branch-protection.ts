#!/usr/bin/env bun
// PostToolUse observer: a GitHub repository was just created (mt#6327).
//
// On 2026-12-22 an agent created a repository with `mcp__github__create_repository` and pushed
// to its default branch for a day with no branch rule; nobody looked until another chat happened
// to read its settings. The practice existed, as one repository's live settings, and no step
// fired when a second repository appeared. This is that step: it tells the agent, in the turn
// that created the repository, the command that previews and applies the default-branch standard
// (`scripts/protect-default-branch.ts`), with the new repository's name in it.
//
// Two creation paths, both read from the tool call and its result, never from message wording:
//   - a GitHub MCP `create_repository` call (any server name);
//   - a `gh repo create` (or `gh repo new`) command run through `Bash` or `session_exec`,
//     every one of them when a command holds several.
//
// What the result shows decides how sure the message is. The new repository's address in the
// result: "You created". No address and no sign of a failure (output sent to a file, filtered,
// or not passed to the hook): the command is named and the message says the result does not show
// the address. A refusal by `gh` in the result, or a failed call that is this command alone:
// silence, unless the result shows the new address and the refusal does not show that the
// creation failed (it is then taken for a later command's). An address in the result that does not match the name the
// command gave is never used as the name: the message leads to a command that changes a
// repository's settings.
//
// It never refuses and never runs the command itself: applying changes a repository's settings,
// and what the repository is (pull requests, its own checks, cluster-followed) is the agent's to
// say. It keeps no state file; each evaluation is one fire-log row.
//
// Not seen: a repository created on the website, by `gh repo fork`, by a GitHub MCP
// `fork_repository` call, by an API call inside a script, or by a `gh repo create` written
// inside a quoted string (`bash -c "gh repo create x"`, `echo "$(gh repo create x)"`).

import { readInput, writeOutput } from "./types";
import type { ToolHookInput } from "./types";
import { recordFireLogEntry } from "./fire-log";
import {
  splitOutsideQuotes,
  splitPipeline,
  splitStatements,
  stripSurroundingQuotes,
} from "./command-shape";

export const GUARD_NAME = "new-repository-branch-protection";

export const PROTECT_COMMAND = "bun scripts/protect-default-branch.ts";

/** `gh repo create` options that take a value, so the value is not read as the name. */
const GH_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "--description",
  "-d",
  "--homepage",
  "-h",
  "--team",
  "-t",
  "--template",
  "-p",
  "--gitignore",
  "-g",
  "--license",
  "-l",
  "--source",
  "-s",
  "--remote",
  "-r",
  "--hash-algorithm",
]);

const REPOSITORY_URL = /(?:https?:\/\/|git@)github\.com[/:]([\w.-]+)\/([\w.-]+)/g;

/** Words that can stand before a command inside a loop, a conditional, a group or a wrapper. */
const LEADING_WORD =
  /^(?:do|then|else|while|until|if|time|!|\{|sudo|command|exec|nohup|env|[A-Za-z_][A-Za-z0-9_]*=\S*)$/;

/** A name, or owner/name, written out in the command (no variable, no substitution). */
const LITERAL_NAME = /^[\w.-]+(?:\/[\w.-]+)?$/;

/**
 * Text with which `gh` itself says the creation did not happen. Kept to what gh prints, so
 * that another command's output in the same result ("destination path already exists") is not
 * taken for a refusal.
 */
const GH_REFUSAL =
  /GraphQL: |HTTP [45]\d\d|Name already exists on this account|gh auth login|gh: command not found|command not found: gh|unknown (?:shorthand )?flag|required when not running interactively/;

/**
 * A refusal that shows the creation did not happen: it names the creation, or `gh` could not run
 * or sign in. It stands even when the result shows a matching address, which is then a
 * repository that was already there.
 */
const CREATION_REFUSED =
  /Name already exists on this account|Repository creation failed|\((?:createRepository|cloneTemplateRepository)\)|gh auth login|gh: command not found|command not found: gh/;

/** More repositories than this in one command are counted, not listed. */
const MAX_LISTED = 5;

export interface CreatedRepository {
  /** `owner/name` when the owner is known, the bare name when not, "" when no name is known. */
  name: string;
  ownerKnown: boolean;
  isPrivate: boolean;
  /** True when the result names the new repository's address; false when only the command does. */
  confirmed: boolean;
  /** The call as the agent made it, for the advisory's evidence line. */
  evidence: string;
}

function isMcpTool(toolName: string, tool: string): boolean {
  return toolName.startsWith("mcp__") && toolName.endsWith(`__${tool}`);
}

/** Every `owner/name` that the result names as a github.com repository, in order. */
function repositoriesIn(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(REPOSITORY_URL)) {
    const name = (match[2] ?? "").replace(/\.git$/, "");
    if (match[1] && name) found.push(`${match[1]}/${name}`);
  }
  return found;
}

interface CallResult {
  text: string;
  /** The call as a whole reports a failure (an error flag, `success: false`, a non-zero exit). */
  failed: boolean;
  present: boolean;
}

/** The result's own fields, also when the harness hands them over as JSON text in a content block. */
function fieldsOf(raw: unknown): Record<string, unknown> {
  if (typeof raw === "string") {
    try {
      return fieldsOf(JSON.parse(raw));
    } catch {
      // intentional-swallow: plain text has no fields; the text itself is still searched.
      return {};
    }
  }
  if (Array.isArray(raw)) {
    const block = raw.find((item) => typeof (item as { text?: unknown } | null)?.text === "string");
    return block ? fieldsOf((block as { text: string }).text) : {};
  }
  return raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
}

function resultOf(input: ToolHookInput): CallResult {
  const raw = input.tool_response ?? input.tool_result;
  if (raw === undefined || raw === null) return { text: "", failed: false, present: false };
  const text = typeof raw === "string" ? raw : JSON.stringify(raw);
  const fields = fieldsOf(raw);
  const exit = fields["exitCode"] ?? fields["exit_code"];
  const failed =
    fields["is_error"] === true ||
    fields["isError"] === true ||
    fields["success"] === false ||
    (typeof exit === "number" && exit !== 0);
  return { text, failed, present: true };
}

function fromMcpCall(input: ToolHookInput): CreatedRepository[] {
  const name = input.tool_input?.["name"];
  if (typeof name !== "string" || !name.trim()) return [];
  const result = resultOf(input);
  if (result.failed) return [];
  const named = repositoriesIn(result.text).find(
    (repo) => repo.toLowerCase().split("/")[1] === name.trim().toLowerCase()
  );
  const organization = input.tool_input?.["organization"];
  const owner = typeof organization === "string" && organization.trim() ? organization.trim() : "";
  const full = named ?? (owner ? `${owner}/${name.trim()}` : name.trim());
  return [
    {
      name: full,
      ownerKnown: full.includes("/"),
      isPrivate: input.tool_input?.["private"] === true,
      // The tool call returned without an error: the repository exists, whatever the result shows.
      confirmed: true,
      evidence: `${input.tool_name.split("__").pop()} name: "${name.trim()}"`,
    },
  ];
}

interface GhCreate {
  /** The name as written, "" when the command gives none. */
  argument: string;
  isPrivate: boolean;
}

/** The `gh repo create` this pipeline stage runs, or null. */
function ghCreateIn(stage: string): GhCreate | null {
  // Groups and command substitution: `(gh …)`, `URL=$(gh …)` and backticks run what is inside.
  const opened = stage.replace(/\$\(|[()`]/g, " ");
  // Quote-aware, so `--description "a site"` stays one word.
  const words = splitOutsideQuotes(opened, (ch) => (/\s/.test(ch) ? 1 : 0));
  while (words.length > 0) {
    const first = words[0] ?? "";
    if (first === "timeout") {
      // `timeout [options] <duration> gh …`
      words.shift();
      while (/^(?:-\S*|\d+(?:\.\d+)?[smhd]?)$/.test(words[0] ?? "")) words.shift();
    } else if (LEADING_WORD.test(first)) {
      words.shift();
    } else {
      break;
    }
  }
  // Anything else in front (`echo gh repo create`) is a mention, not a creation.
  if (words[0] !== "gh" || words[1] !== "repo") return null;
  if (words[2] !== "create" && words[2] !== "new") return null;
  const rest = words.slice(3);
  if (rest.includes("--help")) return null;
  let argument = "";
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i] ?? "";
    if (GH_VALUE_OPTIONS.has(word)) i++;
    else if (/^\d?>{1,2}$|^&>$|^<$/.test(word)) i++;
    else if (/^(?:\d?>|&>|<)/.test(word)) continue;
    else if (!word.startsWith("-") && !argument) argument = stripSurroundingQuotes(word);
  }
  return { argument, isPrivate: rest.includes("--private") || rest.includes("--internal") };
}

function fromGhCommand(input: ToolHookInput): CreatedRepository[] {
  const command = input.tool_input?.["command"];
  if (typeof command !== "string") return [];
  const stages = splitStatements(command).flatMap((statement) => splitPipeline(statement));
  const creates = stages.flatMap((stage) => ghCreateIn(stage) ?? []);
  if (creates.length === 0) return [];

  const result = resultOf(input);
  const addresses = repositoriesIn(result.text);
  const refused = GH_REFUSAL.test(result.text);
  // With one creation, a refusal that shows it did not happen is that creation's. Any other may be
  // a later command's, so the matching address decides. With several creations a refusal cannot be
  // tied to one of them, so only those whose address the result shows are reported.
  if (creates.length === 1 && CREATION_REFUSED.test(result.text)) return [];
  // An exit status is the creation's own only when the creation is the whole command: in a
  // chain it is the last command's, in a pipeline the last stage's (`| grep -v` exits 1).
  const failedAlone = result.failed && stages.length === 1;

  const found: CreatedRepository[] = [];
  for (const create of creates) {
    const literal = LITERAL_NAME.test(create.argument);
    const wanted = create.argument.toLowerCase();
    // An address is taken as this repository's only when it matches the name the command gave.
    // With no name written out and one creation, the one address gh printed is it.
    const seen = literal
      ? addresses.find(
          (repo) => repo.toLowerCase() === wanted || repo.toLowerCase().endsWith(`/${wanted}`)
        )
      : // With an error in the result, an unmatched address is no sign that anything was made.
        creates.length === 1 && !refused
        ? addresses[0]
        : undefined;
    if (!seen && (refused || failedAlone)) continue;
    const name = seen ?? (literal ? create.argument : "");
    found.push({
      name,
      ownerKnown: name.includes("/"),
      isPrivate: create.isPrivate,
      confirmed: seen !== undefined,
      evidence: `gh repo create ${create.argument}`.trim(),
    });
  }
  return found;
}

/** The repositories this call created, in the order the call names them. Pure. */
export function createdRepositories(input: ToolHookInput): CreatedRepository[] {
  if (isMcpTool(input.tool_name, "create_repository")) return fromMcpCall(input);
  if (input.tool_name === "Bash" || isMcpTool(input.tool_name, "session_exec")) {
    return fromGhCommand(input);
  }
  return [];
}

function targetOf(repository: CreatedRepository): string {
  if (!repository.name) return "OWNER/NAME";
  return repository.ownerKnown ? repository.name : `OWNER/${repository.name}`;
}

export function advisory(repositories: readonly CreatedRepository[]): string {
  const listed = repositories.slice(0, MAX_LISTED);
  const more = repositories.length - listed.length;
  const many = repositories.length > 1;
  const sure = repositories.every((repository) => repository.confirmed);
  const header = sure
    ? many
      ? `You created ${repositories.length} GitHub repositories; their default branches have no protection yet.`
      : "You created a GitHub repository; its default branch has no protection yet."
    : many
      ? `Your command creates ${repositories.length} GitHub repositories; a new repository's default branch has no protection.`
      : "Your command creates a GitHub repository; a new repository's default branch has no protection.";
  const evidence = listed.map((repository) => {
    const visibility = repository.isPrivate ? " (private)" : "";
    return repository.confirmed
      ? `  - created: "${repository.evidence}"${visibility}`
      : `  - ran: "${repository.evidence}"${visibility}; its result does not show the new address`;
  });
  if (more > 0) evidence.push(`  - and ${more} more in the same command`);
  const targets = listed.map(targetOf);
  const placeholders = targets.some((target) => target.startsWith("OWNER/"))
    ? targets.some((target) => target.endsWith("/NAME"))
      ? " Put the owner's name in place of OWNER and the repository's in place of NAME."
      : " Put the owner's name in place of OWNER."
    : "";
  const notCreated = sure ? "" : "if the repository was not created after all, ";
  return [
    `[${GUARD_NAME}] ${header}`,
    "",
    ...evidence,
    "",
    `In this turn, from a Minsky checkout, preview${many ? " each" : ""}:`,
    "",
    ...targets.map((target) => `  ${PROTECT_COMMAND} ${target}`),
    "",
    "Add `--pull-requests`, `--require-check <name>` or `--cluster` for what the repository is, then " +
      `run the same command with \`--execute\`.${placeholders} If it exits 3 (GitHub refuses this on the ` +
      `current plan), if the repository has no commit yet, ${notCreated}or if protecting it is not ` +
      "yours to decide, write that reason into the task or your report instead.",
  ].join("\n");
}

export interface RunDeps {
  env?: Record<string, string | undefined>;
}

/** The advisory to inject, or null. */
export function run(input: ToolHookInput, deps: RunDeps = {}): string | null {
  const env = deps.env ?? process.env;
  const overrides = (env["MINSKY_HOOK_OVERRIDE"] ?? "").split(",").map((s) => s.trim());
  if (overrides.includes(GUARD_NAME) || overrides.includes("all")) return null;
  const repositories = createdRepositories(input);
  return repositories.length > 0 ? advisory(repositories) : null;
}

async function main(): Promise<void> {
  // Malformed stdin rejects here; there is then no call to record a fire against.
  const input = (await readInput()) as ToolHookInput;
  const startedAt = Date.now();
  let told: string | null = null;
  let crashed = false;
  try {
    told = run(input);
  } catch (err) {
    crashed = true;
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[${GUARD_NAME}] ${message}\n`);
  }
  recordFireLogEntry({
    guardName: GUARD_NAME,
    event: "PostToolUse",
    decision: told ? "warn" : "allow",
    guardOutcome: crashed ? "crashed" : "decided",
    durationMs: Date.now() - startedAt,
    toolName: input.tool_name,
    sessionId: input.session_id,
  });
  writeOutput(
    told ? { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: told } } : {}
  );
}

if (import.meta.main) {
  void main();
}
