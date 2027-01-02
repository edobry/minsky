/**
 * Task Command Parameters
 *
 * Consolidated parameter definitions for all task commands.
 * Extracted from tasks.ts as part of modularization effort.
 */
import { z } from "zod";
import { type CommandParameterMap } from "../../command-registry";
import { CommonParameters, TaskParameters } from "../../common-parameters";

/**
 * Common task identification parameters (using shared parameters)
 */
export const taskIdParam = {
  taskId: TaskParameters.taskId,
};

/**
 * Common backend/context parameters (using shared parameters)
 */
export const taskContextParams = {
  repo: CommonParameters.repo,
  workspace: CommonParameters.workspace,
  session: CommonParameters.session,
  backend: CommonParameters.backend,
};

/**
 * Common output format parameters (using shared parameters)
 */
export const outputFormatParams = {
  json: CommonParameters.json,
};

/**
 * Task status parameter with validation (using shared parameters)
 */
export const taskStatusParam = {
  status: TaskParameters.status,
};

/**
 * Task creation parameters (using shared parameters)
 */
export const taskCreationParams = {
  title: TaskParameters.title,
  spec: TaskParameters.spec,
  force: CommonParameters.force,
  githubRepo: {
    schema: z.string(),
    description:
      "GitHub repository override in 'owner/repo' format (only for github-issues backend)",
    required: false,
  },
  dependsOn: {
    schema: z.union([z.string(), z.array(z.string())]).optional(),
    description: "Task ID(s) this task depends on (e.g., 'mt#123' or ['mt#123', 'mt#456'])",
    required: false,
  },
  parent: {
    schema: z.string().optional(),
    description: "Parent task ID — makes this a subtask (e.g., 'mt#237')",
    required: false,
  },
  tag: {
    schema: z.union([z.string(), z.array(z.string())]).optional(),
    description:
      "Tags/labels for thematic batching (can be repeated, e.g., --tag di-cleanup --tag test-quality)",
    required: false,
  },
  // Validated enum (mt#3010 — this was a raw z.string().optional(), the one
  // create-time gap in kind governance: every OTHER kind param in this file
  // already used the validated TaskParameters.kind, so an unknown kind here
  // was accepted by the schema and silently fell back to "implementation" at
  // getWorkflow() time instead of being rejected at create time).
  kind: TaskParameters.kind,
};

/**
 * Task filtering parameters (using shared parameters)
 */
export const taskFilterParams = {
  all: TaskParameters.all,
  status: TaskParameters.status,
  filter: TaskParameters.filter,
  limit: TaskParameters.limit,
  // Workflow-kind filter (mt#2762). Reuses TaskParameters.kind (validated against
  // the workflow registry) so CLI/MCP surfaces share the same enum as tasks_edit.
  kind: TaskParameters.kind,
  tag: {
    schema: z.union([z.string(), z.array(z.string())]).optional(),
    description:
      "Filter by tag (can be repeated for multiple tags, e.g., --tag di-cleanup --tag test-quality)",
    required: false,
  },
  // Optional time window filters for list/get style commands
  since: {
    schema: z.string(),
    description: "Only include tasks updated on/after this time (YYYY-MM-DD or 7d/24h/30m)",
    required: false,
  },
  until: {
    schema: z.string(),
    description: "Only include tasks updated on/before this time (YYYY-MM-DD or 7d/24h/30m)",
    required: false,
  },
  hierarchical: {
    schema: z.boolean().default(false),
    description: "Group subtasks under their parent tasks in a tree view",
    required: false,
  },
  showDeps: {
    schema: z.boolean().default(false),
    description: "Show dependency status (READY/BLOCKED) for each task",
    required: false,
  },
  showAttention: {
    schema: z.boolean().default(false),
    description:
      "Include per-task attention cost rollup in the output (ADR-008 §Attention accounting)",
    required: false,
  },
  allProjects: {
    schema: z.boolean().optional(),
    description:
      "Return tasks from all projects (disable project-scope filtering; ADR-021, mt#2416)",
    required: false,
  },
};

/**
 * Task specification parameters
 */
const SECTION_DESCRIPTION =
  'First section whose heading starts with the given text, ignoring case. Use "Summary" or ' +
  '"## Summary". Surrounding whitespace is ignored. If you copy extra spaces after ##, ' +
  "matching tries that spacing first. For a ### subheading, request its parent.";

export const taskSpecParams = {
  section: {
    schema: z.string().describe(SECTION_DESCRIPTION),
    description: SECTION_DESCRIPTION,
    required: false,
  },
};

/**
 * Task deletion parameters (using shared parameters)
 */
export const taskDeletionParams = {
  force: CommonParameters.force,
};

/**
 * Task editing parameters
 */
export const taskEditParams = {
  title: {
    schema: z.string(),
    description: "New title for the task",
    required: false,
  },
  spec: {
    schema: z.boolean().default(false),
    description: "Edit task specification content (opens editor or reads from stdin)",
    required: false,
    // mt#6189: an agent cannot use an editor, so the tool list does not offer this.
    mcpHidden: true,
  },
  specFile: {
    schema: z.string(),
    description: "Path to file containing new task specification content",
    required: false,
  },
  specContent: {
    schema: z.string(),
    description: "New specification content (completely replaces existing)",
    required: false,
  },
  tag: {
    schema: z.union([z.string(), z.array(z.string())]).optional(),
    description:
      "Set tags (replaces existing tags, can be repeated, e.g., --tag di-cleanup --tag test-quality)",
    required: false,
  },
  kind: TaskParameters.kind,
  execute: {
    schema: z.boolean().default(false),
    description: "Execute the changes (default is dry-run preview)",
    required: false,
  },
  accounting: {
    schema: z.union([z.string(), z.array(z.string()), z.record(z.string(), z.string())]).optional(),
    description:
      "Only after a refusal: a new text that loses an open criterion, or adds a block that overrules the criteria or parks the task, is refused and lists each line with a short id. " +
      'Repeat the call with one entry per id: {"a1b2": "dropped: <why>"}, or on the command line --accounting "a1b2=dropped: <why>" (can be repeated). ' +
      'Entries: "delivered: <where>", "moved: <open task id>", "dropped: <why>", "reworded: <new line>", "kept" for a block.',
    required: false,
  },
};

/**
 * Index embeddings parameters
 */
export const tasksIndexEmbeddingsParams = {
  // Optional single-task target. mt#2741: canonical name is `taskId` (tasks_*
  // family convention); `task` is kept as a back-compat alias. Both optional —
  // absent => index all tasks up to `limit`. Resolved `taskId ?? task` in the handler.
  taskId: {
    schema: z.string(),
    description: "Single-task target: index just this task (prefer over the `task` alias)",
    required: false,
  },
  task: CommonParameters.task,
  reindex: {
    schema: z.boolean().default(false),
    description: "Force re-embedding even if up-to-date",
    required: false,
  },
  concurrency: {
    schema: z.number().int().positive().default(4),
    description: "Number of tasks to index in parallel",
    required: false,
  },
  limit: {
    schema: z.number().int().positive().default(10),
    description: "Max number of tasks to index (to avoid heavy costs)",
    required: false,
  },
  ...taskContextParams,
  ...outputFormatParams,
} satisfies CommandParameterMap;

/**
 * Similarity parameters (taskId + limit/threshold)
 */
export const tasksSimilarParams = {
  ...taskIdParam,
  limit: {
    schema: z.number().int().positive().default(10),
    description: "Max number of results",
    required: false,
  },
  threshold: {
    schema: z.number().optional(),
    description: "Optional similarity threshold (higher is more similar)",
    required: false,
  },
  details: {
    schema: z.boolean().default(false),
    description: "Show detailed output including scores and diagnostics",
    required: false,
  },
  // mt#3305: same filter surface as tasks.search. These two commands are one
  // operation behind two doors (`similarToTask` turns a task into query text and
  // delegates to `searchByText`); a param present on one and absent on the other
  // is exactly the drift that produced this task's defects — `all` did not exist
  // here at all, so `tasks_similar` could not be asked to include shipped work
  // by any argument.
  //
  // The DEFAULT still differs on purpose: tasks.search excludes terminal
  // statuses (browse), tasks.similar includes them (dedupe — "does this already
  // exist?"). See TasksSimilarCommand.execute.
  all: TaskParameters.all,
  status: TaskParameters.status,
  kind: TaskParameters.kind,
  // mt#2795: declared for parity with tasks.search (the mt#2779 R1 review
  // flagged the gap). Description overrides the generic "Suppress output" —
  // this flag only silences stderr diagnostics, never the result output
  // (PR #1944 R1).
  quiet: {
    ...CommonParameters.quiet,
    description: "Suppress the degraded-search warning on stderr (results are unaffected)",
  },
  // mt#2939: project scoping is applied by default (ADR-021, mirroring
  // tasks.list's allProjects flag); this is the explicit cross-project opt-out.
  allProjects: {
    schema: z.boolean().optional(),
    description:
      "Return similar tasks from all projects (disable project-scope filtering; ADR-021, mt#2939)",
    required: false,
  },
  ...taskContextParams,
  ...outputFormatParams,
} satisfies CommandParameterMap;

/**
 * Search-by-text parameters
 */
export const tasksSearchParams = {
  query: {
    schema: z.string(),
    description: "Natural language query",
    required: true,
  },
  limit: {
    schema: z.number().int().positive().default(10),
    description: "Max number of results",
    required: false,
  },
  threshold: {
    schema: z.number().optional(),
    description: "Optional similarity threshold (higher is more similar)",
    required: false,
  },
  details: {
    schema: z.boolean().default(false),
    description: "Show human-friendly diagnostic details (embedding model, length, ANN rows)",
    required: false,
  },
  // Add filtering options consistent with tasks list
  all: TaskParameters.all,
  status: TaskParameters.status,
  // Workflow-kind filter (mt#2762), consistent with tasks list / tasks available.
  kind: TaskParameters.kind,
  // Support suppressing progress output. Same accuracy override as
  // tasks.similar's quiet (PR #1944 R1): stderr diagnostics only.
  quiet: {
    ...CommonParameters.quiet,
    description:
      "Suppress progress and degraded-search warnings on stderr (results are unaffected)",
  },
  // mt#2939: project scoping is applied by default (ADR-021, mirroring
  // tasks.list's allProjects flag); this is the explicit cross-project opt-out.
  allProjects: {
    schema: z.boolean().optional(),
    description:
      "Return matching tasks from all projects (disable project-scope filtering; ADR-021, mt#2939)",
    required: false,
  },
  ...taskContextParams,
  ...outputFormatParams,
} satisfies CommandParameterMap;

// Combined parameter sets for each command

/**
 * Parameters for tasks status get command
 */
export const tasksStatusGetParams = {
  ...taskIdParam,
  ...taskContextParams,
  ...outputFormatParams,
} satisfies CommandParameterMap;

/**
 * Parameters for tasks status set command
 */
export const tasksStatusSetParams = {
  ...taskIdParam,
  ...taskStatusParam,
  accounting: {
    schema: z.union([z.string(), z.array(z.string()), z.record(z.string(), z.string())]).optional(),
    description:
      "Only after a refusal: DONE or CLOSED with open boxes is refused and lists each box with a short id; BLOCKED asks for one line. " +
      'Repeat the call with {"rest": "delivered: <where>"} when everything open was delivered, and name dropped or moved boxes by id: {"a1b2": "dropped: <why>", "c3d4": "moved: <open task id>"}. ' +
      "An id that names no open box is refused. " +
      'A duplicate, and nothing else: {"rest": "duplicate: <task id>"}. BLOCKED, both parts: {"blocked": "<what it waits for>; <who picks it up>"}.',
    required: false,
  },
  ...taskContextParams,
  ...outputFormatParams,
} satisfies CommandParameterMap;

/**
 * The caller's conversation, for the commands that show direction lines once
 * per conversation (mt#6168). Server-injected over MCP
 * (`CALLER_ACTOR_ID_TOOL_NAMES` in src/mcp/server.ts) and overwritten there, so
 * it cannot be passed by hand; absent on the CLI, where the lines always show.
 */
const directionCallerParam = {
  callerActorId: {
    schema: z.string(),
    description:
      "The caller's resolved agentId (ADR-006). The direction lines of a task are shown once " +
      "per conversation and home task, and this names the conversation. Server-injected from " +
      "the resolved MCP identity (src/mcp/server.ts); not supplied by hand, and any " +
      "hand-supplied value is overwritten there. Absent on the CLI path.",
    required: false,
    cliHidden: true,
    mcpHidden: true,
  },
} satisfies CommandParameterMap;

/** Keep the read and READY surfaces in sync with the literal transcript check. */
export const CODEX_SPEC_READ_HELP =
  "Codex: use a separate exec call per literal page 1 through page.total, same task and conversation. " +
  'Replace mt#N in text((await tools.mcp__minsky__tasks_spec_get({taskId:"mt#N",page:1})).content[0].text). ' +
  "Omit section, output directives and other statements. Compare the assembled sha256 to the current spec " +
  "before READY. Restart at 1 on a missing page or change.";

/**
 * Parameters for tasks spec command
 */
export const tasksSpecParams = {
  ...taskIdParam,
  ...taskSpecParams,
  page: {
    schema: z.number().int().positive(),
    description: CODEX_SPEC_READ_HELP,
    required: false,
    cliHidden: true,
  },
  ...taskContextParams,
  ...outputFormatParams,
  ...directionCallerParam,
} satisfies CommandParameterMap;

/**
 * Parameters for tasks spec freshness command (mt#2826)
 */
export const tasksSpecFreshnessParams = {
  ...taskIdParam,
  ...taskContextParams,
  ...outputFormatParams,
} satisfies CommandParameterMap;

/**
 * Parameters for tasks list command
 */
export const tasksListParams = {
  ...taskFilterParams,
  showSizing: {
    schema: z.boolean().optional(),
    description: "Include advisory pre-work scope and demand estimates, with uncertainty in JSON",
    required: false,
  },
  ...taskContextParams,
  ...outputFormatParams,
} satisfies CommandParameterMap;

/**
 * Parameters for tasks get command
 */
export const tasksGetParams = {
  ...taskIdParam,
  ...taskContextParams,
  ...outputFormatParams,
  ...directionCallerParam,
  includeSpec: {
    schema: z.boolean().default(false),
    description: "Include task specification content in the response",
    required: false,
  },
  includeSubtasks: {
    schema: z.boolean().default(false),
    description: "Include subtask summary in the response",
    required: false,
  },
  includeSession: {
    schema: z.boolean().default(false),
    description: "Include associated session info (status, liveness) in the response",
    required: false,
  },
} satisfies CommandParameterMap;

/**
 * Parameters for tasks create command
 */
export const tasksCreateParams = {
  ...taskCreationParams,
  ...taskContextParams,
  ...outputFormatParams,
  duplicateProbeSkip: {
    schema: z.literal("skipped"),
    description:
      "Advisory from the MCP server after matching a skipped standalone duplicate check.",
    required: false,
    cliHidden: true,
    mcpHidden: true,
  },
  callerActorId: {
    schema: z.string(),
    description:
      "The caller's resolved agentId (ADR-006), recorded as by_conversation on a " +
      "work-package's opening transfer entry (ADR-046). Server-injected from the resolved " +
      "MCP identity (src/mcp/server.ts) — not supplied by hand, and any hand-supplied " +
      "value is overwritten there. Absent on the CLI path, which resolves identity from " +
      "the harness environment instead. Unused for every other kind.",
    required: false,
    cliHidden: true,
    mcpHidden: true,
  },
} satisfies CommandParameterMap;

/**
 * Parameters for tasks delete command
 */
export const tasksDeleteParams = {
  ...taskIdParam,
  ...taskDeletionParams,
  ...taskContextParams,
  ...outputFormatParams,
} satisfies CommandParameterMap;

/**
 * Parameters for tasks edit command
 */
export const tasksEditParams = {
  ...taskIdParam,
  ...taskEditParams,
  ...taskContextParams,
  ...outputFormatParams,
} satisfies CommandParameterMap;

/**
 * Bulk edit parameters (mt#2819). Deliberately narrower than tasksEditParams:
 * bulk mode supports kind reclassification + tag add/remove only — no
 * title/spec (per-task content, not meaningfully bulk-able) and no status
 * (owned by the status machine and its guards).
 */
export const tasksBulkEditParams = {
  ids: {
    schema: z.union([z.string(), z.array(z.string())]),
    description:
      "Explicit task ids to edit (array, or comma-separated string). Backend-qualified ids " +
      "(e.g. mt#123, md#456), same format as taskId elsewhere; bare numbers are not accepted.",
    required: true,
  },
  kind: TaskParameters.kind,
  addTag: {
    schema: z.string().optional(),
    description: "Tag to add to every target task",
    required: false,
  },
  removeTag: {
    schema: z.string().optional(),
    description: "Tag to remove from every target task",
    required: false,
  },
  execute: {
    schema: z.boolean().default(false),
    description:
      "Apply the approved change set (default is dry-run preview; requires the dry-run token)",
    required: false,
  },
  token: {
    schema: z.string().optional(),
    description: "Dry-run token binding the approved change set (required with execute)",
    required: false,
  },
  ...taskContextParams,
  ...outputFormatParams,
} satisfies CommandParameterMap;

// mt#2795: the former `tasksMigrateParams` export (md#429 importer era) was a
// dead map — zero consumers anywhere in src/ (tasks.migrate-backend declares
// its own map in migrate-backend-command.ts). Removed by the
// declared-but-unread param audit.
