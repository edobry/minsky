/**
 * tasks.peer.evidence — grouped read-only collision evidence (mt#6942).
 */
import { z } from "zod";
import { defineCommand, CommandCategory } from "../../command-registry";
import type { SqlCapablePersistenceProvider } from "@minsky/domain/persistence/types";
import { readTaskPeerEvidence } from "@minsky/domain/tasks/task-peer-evidence/assemble";
import { createDrizzleTaskPeerEvidencePort } from "@minsky/domain/tasks/task-peer-evidence/drizzle-port";
import { MAX_TASK_PEER_EVIDENCE_BATCH } from "@minsky/domain/tasks/task-peer-evidence/constants";
import { CLAIMS_NOTE } from "./claims-command";
import { log } from "@minsky/shared/logger";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";

/** CLI positional / comma-separated; MCP passes a string array. */
export function normalizeTaskIdsParam(taskIds: string | string[]): string[] {
  const parts = (Array.isArray(taskIds) ? taskIds : [taskIds]).flatMap((chunk) => chunk.split(","));
  return parts.map((s) => s.trim()).filter((s) => s.length > 0);
}

const peerEvidenceParams = {
  taskIds: {
    schema: z.union([z.string().min(1), z.array(z.string()).min(1)]),
    description:
      "One or more task identifiers to check (aliases allowed). " +
      `At most ${MAX_TASK_PEER_EVIDENCE_BATCH} are read per call; extras set batchTruncated.`,
    required: true,
  },
  staleThresholdMs: {
    schema: z.number().optional(),
    description: "Claim staleness window in milliseconds (default: presence TTL).",
    required: false,
  },
  eventsPerTask: {
    schema: z.number().int().positive().max(500).optional(),
    description: "Per-task event page size (default 50; max 500).",
    required: false,
  },
  workspacesPerTask: {
    schema: z.number().int().positive().max(200).optional(),
    description: "Per-task workspace rows (default 20).",
    required: false,
  },
  projectScope: {
    schema: z.string().uuid().optional(),
    description: "Optional project uuid — scopes workspace rows only.",
    required: false,
  },
} as const;

export function createTasksPeerEvidenceCommand(getPersistenceProvider: () => unknown) {
  return defineCommand({
    id: "tasks.peer.evidence",
    category: CommandCategory.TASKS,
    name: "evidence",
    description:
      "Read grouped peer evidence (claims, task-related events, workspaces) for several " +
      "candidate tasks in one call. Read-only: does not refresh presence or authorize action.",
    readsPresence: true,
    parameters: peerEvidenceParams,

    async execute(params) {
      const taskIds = normalizeTaskIdsParam(params.taskIds);
      if (taskIds.length === 0) {
        return {
          note: CLAIMS_NOTE,
          guidance: "",
          asOf: new Date().toISOString(),
          entries: [],
          storageOperations: 0,
          error: "taskIds must include at least one identifier",
        };
      }
      try {
        const provider = getPersistenceProvider() as SqlCapablePersistenceProvider | undefined;
        if (!provider?.getDatabaseConnection) {
          log.debug("[tasks.peer.evidence] No SQL persistence provider available");
          const empty = await readTaskPeerEvidence(taskIds, {
            readClaimsBatch: async () => ({
              available: false,
              error: "persistence unavailable",
              bySubject: new Map(),
              operations: 0,
            }),
            readEventsBatch: async () => ({
              available: false,
              error: "persistence unavailable",
              byTask: new Map(),
              truncatedByTask: new Map(),
              operations: 0,
            }),
            readWorkspacesBatch: async () => ({
              available: false,
              error: "persistence unavailable",
              byTask: new Map(),
              truncatedByTask: new Map(),
              operations: 0,
            }),
          });
          return { note: CLAIMS_NOTE, ...empty };
        }

        const db = await provider.getDatabaseConnection();
        if (!db) {
          log.debug("[tasks.peer.evidence] DB connection unavailable");
          const empty = await readTaskPeerEvidence(taskIds, {
            readClaimsBatch: async () => ({
              available: false,
              error: "database unavailable",
              bySubject: new Map(),
              operations: 0,
            }),
            readEventsBatch: async () => ({
              available: false,
              error: "database unavailable",
              byTask: new Map(),
              truncatedByTask: new Map(),
              operations: 0,
            }),
            readWorkspacesBatch: async () => ({
              available: false,
              error: "database unavailable",
              byTask: new Map(),
              truncatedByTask: new Map(),
              operations: 0,
            }),
          });
          return { note: CLAIMS_NOTE, ...empty };
        }

        const port = createDrizzleTaskPeerEvidencePort(db);
        const result = await readTaskPeerEvidence(taskIds, port, {
          staleThresholdMs: params.staleThresholdMs,
          eventsPerTask: params.eventsPerTask,
          workspacesPerTask: params.workspacesPerTask,
          projectScope: params.projectScope,
        });
        return { note: CLAIMS_NOTE, ...result };
      } catch (err: unknown) {
        log.warn("[tasks.peer.evidence] read failed", {
          error: getLoggableErrorSummary(err),
        });
        return {
          note: CLAIMS_NOTE,
          guidance: "",
          asOf: new Date().toISOString(),
          entries: [],
          storageOperations: 0,
          error: getLoggableErrorSummary(err),
        };
      }
    },
  });
}
