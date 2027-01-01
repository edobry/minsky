/**
 * What a cloud worker may call through the Cockpit (mt#7148), shared by the route
 * (`src/cockpit/routes/cloud-worker.ts`) and the worker's command
 * (`scripts/cloud-workspace/minsky.ts`).
 *
 * No import, because the command runs on machines without installed packages.
 *
 * Creating tasks, starting workspaces and merging stay with the chat that gave the work, where
 * its own checks run. Files, commands and Git are the worker's own.
 */

export const CLOUD_WORKER_TOOLS = [
  "tasks_get",
  "tasks_spec_get",
  "tasks_search",
  "tasks_list",
  "tasks_children",
  "tasks_parent",
  "tasks_status_get",
  "refs_status",
  "memory_search",
  "memory_get",
  "rules_get",
  "rules_search",
  "knowledge_search",
  "knowledge_fetch",
  "asks_get",
  "asks_list",
  "session_get",
  "session_pr_get",
  "session_pr_checks",
  "session_pr_wait-for-review",
  "session_pr_review_context",
  "changeset_get",
  "tasks_spec_patch",
  "tasks_spec_search_replace",
  "memory_create",
  "memory_patch",
  "asks_create",
  "session_update",
  "session_pr_create",
  "session_pr_edit",
] as const;

/** The route's path, before the tool's name. */
export const CLOUD_WORKER_TOOLS_PATH = "/api/cloud-worker/tools/";
