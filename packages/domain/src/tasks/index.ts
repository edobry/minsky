// Barrel exports for task domain (TS source)

// Re-export command-layer functions (used by CLI/MCP adapters)
export {
  TASK_STATUS,
  getTaskFromParams,
  getTaskStatusFromParams,
  setTaskStatusFromParams,
  listTasksFromParams,
  createTaskFromParams,
  createTaskFromTitleAndSpec,
  updateTaskFromParams,
  updateTaskSpecFromParams,
  getTaskSpecContentFromParams,
  deleteTaskFromParams,
} from "../tasks";

export type { TaskServiceDeps } from "../tasks";

// Re-export service interfaces/factory
export type { TaskServiceInterface, TaskSpecContentResult } from "./taskService";
export { createConfiguredTaskService } from "./taskService";

// Optionally expose pure helpers (kept minimal to avoid surface changes)
export {
  getTaskById,
  getNextTaskId,
  filterTasks,
  parseTaskSpecFromMarkdown,
  formatTaskSpecToMarkdown,
  isValidTaskStatus,
} from "./taskFunctions";

// Export read-only interfaces for ADR-004 validate() phase
export type { ReadonlyTaskService } from "./readonly-interfaces";

// Spec-freshness recheck (mt#2826) — pure detection core
export { checkSpecFreshness } from "./spec-freshness";
export type {
  SpecFreshnessBaseline,
  SpecFreshnessDeps,
  SpecFreshnessDriftEntry,
  SpecFreshnessRefLookup,
  SpecFreshnessResult,
} from "./spec-freshness";
