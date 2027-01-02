/**
 * Session Prompt Generation
 *
 * Generates complete, correct subagent prompt strings for session work.
 *
 * Dual-path dispatch (mt#915):
 *   - Native harness (Claude Code): emits a lean prompt. The agent definition's
 *     `skills:` frontmatter is what loads skill content; we don't repeat it inline.
 *   - Standalone harness: reads the compiled agent definition at
 *     `.claude/agents/<agentType>.md`, follows its `skills` list, reads each
 *     `.claude/skills/<name>/SKILL.md`, and embeds the bodies inline so the
 *     downstream LLM has everything in one prompt.
 *   - Backward-compat fallback: when no agent definition is found on disk, emit
 *     the legacy `## Recommended Skills` section (slash-command references) so
 *     existing setups without compiled agents keep working.
 */

import { join } from "path";
import { readTextFileSync } from "@minsky/shared/fs";
import { markPrompt } from "@minsky/shared/prompt-watermark";
import { detectAgentHarness, type AgentHarness } from "../runtime/harness-detection";
import { workerReadOnly } from "./worker-preparation";
import {
  PARENT_PUBLISHES,
  publicationForPrompt,
  renderScopedAuthor,
  scopedRole,
  type ParentPublication,
  type AuthorPathKind,
  creationsIn,
} from "./parent-publication";
import { DEFAULT_DISPATCH_MODEL_ID } from "../ai/dispatch-models";
import { ValidationError } from "../errors/index";
import { GENERATE_COMMAND_HINT } from "../rules/rule-bundles";
import { defaultScopedRuleDelivery } from "./scoped-rule-delivery";
import { renderScopedRulesSection, type ScopedRuleLoader } from "./scoped-rules";
import type { DirectionLines } from "../tasks/direction-lines";
import { parseFrontMatter } from "../text/front-matter";
import {
  authorizedImplementationHold,
  refuseUnauthorizedImplementationHold,
  renderAuthorizedHoldSection,
  withheldImplementationStep,
  type AuthorizedImplementationHold,
} from "./implementation-hold";

export { refuseUnauthorizedImplementationHold, withheldImplementationStep };

export type PromptType = "implementation" | "refactor" | "review" | "cleanup" | "audit";

/**
 * Dispatch-intent declaration (mt#2865). Orthogonal to `PromptType` — a
 * `"review"`/`"audit"` prompt is conventionally read-only by TYPE, but that
 * convention alone was never enforced structurally. `intent: "read-only"`
 * is what actually triggers (a) the read-only-bound prompt section below
 * and (b) the dispatch-time write of a declaration to the dispatch-intent
 * store, which `.minsky/hooks/dispatch-intent-write-gate.ts` then enforces
 * for the ENTIRE gated tool family regardless of prompt type. Defaults to
 * `"implementation"` (unaffected — existing callers see no behavior
 * change). See mt#2865 for the originating incident (a `fork` subagent
 * dispatched for a bounded read-only lookup instead wrote code, committed,
 * and edited a shared PR after inheriting a full implementation context).
 */
export type DispatchIntent = "read-only" | "implementation" | typeof PARENT_PUBLISHES;

/**
 * 1:1 mapping from prompt type to compiled agent name (file at
 * `.claude/agents/<name>.md`). Drives both `agentType` emission and the
 * standalone-path skill lookup.
 */
export const PROMPT_TYPE_TO_AGENT_TYPE: Record<PromptType, string> = {
  implementation: "implementer",
  refactor: "refactorer",
  review: "reviewer",
  cleanup: "cleaner",
  audit: "auditor",
};

/**
 * Pluggable agent + skill loader. The default implementation reads from disk
 * (`.claude/agents/<name>.md` + `.claude/skills/<name>/SKILL.md`). Tests inject
 * an in-memory loader to keep them hermetic.
 */
export interface SkillLoader {
  /**
   * Returns the skill names declared in the agent definition's frontmatter.
   * Returns `null` if the agent definition cannot be located — the caller falls
   * back to the legacy `## Recommended Skills` references.
   */
  loadAgentSkillNames(agentType: string, workspacePath: string): string[] | null;
  /**
   * Returns the markdown body of the named skill (frontmatter stripped).
   * Returns `null` if the skill body cannot be located — the caller skips it.
   */
  loadSkillBody(skillName: string, workspacePath: string): string | null;
}

export interface GeneratePromptParams {
  /** Explicit preparation cannot attest the receiving client's tools or hook installation. */
  workerTarget?: "claude-code" | "codex" | "antigravity";
  /** Only the operations checked for this role on an existing worker. */
  workerTools?: { files: readonly string[]; shell: boolean };
  sessionDir: string;
  sessionId: string;
  taskId: string;
  type: PromptType;
  instructions: string;
  scope?: string[];
  /**
   * Free-prose description of what this dispatch covers (mt#1279).
   *
   * `scope` is a machine-consumed FILE LIST — it renders as the "Only modify
   * the following files:" bullets and is re-read by the parallel-work guard
   * for PR-collision detection. Prose belongs here instead, and renders as
   * its own `## Scope Notes` section so it can never be mistaken for a path.
   *
   * Before this field existed, callers naturally wrote prose into `scope`
   * (three occurrences across three months) and got fabricated file paths,
   * because `scope` is comma-split and each chunk prefixed with the session
   * directory.
   */
  scopeNotes?: string;
  omitOperatingEnvelope?: boolean;
  /**
   * Override harness detection. When omitted, `detectAgentHarness()` is called.
   * Useful for tests and for callers that already know the target environment.
   */
  harness?: AgentHarness;
  /**
   * Name the type's skills in a Claude Code prompt too (mt#5989). For a caller
   * that may start the worker some other way than as that agent type.
   */
  nameSkills?: boolean;
  /**
   * Workspace root used to resolve `.claude/agents/<type>.md` and
   * `.claude/skills/<name>/SKILL.md` on the standalone path. Defaults to
   * `process.cwd()`.
   */
  workspacePath?: string;
  /**
   * Inject a custom skill loader (test seam). Defaults to the filesystem-backed
   * loader, which reads from `<workspacePath>/.claude/agents` and
   * `<workspacePath>/.claude/skills`.
   */
  skillLoader?: SkillLoader;
  /**
   * Inject a custom scoped-rule loader (test seam, mt#5784). Defaults to the
   * filesystem-backed one, which reads `<sessionDir>/.claude/rules`.
   */
  scopedRuleLoader?: ScopedRuleLoader;
  /**
   * Told that a worker starts in `sessionDir` (mt#6159; test seam). Defaults to
   * the scoped-rule delivery, which then shows that workspace's rules again.
   */
  workerStarting?: (sessionDir: string) => void;
  /**
   * Dispatch intent (mt#2865). Defaults to `"implementation"` — omitting
   * this param produces byte-identical output to before this field existed.
   * `"read-only"` adds an explicit read-only-bound section to the prompt
   * and forces the read-only Operating Envelope variant regardless of
   * `type`; the caller (the `session.generate_prompt` / `tasks.dispatch`
   * commands) is separately responsible for writing the matching
   * declaration to the dispatch-intent store so the write-gate guard
   * actually enforces it — this function only controls prompt TEXT.
   */
  intent?: DispatchIntent;
  /**
   * Principal-quoted authorization for an implementation hold that withholds
   * commit, push, or pull-request steps (mt#6886). Absent, those holds are refused.
   */
  principalHoldQuote?: string;
  /** Exact relative test paths for a scoped author. No other command is delegated. */
  workerTestFiles?: string[];
  workerNewFiles?: string[];
  authorPathKind?: AuthorPathKind;
  /**
   * Principal/caller-selected dispatch model id (mt#3043), e.g. "fable".
   * Validated against the dispatch-model registry by the CALLER (the
   * `tasks.dispatch` command) before it reaches here; this function only
   * decides the fallback. Omitted → `DEFAULT_DISPATCH_MODEL_ID`.
   *
   * Before mt#3043 this was a hardcoded `"sonnet"` literal on every return
   * path, so the returned `suggestedModel` carried no caller intent at all.
   */
  model?: string;
  /**
   * The lines of the direction list this task serves (mt#6168), as
   * `directionLinesFor` returns them. The caller looks them up; this function
   * only prints them. Omitted, or without a home, the prompt is byte-identical
   * to one from before this field existed.
   */
  directions?: DirectionLines;
}

export interface GeneratePromptResult {
  publication?: ParentPublication;
  prompt: string;
  /** Harness the prompt was generated for. Always set. */
  harness: AgentHarness;
  /** Native launch role where the target has one. Skills are resolved separately by prompt type. */
  agentType?: string;
  /** Skill names whose bodies were embedded inline. Empty on the lean path. */
  skillsEmbedded: string[];
  /**
   * Set when a prompt that embeds skill text could not embed all of it: which generated file is
   * missing or unreadable, and the command that produces it. The same words are in the prompt.
   */
  skillsNotEmbedded?: string;
  suggestedModel?: string;
  scopeWarning?: string;
  batches?: GeneratePromptResult[]; // populated when scope > SCOPE_WARNING_THRESHOLD
  batchIndex?: number; // 1-based index of this batch
  totalBatches?: number; // total number of batches
}

/**
 * Is this `scope` chunk plausibly a file path rather than prose? (mt#1279)
 *
 * The predicate is deliberately shape-based, not filesystem-based: a scope
 * entry may name a file the dispatch is about to CREATE, so requiring the
 * path to exist would reject legitimate input. Two signals, either sufficient:
 *
 *   - contains a `/` — a path separator; prose fragments essentially never do
 *   - ends in a dotted extension (`.ts`, `.tsx`, `.md`) — a bare filename
 *
 * plus one hard disqualifier: internal whitespace. Every observed prose
 * fragment carried spaces ("plus tests", "a new shared EntityRef component");
 * no repo path does. Whitespace alone would catch all three recorded
 * occurrences — the two positive signals exist so a bare `README.md` or a
 * deep path both pass without a filesystem check.
 */
export function isPathShapedScopeChunk(chunk: string): boolean {
  const trimmed = chunk.trim();
  if (trimmed.length === 0) return false;
  if (/\s/.test(trimmed)) return false;
  if (trimmed.includes("/")) return true;
  return /\.[A-Za-z0-9]+$/.test(trimmed);
}

/**
 * Parse a caller-supplied `scope` string into absolute session-relative file
 * paths, REJECTING prose (mt#1279).
 *
 * Both `session.generate_prompt` and `tasks.dispatch` call this so the split,
 * the validation, and the session-directory prefixing exist in exactly one
 * place — they previously carried byte-identical copies of the split, and a
 * third copy lives in the parallel-work guard.
 *
 * Returns `undefined` for absent/blank input (scope is optional). Throws
 * `ValidationError` naming every offending chunk when any chunk is prose —
 * the loud failure that replaces silently emitting fabricated path bullets.
 */
export function parseScopeFileList(
  scopeRaw: string | undefined,
  sessionDir: string
): string[] | undefined {
  if (scopeRaw === undefined || scopeRaw.trim().length === 0) return undefined;

  const chunks = scopeRaw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (chunks.length === 0) return undefined;

  const offenders = chunks.filter((c) => !isPathShapedScopeChunk(c));
  if (offenders.length > 0) {
    throw new ValidationError(
      `\`scope\` must be a comma-separated list of file paths, but ` +
        `${offenders.length} entr${offenders.length === 1 ? "y is" : "ies are"} prose, not a path: ` +
        `${offenders.map((o) => JSON.stringify(o)).join(", ")}. ` +
        "Splitting prose on commas produces fabricated file paths, so this is rejected " +
        "rather than rendered. Put the file paths in `scope` and move the prose " +
        "description into `scopeNotes`."
    );
  }

  return chunks.map((c) => (c.startsWith("/") ? c : `${sessionDir}/${c}`));
}

const SCOPE_WARNING_THRESHOLD = 40;
const BATCH_SIZE = 30;
// Retained for consumers replaying old transcripts.
export const PROMPT_WATERMARK = "<!-- minsky:prompt:v1 -->";
export const ENVELOPE_HEADER = "## Operating Envelope";
/** Section header for the lean-path fallback that lists `/skill-name` references. */
export const RECOMMENDED_SKILLS_HEADER = "## Recommended Skills";
/** Section header for the standalone-path inline skill embedding. */
export const EMBEDDED_SKILLS_HEADER = "## Embedded Skills";

/**
 * Backward-compat skill references used when no compiled agent definition is
 * found on disk. Keep in sync with the `skills:` frontmatter in
 * `.minsky/agents/<name>/agent.ts` for parity with the standalone path.
 */
const SKILL_REFERENCES: Record<PromptType, string[]> = {
  implementation: ["implement-task", "prepare-pr", "testing-guide", "error-handling"],
  refactor: ["code-organization", "testing-guide"],
  review: ["review-pr"],
  cleanup: ["code-organization", "testing-guide"],
  audit: [],
};

interface LoadedSkill {
  name: string;
  body: string;
}

/** A header block that is opened and closed: what every generated agent and skill file starts with. */
const COMPLETE_HEADER = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;

/**
 * A generated file read whole enough to use, or null: the file is not there, cannot be read, has
 * no complete header block (a write stopped inside it), or its header does not parse. A file cut
 * off after its header, inside the text, is not told apart from a whole one.
 */
function readGenerated(path: string): ReturnType<typeof parseFrontMatter> | null {
  try {
    const raw = readTextFileSync(path);
    return COMPLETE_HEADER.test(raw) ? parseFrontMatter(raw, path) : null;
  } catch {
    // intentional-swallow: a missing or unparseable file is the "not read" answer the caller reports
    return null;
  }
}

/**
 * Default filesystem-backed loader. Reads compiled outputs from
 * `<workspacePath>/.claude/agents` and `<workspacePath>/.claude/skills`.
 * Both methods return `null` (not throw) for a file that is missing or was
 * not written whole, as `readGenerated` tells it, and a skill file with no
 * text after its header counts as not written whole. Callers apply their own
 * fallback and say so in the prompt.
 */
const defaultSkillLoader: SkillLoader = {
  loadAgentSkillNames(agentType, workspacePath) {
    const parsed = readGenerated(join(workspacePath, ".claude", "agents", `${agentType}.md`));
    if (parsed === null) return null;
    const declaredRaw = parsed.data["skills"];
    return Array.isArray(declaredRaw)
      ? declaredRaw.filter((s: unknown): s is string => typeof s === "string")
      : [];
  },
  loadSkillBody(skillName, workspacePath) {
    const parsed = readGenerated(join(workspacePath, ".claude", "skills", skillName, "SKILL.md"));
    const body = parsed?.content.trim() ?? "";
    return body.length > 0 ? body : null;
  },
};

interface AgentSkills {
  loaded: LoadedSkill[];
  /** Skills the agent definition names whose body could not be read. */
  unread: string[];
}

/**
 * Resolve the agent definition for `agentType` and load each referenced skill
 * body via the supplied loader. Returns `null` if the agent definition itself
 * cannot be located (caller falls back to legacy references). A skill the
 * definition names whose body cannot be read is left out of `loaded` and named
 * in `unread`, so that the prompt can say which text it lacks.
 */
function loadAgentSkills(
  agentType: string,
  workspacePath: string,
  loader: SkillLoader
): AgentSkills | null {
  const declared = loader.loadAgentSkillNames(agentType, workspacePath);
  if (declared === null) return null;

  const loaded: LoadedSkill[] = [];
  const unread: string[] = [];
  for (const skillName of declared) {
    const body = loader.loadSkillBody(skillName, workspacePath);
    if (body !== null) {
      loaded.push({ name: skillName, body });
    } else {
      unread.push(skillName);
    }
  }
  return { loaded, unread };
}

/** Lead-in of the lines that say which skill text a prompt lacks, and why. */
export const SKILLS_NOT_EMBEDDED_LABEL = "**Skill text not included.**";

/** For a prompt whose agent definition was not read: the skills are named only. */
function agentDefinitionNotRead(agentType: string): string {
  return (
    `No agent definition was read at .claude/agents/${agentType}.md (the file is missing, or has ` +
    `no complete header block), so the skills are named and their text is not in this prompt. It is a ` +
    `generated file: where the project has .minsky/agents, ${GENERATE_COMMAND_HINT} produces it.`
  );
}

/** For a prompt that lacks the text of skills its agent definition names. */
function skillTextNotRead(unread: string[]): string {
  const files = unread.map((name) => `.claude/skills/${name}/SKILL.md`).join(", ");
  return (
    `The agent definition names ${unread.length === 1 ? "a skill" : "skills"} whose text is not ` +
    `in this prompt, because the file is missing, has no complete header block or has no text ` +
    `after it: ${files}. These are ` +
    `generated files: ${GENERATE_COMMAND_HINT} produces them from .minsky/skills.`
  );
}

const renderNotEmbedded = (note: string): string => `\n\n${SKILLS_NOT_EMBEDDED_LABEL} ${note}`;

function renderSkillReferences(skills: string[], checkAvailability = false): string {
  if (skills.length === 0) return "";
  if (checkAvailability) {
    return `\n${RECOMMENDED_SKILLS_HEADER}\n\nCheck the workspace for the following skills. Report missing instructions before proceeding.\n${skills.map((name) => `- /${name}`).join("\n")}`;
  }
  return `
${RECOMMENDED_SKILLS_HEADER}

The following Claude Code skills are available and relevant to this work. Use \`/skill-name\` to invoke:
${skills.map((s) => `- \`/${s}\``).join("\n")}`;
}

function renderEmbeddedSkills(loaded: LoadedSkill[]): string {
  if (loaded.length === 0) return "";
  const sections = loaded.map((s) => `### Skill: ${s.name}\n\n${s.body}`).join("\n\n");
  return `
${EMBEDDED_SKILLS_HEADER}

The following skills are embedded inline. Apply them as if they were preloaded into context.

${sections}`;
}

/**
 * Prose anchors the COCKPIT parses back out of a generated prompt (mt#4354).
 *
 * The dispatch-brief header shows the workspace session, the bound task and the
 * read-only declaration without hover. The generator emits all three as prose,
 * so the render path recovers them by matching these strings.
 *
 * Exported so that coupling is DECLARED rather than discovered: reword the
 * template inline and the cockpit header silently drops a fact with nothing
 * failing. `dispatch-brief.ts` duplicates them as literals (mt#3239 bars the
 * browser bundle from importing `@minsky/domain`) and
 * `prompt-generation.dispatch-brief-headings.test.ts` pins the pair.
 */
export const SESSION_LINE_PREFIX = "You are working in Minsky session";
/** @see SESSION_LINE_PREFIX */
export const READ_ONLY_DECLARATION = "This dispatch is declared **read-only**";

function renderCommonHeader(params: GeneratePromptParams): string {
  const displayId = normalizeTaskIdForDisplay(params.taskId);
  const fileInstructions = params.workerTools
    ? `Use only ${params.workerTools.files.join(", ")} for files on the checked connection. Pass the workspace ID and relative paths.`
    : `Use the session-scoped file tools for every file operation in this session — they take this session id plus a path RELATIVE to the session root, so a path can never silently address the main workspace: \`session_read_file\` to read, \`session_search_replace\` for a targeted edit, \`session_write_file\` to create or fully rewrite. \`session_edit_file\` is fast-apply-model-based and is NOT the default (it fails when the model provider refuses or lacks its key, which the principal enters hidden in the cockpit credentials form or with \`minsky config credentials add morph\` in a terminal); reach for it only when a single edit spans many regions. Reserve the harness-native \`Read\`/\`Edit\`/\`Write\` for MAIN-workspace files, which you should not be touching from here.`;
  return `${SESSION_LINE_PREFIX} \`${params.sessionId}\`, checked out at ${params.sessionDir}.

${fileInstructions}

Task ${displayId}: ${params.type.charAt(0).toUpperCase() + params.type.slice(1)} work

${params.instructions}`;
}

/**
 * Section header for the lines of the direction list a task serves (mt#6168).
 * Its own section, near the top, and not one the cockpit folds away.
 */
export const DIRECTION_HEADER = "## Direction this serves";

/** "" when the task serves no recorded direction, so that nothing is added to the brief. */
function renderDirectionSection(directions: DirectionLines | undefined, taskId: string): string {
  if (!directions) return "";
  if (directions.couldNotLook !== undefined) {
    return `
${DIRECTION_HEADER}

The list of what the principal wants in this area could not be read (${directions.couldNotLook}). Look before you decide anything that it could bear on: \`minsky tasks direction lines ${normalizeTaskIdForDisplay(taskId)}\`.`;
  }
  if (directions.home === null || directions.lines.length === 0) return "";
  const rest =
    directions.more > 0
      ? `\n- and ${directions.more} more: \`minsky tasks direction list ${directions.home}\``
      : "";
  return `
${DIRECTION_HEADER}

What the principal wants in this area, from the list kept in ${directions.home}. The text in quotes is the principal's own wording; where your task and a line disagree, say so instead of choosing.
${directions.lines.map((line) => `- ${line}`).join("\n")}${rest}`;
}

/**
 * Section header for the machine-consumed file list. Exported alongside
 * `SCOPE_NOTES_HEADER` because `extractScopeConstraintsFiles`
 * (`.minsky/hooks/parallel-work-guard.ts`) matches this exact text — tests
 * asserting the contract should reference the constant, not retype it.
 */
export const SCOPE_CONSTRAINTS_HEADER = "## Scope Constraints";

function renderScopeSection(scope: string[]): string {
  return `
${SCOPE_CONSTRAINTS_HEADER}

Only modify the following files:
${scope.map((f) => `- ${f}`).join("\n")}`;
}

/**
 * Section header for the free-prose scope description (mt#1279).
 *
 * Deliberately its OWN `##` section rather than extra lines inside
 * `## Scope Constraints`. `extractScopeConstraintsFiles`
 * (`.minsky/hooks/parallel-work-guard.ts`) reads every `- ` bullet between
 * the Scope-Constraints heading and the NEXT `##` heading and treats each as
 * a file path. Prose sharing that section would leak into the guard's
 * file list the first time someone wrote a bulleted note.
 */
export const SCOPE_NOTES_HEADER = "## Scope Notes";

function renderScopeNotesSection(scopeNotes: string): string {
  return `
${SCOPE_NOTES_HEADER}

${scopeNotes.trim()}`;
}

/**
 * Normalize a taskId to its canonical display form `<project>#<digits>`,
 * preserving the project prefix so non-`mt` tasks aren't silently rebranded.
 *
 * Accepted input forms:
 *   - numeric (`"1524"`)               → `"mt#1524"` (default project)
 *   - display (`"mt#1524"`)            → `"mt#1524"`
 *   - hyphen  (`"mt-1524"`, branch)    → `"mt#1524"`
 *   - md/gh/etc. (`"md#409"`, `"gh-42"`) → `"md#409"` / `"gh#42"` (project preserved)
 *   - bare hash (`"#1524"`)            → `"mt#1524"` (no project hint → default)
 *   - chained prefixes (`"mt#mt#1524"`)→ `"mt#1524"` (last project wins; PR #938 R4)
 *
 * Like `TASK_ID_PREFIX_RE` in `pr-conventional-title.ts`, matches
 * `<letters>[#-]` for the project prefix.
 *
 * The default project (`"mt"`) is used only when the input has no project
 * hint at all (e.g., the production dispatch path strips `mt#`/`#` upstream,
 * leaving a bare numeric ID). Inputs that DO carry a project (`md#`, `gh-`,
 * etc.) are emitted verbatim — silently coercing them to `mt#` would mislead
 * agents about which task system the work belongs to.
 */
const DEFAULT_PROJECT_PREFIX = "mt";
function normalizeTaskIdForDisplay(taskId: string): string {
  // Strip ALL chained prefixes; capture the LAST project segment seen so a
  // caller passing `"md#mt-409"` (unlikely but well-defined) keeps the
  // innermost project, not the outermost.
  const projectMatcher = /([a-z]{2,})[#-]/gi;
  let lastProject: string | undefined;
  let match: RegExpExecArray | null;
  // Only consider matches at the start of the string (chained from index 0).
  let cursor = 0;
  while ((match = projectMatcher.exec(taskId)) !== null) {
    if (match.index !== cursor) break;
    lastProject = match[1]?.toLowerCase();
    cursor = projectMatcher.lastIndex;
  }
  const remainder = taskId.replace(/^(?:[a-z]{2,}[#-]|#)+/i, "");
  // Validate: the remainder must be a non-empty digit string. Anything else
  // (empty `mt#`, alpha-suffix `md#abc123`, etc.) means the input wasn't a
  // recognizable task ID; fall back to the original verbatim so render
  // output surfaces the malformed input rather than silently emitting
  // `mt#` or `md#abc123` as if it were a valid display ID (PR #938 R5).
  if (!/^\d+$/.test(remainder)) {
    return taskId;
  }
  const project = lastProject ?? DEFAULT_PROJECT_PREFIX;
  return `${project}#${remainder}`;
}

function renderCommitInstructions(
  sessionId: string,
  taskId: string,
  hold?: AuthorizedImplementationHold
): string {
  const displayId = normalizeTaskIdForDisplay(taskId);
  const withholdCommit = hold?.steps.includes("commit") ?? false;
  const withholdPush = hold?.steps.includes("push") ?? false;
  const withholdPr = hold?.steps.includes("pull request") ?? false;
  const sections: string[] = [];
  if (!withholdCommit && !withholdPush) {
    sections.push(`
## Committing Your Work

When your changes are ready, commit using:
- Tool: \`mcp__minsky__session_commit\`
- Parameters: \`sessionId: "${sessionId}"\`, \`all: true\``);
  } else if (!withholdCommit && withholdPush) {
    sections.push(`
## Committing Your Work

Commit locally. Do not call \`session_commit\`: that tool also pushes. Leave the branch unpushed.`);
  }
  if (!withholdPr) {
    sections.push(`
## Creating a Pull Request

After committing, create a PR using:
- Tool: \`mcp__minsky__session_pr_create\`
- Parameters: \`task: "${displayId}"\`

When a result carries \`waitCommand\`, include it in your report.

Do NOT merge the PR.`);
  }
  return sections.join("\n");
}

/**
 * Read-only-bound section (mt#2865). Says in words what the write gate
 * refuses, since a list of tools here goes out of date, and points the
 * agent at the sanctioned alternative (report back;
 * the parent decides) — the originating incident's fork ran for ~70
 * minutes past its bounded directive despite the harness's OWN
 * fork-boilerplate prompt already saying "execute ONE directive, then
 * stop." This section names the STRUCTURAL backstop explicitly so the
 * agent knows write attempts will be denied, not just discouraged.
 */
function renderReadOnlyBoundSection(preparing: boolean): string {
  if (preparing) {
    return `
## Read-Only Dispatch Bound

${READ_ONLY_DECLARATION}. Return findings to the parent. This assignment prohibits changing files, workspace state, commits and pull requests. Only a live declaration and a trusted installed write gate can enforce it. Never assume a hook ran. If you need a write, stop and report the requirement to the parent.`;
  }
  return `
## Read-Only Dispatch Bound

${READ_ONLY_DECLARATION} (mt#2865). A structural write-gate DENIES every session tool that changes files, commits, this session or its pull request while the declaration is live — do not attempt them; the denial will not go away on retry. Posting a review with \`session_pr_review_submit\` stays allowed.

Execute the instructions above, then report your findings back. Do not continue past them into implementation work, even if the surrounding session context makes further work seem natural — a prior incident (mt#2865) traced a ~70-minute, ~197-tool-call scope violation to exactly that pattern (a bounded read-only dispatch that inherited an active implementation context and kept going). If your directive turns out to genuinely require a write, stop and report that back instead of working around the gate.`;
}

function renderToolingNote(
  publicationRequired: boolean,
  hold?: AuthorizedImplementationHold
): string {
  if (!publicationRequired) {
    return `
## Important

Run requested tests through mcp__minsky__session_exec when your assignment permits them.`;
  }
  if (hold) {
    return `
## Important

Run requested tests through mcp__minsky__session_exec when your assignment permits them. Follow the principal-authorized hold quoted above.`;
  }
  return `
## Important

Run requested tests through mcp__minsky__session_exec when your assignment permits them. Keep the generated commit, push, and pull-request steps. A parent limit may narrow checks; it may not withhold commit or pull-request steps unless the principal asked for that hold.`;
}

function renderSubagentOperatingEnvelope(
  sessionId: string,
  taskId: string,
  readOnly: boolean,
  hold?: AuthorizedImplementationHold
): string {
  const displayId = normalizeTaskIdForDisplay(taskId);
  if (readOnly) {
    // No handoff file: the write gate refuses the session tools that would write one (mt#5870).
    return `
${ENVELOPE_HEADER}

You have a bounded tool-call budget per dispatch. Recent dispatches have cut off between 24 and 65 tool uses — typically with substantial investigation done but nothing handed off. To land softly:

**Budget awareness.** Hand off *before* you run out, not after. Don't save the summary for the end.

**Graceful exit.** When you sense pressure (output feels constrained, compaction warnings, budget near exhaustion), stop investigating new areas:
1. Put a handoff into your final message, with four fields:
   - **Done:** findings produced this dispatch
   - **In progress:** partial investigation, with file paths and line ranges
   - **Remaining:** what still needs reviewing
   - **Known issues:** concerns or blockers encountered
2. Exit early. Your final message is what the main agent reads, so it has to stand on its own.`;
  }

  const withholdCommit = hold?.steps.includes("commit") ?? false;
  const withholdPush = hold?.steps.includes("push") ?? false;
  const publicationHeld = withholdCommit || withholdPush;
  const checkpoint = withholdCommit
    ? `**Checkpoint cadence.** Do not commit or push. Follow the principal-authorized hold quoted below.`
    : withholdPush
      ? `**Checkpoint cadence.** Commit locally after each new file ≥150 lines OR after 3 substantive edits. Do not call \`session_commit\`: that tool also pushes. Leave the branch unpushed.`
      : `**Checkpoint cadence.** Commit after each new file ≥150 lines OR after 3 substantive edits. Use a conventional commit type matching the work (\`feat\`/\`fix\`/\`refactor\`/\`docs\`/etc.) and prefix the description with \`partial:\` to signal in-progress state — e.g., \`feat(${displayId}): partial: <what's done>\`. The commit-msg hook rejects \`wip(...)\`; status lives in the description, not the type.`;
  const exitCommit = withholdCommit
    ? `1. If code is modified, leave it uncommitted unless the hold quoted below allows a local commit without pushing`
    : withholdPush
      ? `1. If code is modified, commit locally with \`<type>(${displayId}): partial: <status>\`. Do not call \`session_commit\`: that tool also pushes.`
      : `1. If code is modified, commit with \`<type>(${displayId}): partial: <status>\` via \`mcp__minsky__session_commit\` (use the type matching the work)`;

  return `
${ENVELOPE_HEADER}

You have a bounded tool-call budget per dispatch. Recent dispatches have cut off between 24 and 65 tool uses — typically with substantial work done but uncommitted. To land softly:

**Budget awareness.** ${publicationHeld ? "Hand off" : "Commit or hand off"} *before* you run out, not after. Don't save the checkpoint for the end.

${checkpoint}

**Graceful exit.** When you sense pressure (output feels constrained, compaction warnings, budget near exhaustion), stop starting new work:
${exitCommit}
2. Write a handoff note to \`.minsky/sessions/${sessionId}/handoff.md\` with four fields:
   - **Done:** what shipped this dispatch
   - **In progress:** partial work, with file paths and line ranges
   - **Remaining:** what still needs doing
   - **Known issues:** bugs/blockers encountered
3. Exit early with a brief summary citing the handoff path

**Handoff path convention.** The canonical handoff location is \`.minsky/sessions/${sessionId}/handoff.md\`. Main-agent recovery reads this first — leaving it unwritten forces expensive state reconstruction from \`git diff\`.`;
}

function renderSessionExecNote(taskId: string): string {
  const displayId = normalizeTaskIdForDisplay(taskId);
  return `
## Running commands in the session

Use \`mcp__minsky__session_exec(task: "${displayId}", command: "<cmd>")\` to run shell commands inside the session workspace (e.g., \`bun test\`, \`git status\`). The session directory is resolved automatically — never use \`git -C <path>\` or shell \`cd\` workarounds.`;
}

interface SkillSectionPlan {
  /** Skill names embedded in the prompt body (empty on the lean path). */
  skillsEmbedded: string[];
  /** Pre-rendered section text inserted between header and scope (may be empty). */
  rendered: string;
  /** Why skill text is missing from a prompt that embeds it; absent when none is. */
  notEmbedded?: string;
}

/**
 * Decide what skill content (if any) to inject into the prompt for this
 * harness, and produce both the rendered string and the metadata list.
 *
 * - native harness → no inline skill section; harness preloads via agent def.
 *   With `nameSkills`, the `/skill-name` references, but still nothing embedded
 * - standalone harness with agent def found → embed skill bodies inline
 * - standalone harness without agent def → fall back to legacy `/skill-name`
 *   references (also empty `skillsEmbedded` since nothing is actually embedded)
 *
 * On the standalone path the generated files may be missing (a checkout that
 * has not been compiled) or incomplete. Then the section and `notEmbedded` say
 * which file was not read and the command that produces it. Nothing is
 * generated here: this function is synchronous and so are its callers.
 */
function planSkillSection(
  type: PromptType,
  harness: AgentHarness,
  workspacePath: string,
  loader: SkillLoader,
  nameSkills: boolean = false,
  checkAvailability = false
): SkillSectionPlan {
  if (harness === "claude-code") {
    const rendered = nameSkills ? renderSkillReferences(SKILL_REFERENCES[type]) : "";
    return { skillsEmbedded: [], rendered };
  }

  const agentType = PROMPT_TYPE_TO_AGENT_TYPE[type];
  const skills = loadAgentSkills(agentType, workspacePath, loader);
  const notEmbedded =
    skills === null
      ? agentDefinitionNotRead(agentType)
      : skills.unread.length > 0
        ? skillTextNotRead(skills.unread)
        : undefined;
  const note = notEmbedded === undefined ? "" : renderNotEmbedded(notEmbedded);

  if (skills !== null && skills.loaded.length > 0) {
    return {
      skillsEmbedded: skills.loaded.map((s) => s.name),
      rendered: `${renderEmbeddedSkills(skills.loaded)}${note}`,
      ...(notEmbedded === undefined ? {} : { notEmbedded }),
    };
  }

  // Fallback: legacy references. No agent def was read, none of its skills
  // could be read, or the agent declared no skills. Point the standalone agent
  // at the `/skill-name` shortcuts as a soft hint, and in the first two cases
  // say that the text is missing. An agent without skills gets no such line.
  // A type without legacy references gets the line alone, under no heading.
  const references = renderSkillReferences(SKILL_REFERENCES[type], checkAvailability);
  return {
    skillsEmbedded: [],
    rendered: `${references}${note}`,
    ...(notEmbedded === undefined ? {} : { notEmbedded }),
  };
}

function generateSinglePrompt(
  params: GeneratePromptParams,
  skillSection: string,
  publication?: ParentPublication,
  batchScope?: string[],
  batchIndex?: number,
  totalBatches?: number
): string {
  const { type, scope, sessionId, taskId, omitOperatingEnvelope, intent } = params;
  const readOnlyIntent = params.workerTarget ? workerReadOnly(params) : intent === "read-only";
  const hold = authorizedImplementationHold(params);
  const publicationRequired =
    !readOnlyIntent && type !== "review" && type !== "audit" && intent !== "parent-publishes";
  const effectiveScope = batchScope ?? scope;

  if (publication && effectiveScope) {
    const header = `${SESSION_LINE_PREFIX} \`${sessionId}\`, checked out at ${params.sessionDir}.\n\nTask ${normalizeTaskIdForDisplay(taskId)}`;
    const batch = batchIndex ? `\n\n**Batch ${batchIndex} of ${totalBatches}**` : "";
    return markPrompt(
      renderScopedAuthor(params, publication, {
        header,
        batch,
        scope: renderScopeSection(effectiveScope),
        notes: params.scopeNotes ? renderScopeNotesSection(params.scopeNotes) : "",
      }),
      "session"
    );
  }

  const sections: string[] = [];

  const header = renderCommonHeader(params);
  if (batchIndex !== undefined && totalBatches !== undefined) {
    sections.push(`${header}\n\n**Batch ${batchIndex} of ${totalBatches}**`);
  } else {
    sections.push(header);
  }

  // mt#6168: rendered from `params`, so every batch of a batched brief carries the lines.
  if (params.workerTarget) {
    const instructionsFile = params.workerTarget === "claude-code" ? "CLAUDE.md" : "AGENTS.md";
    sections.push(
      [
        `Read ${instructionsFile} in this workspace and confirm the tools actually supplied to this worker.`,
        ...(params.workerTarget === "claude-code" && !readOnlyIntent
          ? [
              "For the first status and history checks use Minsky git_status and git_log. Do not run git or gh through session_exec.",
              "Use the verified workspace guide. For nested guides and new paths, confirm existence with session_list_directory before session_read_file. Do not guess filenames or read missing files.",
            ]
          : []),
        "Verify memory_search and memory_get for any assigned memory lookup.",
        "Report missing access to the parent and keep the task scope and review requirements.",
        "A prepared prompt grants no additional permissions.",
      ].join(" ")
    );
  }
  const directionSection = renderDirectionSection(params.directions, taskId);
  if (directionSection) {
    sections.push(directionSection);
  }

  if (readOnlyIntent) {
    sections.push(renderReadOnlyBoundSection(params.workerTarget !== undefined));
  }

  if (skillSection) {
    sections.push(skillSection);
  }

  if (effectiveScope && effectiveScope.length > 0) {
    sections.push(renderScopeSection(effectiveScope));
  }

  // mt#1279: rendered from `params`, not from the batch slice, so a batched
  // dispatch carries the same scope prose in every batch.
  if (params.scopeNotes && params.scopeNotes.trim().length > 0) {
    sections.push(renderScopeNotesSection(params.scopeNotes));
  }

  // mt#5784: per batch, so each batch lists only the rules for its own files.
  // Include the workspace's scoped guidance for explicit recipients as well as Claude Code.
  const scopedRules =
    params.harness === "claude-code" || params.workerTarget !== undefined
      ? renderScopedRulesSection(
          params.sessionDir,
          effectiveScope,
          readOnlyIntent || type === "review" || type === "audit",
          params.scopedRuleLoader
        )
      : "";
  if (scopedRules) {
    sections.push(scopedRules);
  }

  if (type === "review") {
    sections.push(`
## Review Instructions

Report findings as structured output. Do NOT make any changes.`);
    if (!omitOperatingEnvelope) {
      sections.push(renderSubagentOperatingEnvelope(sessionId, taskId, /* readOnly */ true));
    }
    if (!params.workerTools || params.workerTools.shell) sections.push(renderToolingNote(false));
    return markPrompt(sections.join("\n"), "session");
  }

  if (type === "audit") {
    sections.push(`
## Audit Instructions

Verify the merged changes against the task spec. For each success criterion, check whether the code actually delivers it. Report structured findings as:
- **Met** — criterion satisfied, with file:line evidence
- **Not met** — criterion not delivered
- **Not applicable** — criterion stale or already satisfied`);
    if (!omitOperatingEnvelope) {
      sections.push(renderSubagentOperatingEnvelope(sessionId, taskId, /* readOnly */ true));
    }
    if (!params.workerTools || params.workerTools.shell) sections.push(renderToolingNote(false));
    return markPrompt(sections.join("\n"), "session");
  }

  if (type === "refactor") {
    sections.push(`
## Coherence Verification

After making changes, re-read each modified file end-to-end and verify: no stale comments, no dead exports, no orphan code.`);
  }

  if (type === "cleanup" && !hold?.steps.includes("commit") && !hold?.steps.includes("push")) {
    sections.push(`
## Batching Guidance

For large scopes, commit after each batch of ~10 files rather than all at once.`);
  }

  if (!omitOperatingEnvelope) {
    sections.push(renderSubagentOperatingEnvelope(sessionId, taskId, readOnlyIntent, hold));
  }

  const intermediateBatch =
    !readOnlyIntent &&
    batchIndex !== undefined &&
    totalBatches !== undefined &&
    batchIndex < totalBatches;
  const withholdCommit = hold?.steps.includes("commit") ?? false;
  const withholdPush = hold?.steps.includes("push") ?? false;

  if (intermediateBatch && !withholdCommit && !withholdPush) {
    sections.push(`
## Intermediate Commit

Commit this batch before proceeding to the next.
- Tool: \`mcp__minsky__session_commit\`
- Parameters: \`sessionId: "${sessionId}"\`, \`all: true\``);
  } else if (intermediateBatch && !withholdCommit && withholdPush) {
    sections.push(`
## Intermediate Commit

Commit this batch locally before proceeding to the next. Do not call \`session_commit\`: that tool also pushes. Leave the branch unpushed.`);
  } else {
    if (!params.workerTools || params.workerTools.shell)
      sections.push(renderSessionExecNote(taskId));
    // mt#2865: a read-only-intent dispatch never gets commit/PR instructions
    // — those tools are structurally denied by the write-gate guard while
    // the declaration is live, so instructing the agent to use them would
    // just produce a guaranteed-to-fail retry loop.
    if (!readOnlyIntent) {
      sections.push(renderCommitInstructions(sessionId, taskId, hold));
    }
  }

  if (hold) {
    sections.push(renderAuthorizedHoldSection(hold));
  }
  if (!params.workerTools || params.workerTools.shell) {
    sections.push(renderToolingNote(publicationRequired, hold));
  }
  return markPrompt(sections.join("\n"), "session");
}

function launchRole({ type, intent, workerTarget }: GeneratePromptParams): string | undefined {
  if (workerTarget === "antigravity") return undefined;
  if (workerTarget === "codex") {
    return workerReadOnly({ intent, type }) ? "explorer" : "worker";
  }
  return PROMPT_TYPE_TO_AGENT_TYPE[type];
}

export function generateSubagentPrompt(params: GeneratePromptParams): GeneratePromptResult {
  refuseUnauthorizedImplementationHold(params);
  const { type, scope } = params;
  const harness = params.harness ?? detectAgentHarness();
  const workspacePath = params.workspacePath ?? process.cwd();
  const skillLoader = params.skillLoader ?? defaultSkillLoader;
  const publication = publicationForPrompt(params);
  const agentType =
    publication && params.workerTarget ? scopedRole(params.workerTarget) : launchRole(params);

  // Legacy dispatch signals the worker start here. A plan may never be launched.
  if (!params.workerTarget) {
    const workerStarting =
      params.workerStarting ?? ((dir: string) => defaultScopedRuleDelivery().workerStarting(dir));
    workerStarting(params.sessionDir);
  }

  const { nameSkills } = params;
  // A scoped author cannot load the implementer role or its publication skills.
  const skillPlan: SkillSectionPlan = publication
    ? { rendered: "", skillsEmbedded: [] }
    : planSkillSection(
        type,
        harness,
        workspacePath,
        skillLoader,
        nameSkills,
        params.workerTarget !== undefined
      );
  const resolvedParams = { ...params, harness };

  const needsBatching = scope && scope.length > SCOPE_WARNING_THRESHOLD;

  if (needsBatching) {
    const scopeWarning = `Scope has ${scope.length} files (exceeds ${SCOPE_WARNING_THRESHOLD}). Using batching into chunks of ${BATCH_SIZE} files for subagent capacity.`;

    const chunks: string[][] = [];
    for (let i = 0; i < scope.length; i += BATCH_SIZE) {
      chunks.push(scope.slice(i, i + BATCH_SIZE));
    }
    const totalBatches = chunks.length;

    let firstBatchPrompt = "";

    const batches: GeneratePromptResult[] = chunks.map((chunk, idx) => {
      const batchIndex = idx + 1;
      const files = publication?.files.slice(idx * BATCH_SIZE, (idx + 1) * BATCH_SIZE);
      const create = publication && files && creationsIn(publication, files);
      const part = publication &&
        files && {
          intent: publication.intent,
          workerTestFiles: publication.workerTestFiles,
          files,
          ...(create && { workerNewFiles: create }),
        };
      const prompt = generateSinglePrompt(
        resolvedParams,
        skillPlan.rendered,
        part,
        chunk,
        batchIndex,
        totalBatches
      );
      if (batchIndex === 1) {
        firstBatchPrompt = prompt;
      }
      return {
        prompt,
        ...(part && { publication: part }),
        harness,
        agentType,
        skillsEmbedded: skillPlan.skillsEmbedded,
        ...(skillPlan.notEmbedded === undefined
          ? {}
          : { skillsNotEmbedded: skillPlan.notEmbedded }),
        suggestedModel: params.model ?? DEFAULT_DISPATCH_MODEL_ID,
        batchIndex,
        totalBatches,
        scopeWarning,
      };
    });

    return {
      prompt: firstBatchPrompt,
      ...(publication && { publication: batches[0]?.publication }),
      harness,
      agentType,
      skillsEmbedded: skillPlan.skillsEmbedded,
      ...(skillPlan.notEmbedded === undefined ? {} : { skillsNotEmbedded: skillPlan.notEmbedded }),
      suggestedModel: params.model ?? DEFAULT_DISPATCH_MODEL_ID,
      scopeWarning,
      batches,
    };
  }

  const prompt = generateSinglePrompt(resolvedParams, skillPlan.rendered, publication);

  return {
    prompt,
    ...(publication && { publication }),
    harness,
    agentType,
    skillsEmbedded: skillPlan.skillsEmbedded,
    ...(skillPlan.notEmbedded === undefined ? {} : { skillsNotEmbedded: skillPlan.notEmbedded }),
    suggestedModel: params.model ?? DEFAULT_DISPATCH_MODEL_ID,
  };
}
