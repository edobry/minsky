/**
 * MCP adapter for memory commands
 */
import { z } from "zod";
import {
  MEMORY_SCOPES,
  MEMORY_TYPE_VALUES,
  type MemorySearchIssue,
} from "@minsky/domain/memory/types";
import { log } from "@minsky/shared/logger";
import type { CommandMapper } from "../../mcp/command-mapper";
import {
  type McpSharedCommandConfig,
  registerMemoryCommandsWithMcp,
} from "./shared-command-integration";

const timestamp = z.union([
  z.date(),
  z.string().refine((value) => {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) && date.toISOString() === value;
  }),
]);

// Only complete, current hits are eligible for omission. History params and any
// incomplete hit still use the full wire shape. Documented page-level issues such
// as index-gap do not, by themselves, make an otherwise complete page incomplete.
const currentRecord = z.strictObject({
  id: z.uuid(),
  shortId: z.string().optional(),
  name: z.string().trim().min(1),
  description: z.string().trim().min(1),
  content: z.string(),
  type: z.enum(MEMORY_TYPE_VALUES),
  scope: z.enum(MEMORY_SCOPES),
  projectId: z.string().nullable(),
  tags: z.array(z.string()),
  sourceAgentId: z.string().nullable(),
  sourceSessionId: z.string().nullable(),
  confidence: z.number().nullable(),
  metadata: z.record(z.string(), z.unknown()).nullable(),
  associations: z.record(z.string(), z.array(z.string())),
  supersededBy: z.null(),
  createdAt: timestamp,
  updatedAt: timestamp,
  lastAccessedAt: timestamp.nullable(),
  accessCount: z.number().int().nonnegative(),
});
/** Page-level warnings where every returned hit is still complete — see docs/memory-staleness-annotation.md. */
const modelViewCompatibleIssues = [
  "index-gap",
  "candidate-limit",
  "eligibility-changed",
] as const satisfies readonly MemorySearchIssue[];

const documentedSearchIssue = z.enum(modelViewCompatibleIssues);

const completeSearch = z.strictObject({
  results: z
    .array(
      z.strictObject({
        record: currentRecord,
        score: z.number().min(0).max(1),
        staleness: z.record(z.string(), z.unknown()).optional(),
      })
    )
    .min(2),
  backend: z.enum(["embeddings", "lexical"]),
  degraded: z.literal(false),
  issue: documentedSearchIssue.optional(),
});

function supported(value: unknown): value is z.infer<typeof completeSearch> {
  // Use validation only as a guard. Preserve original dates, text and metadata.
  return completeSearch.safeParse(value).success;
}

/** Discovery only. Recovery reads the current version, never a historical snapshot. */
export function memorySearchModelView(result: unknown, params: Record<string, unknown>): unknown {
  if (
    params.includeSuperseded === true ||
    params.excludeSuperseded === false ||
    !supported(result)
  ) {
    return result;
  }
  const ids = new Set(result.results.map(({ record }) => record.id.toLowerCase()));
  if (ids.size !== result.results.length) return result;

  let reduced = false;
  const results = result.results.map((hit, index) => {
    if (index === 0 || "staleness" in hit || hit.record.associations.tracksTask?.length) return hit;
    const { content, ...summary } = hit.record;
    // Keep short bodies when even a bare lookup request would consume the saving.
    const marker = { contentOmitted: true };
    const saved = JSON.stringify({ content }).length - JSON.stringify(marker).length;
    if (saved <= JSON.stringify({ id: summary.id }).length) return hit;
    reduced = true;
    return { ...hit, record: { ...summary, ...marker } };
  });
  return reduced ? { ...result, results } : result;
}

/**
 * Registers memory tools with the MCP command mapper.
 *
 * Exposes the 9 memory commands as MCP tools under their canonical
 * `command.id` (the bridge does not add aliases):
 * - `memory.search`: Vector-similarity search across stored memories
 * - `memory.get`: Fetch a memory by id
 * - `memory.list`: List memories with optional filters (e.g., `--unread-or-cold`)
 * - `memory.create`: Create a new memory (validated by the mt#960 rubric)
 * - `memory.update`: Update an existing memory's fields
 * - `memory.delete`: Delete a memory by id
 * - `memory.similar`: Find memories similar to a given one (deduplication)
 * - `memory.supersede`: Mark one memory as superseding another
 * - `memory.lineage`: Walk the supersession chain
 *
 * Some MCP client harnesses MAY rewrite or alias these tool names at their
 * own surface (for example, Claude Code's tool registry transforms a
 * dot-form `command.id` into an `mcp__<server>__<command>` form before
 * presenting it to agents). This bridge does not configure or guarantee
 * any such alias — `command.id` is what's registered with the MCP server.
 *
 * Without this wiring the commands are registered in the shared command
 * registry but the MCP bridge never emits them — same bug class as mt#386
 * (`registerGitTools` missing). See mt#1012's gap-fix scope.
 */
export function registerMemoryTools(
  commandMapper: CommandMapper,
  container?: import("@minsky/domain/composition/types").AppContainerInterface,
  registry?: McpSharedCommandConfig["registry"]
): void {
  log.debug("Registering memory commands via shared command integration");

  registerMemoryCommandsWithMcp(commandMapper, {
    container,
    registry,
    debug: true,
    commandOverrides: {
      "memory.search": {
        // The connector lists the tool description but can omit parameter text.
        description:
          "Search memories. For contentOmitted in modelView, use memory_get. Check warnings. Match id and updatedAt or repeat without modelView. Returns hits with similarity scores. For a web `link`, call `refs_status`.",
        modelView: {
          description: "Discovery only. Read via memory_get by id and verify updatedAt.",
          project: memorySearchModelView,
        },
      },
    },
  });
}
