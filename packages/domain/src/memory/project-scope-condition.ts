/**
 * Project-scope WHERE condition for the `memories` table.
 *
 * Matches memories belonging to `projectScope` PLUS memories whose scope says they are not
 * bound to any project. `project_id = <uuid>` alone is not that predicate: it excludes every
 * `user` and `cross_project` memory, because those are stored with a NULL `project_id` by
 * design. Filtering them out is the opposite of what the scope values mean.
 *
 * Shared by MemoryService's read paths and the cockpit `/memories` widgets so they cannot
 * drift. Lives in its own module (rather than memory-service.ts) so the widgets can import it
 * without pulling in MemoryService's dependency graph.
 */

import { eq, inArray, or } from "drizzle-orm";
import {
  memoriesTable,
  PROJECT_AGNOSTIC_MEMORY_SCOPES,
} from "../storage/schemas/memory-embeddings";

export function scopedToProject(projectScope: string) {
  return or(
    eq(memoriesTable.projectId, projectScope),
    inArray(memoriesTable.scope, PROJECT_AGNOSTIC_MEMORY_SCOPES)
  );
}
