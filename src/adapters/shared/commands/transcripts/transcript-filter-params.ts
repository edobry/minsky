/**
 * Filter and scope parameters shared by the `transcripts.search`,
 * `transcripts.search-text` and `transcripts.similar` commands.
 *
 * Declared once, like `projectionParam` and `conversationIdParam`, so the tools cannot drift
 * on a default or a description. Parameter names, types, defaults and descriptions are part
 * of each tool's MCP schema, so they are written out here exactly as the commands exposed
 * them before they were shared. Each is a function, not a constant, so a command lists its
 * parameters in its own order and gets a fresh object.
 */

import { z } from "zod";

/** Maximum number of results to return; defaults to 10. */
export function limitParam() {
  return {
    schema: z.number().int().positive(),
    description: "Maximum number of results to return (default 10)",
    required: false,
    defaultValue: 10,
  };
}

/** Restrict results to turns by role. */
export function roleParam() {
  return {
    schema: z.enum(["user", "assistant"]),
    description: "Filter to turns by role: 'user' or 'assistant'",
    required: false,
  };
}

/** Restrict results by who authored the turn's user text. */
export function originKindParam() {
  return {
    schema: z.string(),
    description:
      "Filter by who authored the turn's user text: 'human' for operator speech only, or a " +
      "harness kind ('compact_summary', 'harness_meta', 'task_notification', 'peer', 'sdk'). " +
      'NOT the same axis as `role`: `role: "user"` only means the turn HAS user text, and ' +
      "43.5% of such turns are harness-written (mt#4289). Each result carries `userOrigin`.",
    required: false,
  };
}

/** Lower bound on the turn's own timestamp. */
export function fromParam() {
  return {
    schema: z.string(),
    description: "ISO date string — include only turns whose own timestamp is on/after this date",
    required: false,
  };
}

/** Upper bound on the turn's own timestamp. */
export function toParam() {
  return {
    schema: z.string(),
    description: "ISO date string — include only turns whose own timestamp is on/before this date",
    required: false,
  };
}

/** Opt out of the default scoping to the resolved current project. */
export function allProjectsParam() {
  return {
    schema: z.boolean(),
    description:
      "Return results across all projects (default: scoped to the resolved current project, mt#2417)",
    required: false,
    defaultValue: false,
  };
}

/** Workspace path whose project scopes the read. */
export function workspaceParam() {
  return {
    schema: z.string().optional(),
    description:
      "Workspace path whose project scopes this read; defaults to the process cwd (mt#5155)",
    required: false,
  };
}
