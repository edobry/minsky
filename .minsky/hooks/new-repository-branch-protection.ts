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
//   - a `gh repo create` command run through `Bash` or `session_exec`.
//
// It never refuses and never runs the command itself: applying changes a repository's settings,
// and what the repository is (pull requests, its own checks, cluster-followed) is the agent's to
// say. It keeps no state file; each evaluation is one fire-log row.
//
// Not seen: a repository created on the website, by `gh repo fork`, by a GitHub MCP
// `fork_repository` call, or by an API call inside a script.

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
]);

const REPOSITORY_URL = /(?:https?:\/\/|git@)github\.com[/:]([\w.-]+)\/([\w.-]+)/g;

export interface CreatedRepository {
  /** `owner/name` when the owner is known, else the bare name. */
  name: string;
  ownerKnown: boolean;
  isPrivate: boolean;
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

function resultOf(input: ToolHookInput): { text: string; failed: boolean; present: boolean } {
  const raw = input.tool_response ?? input.tool_result;
  if (raw === undefined || raw === null) return { text: "", failed: false, present: false };
  const text = typeof raw === "string" ? raw : JSON.stringify(raw);
  const flags = typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const failed = flags["is_error"] === true || flags["isError"] === true;
  return { text, failed, present: true };
}

function fromMcpCall(input: ToolHookInput): CreatedRepository | null {
  const name = input.tool_input?.["name"];
  if (typeof name !== "string" || !name.trim()) return null;
  const result = resultOf(input);
  if (result.failed) return null;
  const named = repositoriesIn(result.text).find(
    (repo) => repo.toLowerCase().split("/")[1] === name.trim().toLowerCase()
  );
  const organization = input.tool_input?.["organization"];
  const owner = typeof organization === "string" && organization.trim() ? organization.trim() : "";
  const full = named ?? (owner ? `${owner}/${name.trim()}` : name.trim());
  return {
    name: full,
    ownerKnown: full.includes("/"),
    isPrivate: input.tool_input?.["private"] === true,
    evidence: `${input.tool_name.split("__").pop()} name: "${name.trim()}"`,
  };
}

/** The words of the first `gh repo create` stage in the command, or null. */
function ghRepoCreateWords(command: string): string[] | null {
  for (const statement of splitStatements(command)) {
    for (const stage of splitPipeline(statement)) {
      // Quote-aware, so `--description "a site"` stays one word.
      const words = splitOutsideQuotes(stage, (ch) => (/\s/.test(ch) ? 1 : 0));
      const at = words.indexOf("gh");
      if (at >= 0 && words[at + 1] === "repo" && words[at + 2] === "create") {
        // Only env assignments may stand before `gh`: `echo gh repo create` is not a creation.
        if (words.slice(0, at).every((word) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(word))) {
          return words.slice(at + 3);
        }
      }
    }
  }
  return null;
}

function fromGhCommand(input: ToolHookInput): CreatedRepository | null {
  const command = input.tool_input?.["command"];
  if (typeof command !== "string") return null;
  const words = ghRepoCreateWords(command);
  if (!words) return null;
  if (words.includes("--help")) return null;

  let argument = "";
  for (let i = 0; i < words.length; i++) {
    const word = words[i] ?? "";
    if (GH_VALUE_OPTIONS.has(word)) i++;
    else if (!word.startsWith("-") && !argument) argument = stripSurroundingQuotes(word);
  }
  const result = resultOf(input);
  if (result.failed) return null;
  const created = repositoriesIn(result.text);
  // `gh` prints the new repository's address when it succeeds. A result that is there and
  // names none is a refusal or an error, so nothing was created.
  if (result.present && created.length === 0) return null;
  const wanted = argument.toLowerCase();
  const fromResult =
    created.find(
      (repo) => repo.toLowerCase() === wanted || repo.toLowerCase().endsWith(`/${wanted}`)
    ) ?? created[0];
  const full = fromResult ?? argument;
  if (!full) return null;
  return {
    name: full,
    ownerKnown: full.includes("/"),
    isPrivate: words.includes("--private") || words.includes("--internal"),
    evidence: `gh repo create ${argument}`.trim(),
  };
}

/** The repository this call created, or null. Pure. */
export function createdRepository(input: ToolHookInput): CreatedRepository | null {
  if (isMcpTool(input.tool_name, "create_repository")) return fromMcpCall(input);
  if (input.tool_name === "Bash" || isMcpTool(input.tool_name, "session_exec")) {
    return fromGhCommand(input);
  }
  return null;
}

export function advisory(repository: CreatedRepository): string {
  const target = repository.ownerKnown ? repository.name : `OWNER/${repository.name}`;
  const owner = repository.ownerKnown ? "" : " (put the owner's name in place of OWNER)";
  const visibility = repository.isPrivate ? " (private)" : "";
  return [
    `[${GUARD_NAME}] You created a GitHub repository; its default branch has no protection yet.`,
    "",
    `  - created: "${repository.evidence}"${visibility}`,
    "",
    `In this turn, from a Minsky checkout, preview with \`${PROTECT_COMMAND} ${target}\`${owner}, adding ` +
      "`--pull-requests`, `--require-check <name>` or `--cluster` for what the repository is, " +
      "then run the same command with `--execute`. If it exits 3 (GitHub refuses this on the " +
      "current plan), if the repository has no commit yet, or if protecting it is not yours to " +
      "decide, write that reason into the task or your report instead.",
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
  const repository = createdRepository(input);
  return repository ? advisory(repository) : null;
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
