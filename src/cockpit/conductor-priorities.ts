/** Private project preference. No provider, ownership, task or worker mutation. */
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { and, eq, inArray } from "drizzle-orm";
import type { Application } from "express";
import { z } from "zod";
import {
  createFileAreaOrderStore,
  GroupedPriorityError,
  type AreaOrderStore,
  type PrioritySnapshot,
  type PriorityStore,
} from "@minsky/domain/capacity/area-order-store";
import {
  areaOrderSchema,
  canSaveAreaOrder,
  countAreaTasks,
  registeredAreas,
  type AreaPriorities,
  type AreaTask,
  type RegisteredArea,
} from "@minsky/domain/capacity/area-priorities";
import {
  canProposePolicy,
  policySchema,
  previewPolicy,
  type PriorityEvidence,
} from "@minsky/domain/capacity/chat-priorities";
import { defaultCapacityStateDir } from "@minsky/domain/capacity/live";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { PersistenceUnavailableError } from "@minsky/domain/persistence/unconfigured-provider";
import {
  resolveScopeOutcome,
  type ScopeResolutionOutcome,
} from "@minsky/domain/project/scope-resolver";
import { tasksTable } from "@minsky/domain/storage/schemas/task-embeddings";
import { readRegister, registerPath } from "@minsky/domain/watch/supervisor-register";
import { log } from "../utils/logger";
import {
  CONDUCTOR_PRIORITIES_PATH,
  evaluateConductorAccess,
  type ConductorAccessContext,
  type ConductorAccessRequest,
} from "./conductor-claude-reading";
import { describeServerPersistenceUnavailability, getContextInspectorDb } from "./db-providers";
import { ALL_PROJECTS_PARAM } from "./project-scope";

export interface PrioritySources extends PriorityStore {
  evidence(projectId: string): Promise<PriorityEvidence>;
}

interface PolicyReply {
  readonly saved: PrioritySnapshot;
  readonly effective: ReturnType<typeof previewPolicy>;
  readonly preview?: ReturnType<typeof previewPolicy>;
}

export interface AreaPrioritySources {
  resolve(slug: string): Promise<ScopeResolutionOutcome>;
  areas(): Promise<RegisteredArea[]>;
  tasks(project: string): Promise<AreaTask[]>;
  store: AreaOrderStore;
  priority?: PrioritySources;
}

const project = z
  .string()
  .min(1)
  .refine((name) => name.trim() === name && name !== ALL_PROJECTS_PARAM);
const change = { project, expected: z.string().min(1), policy: policySchema };
const request = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("read-policy"), project }),
  z.strictObject({ action: z.literal("preview-policy"), ...change }),
  z.strictObject({ action: z.literal("save-policy"), ...change }),
  z.strictObject({ action: z.literal("read"), project }),
  z.strictObject({
    action: z.literal("save"),
    project,
    expected: z.string().min(1),
    order: areaOrderSchema,
  }),
]);

const INVALID = { status: 400, body: { status: "invalid" } } as const;
const UNAVAILABLE = { status: 503, body: { status: "unavailable" } } as const;
const CONFLICT = { status: 409, body: { status: "conflict" } } as const;

function reportUnavailable(part: string, error: unknown): null {
  log.warn("[cockpit] Area priorities source unavailable", {
    part,
    errorName: error instanceof Error ? error.name : "unknown",
    // Keep the operator diagnosis in the local log. Other errors can contain task or file data.
    ...(error instanceof PersistenceUnavailableError && { error: getLoggableErrorSummary(error) }),
  });
  return null;
}

async function answerPolicy(
  id: string,
  input: Exclude<z.infer<typeof request>, { action: "read" | "save" }>,
  sources: PrioritySources | undefined
) {
  if (!sources) return UNAVAILABLE;
  let saved = await sources.read(id);
  if (input.action !== "read-policy" && input.expected !== saved.token) return CONFLICT;
  let facts = await sources.evidence(id);
  if (facts.projectId !== id) return UNAVAILABLE;
  if (input.action !== "read-policy") {
    if (!canProposePolicy(saved.policy, input.policy, facts)) return INVALID;
    if (input.action === "preview-policy") {
      return {
        status: 200,
        body: {
          saved,
          effective: previewPolicy(saved.policy, facts),
          preview: previewPolicy(input.policy, facts),
        },
      };
    }
    const result = await sources.save(id, input.expected, input.policy);
    if (!result) return CONFLICT;
    saved = result;
    facts = await sources.evidence(id);
    if (facts.projectId !== id) return UNAVAILABLE;
  }
  return { status: 200, body: { saved, effective: previewPolicy(saved.policy, facts) } };
}

export async function answerPriorities(
  body: unknown,
  deps: AreaPrioritySources
): Promise<{ status: number; body: AreaPriorities | PolicyReply | { status: string } }> {
  const parsed = request.safeParse(body);
  if (!parsed.success) return INVALID;
  const input = parsed.data;
  try {
    // Other widgets can fall back to all projects on a lookup failure. This preference cannot.
    const outcome = await deps
      .resolve(input.project)
      .catch((error) => reportUnavailable("project", error));
    if (!outcome) return UNAVAILABLE;
    if (outcome.kind === "no-row" || outcome.kind === "unidentified") return INVALID;
    if (outcome.kind !== "resolved") {
      log.warn("[cockpit] Area priority project lookup unavailable", { reason: outcome.kind });
      return UNAVAILABLE;
    }
    const id = outcome.projectId;
    if (!z.string().uuid().safeParse(id).success) return INVALID;
    if (input.action !== "read" && input.action !== "save") {
      return await answerPolicy(id, input, deps.priority);
    }
    let current = await deps.store.read(id);
    if (input.action === "save" && current.token !== input.expected) return CONFLICT;
    const areas = await deps.areas().catch((error) => reportUnavailable("register", error));
    if (input.action === "save") {
      if (!canSaveAreaOrder(current.order, input.order, areas)) return INVALID;
      const saved = await deps.store.save(id, input.expected, input.order);
      if (!saved) return CONFLICT;
      current = saved;
    }
    const coverage = areas
      ? await deps
          .tasks(id)
          .then((tasks) => countAreaTasks(areas, tasks))
          .catch((error) => reportUnavailable("tasks", error))
      : null;
    return { status: 200, body: { ...current, areas, coverage } };
  } catch (error) {
    if (error instanceof GroupedPriorityError) {
      return { status: 409, body: { status: "grouped-policy" } };
    }
    reportUnavailable("order", error);
    return UNAVAILABLE;
  }
}

async function readRoster(): Promise<string> {
  const path = registerPath(homedir(), process.env.OWNERS_FILE);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) throw new Error("Expected a regular register file");
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

async function priorityDatabase() {
  const db = await getContextInspectorDb();
  if (!db) throw new PersistenceUnavailableError(await describeServerPersistenceUnavailability());
  return db;
}

const tags = z.array(z.string());
async function readTasks(id: string): Promise<AreaTask[]> {
  const db = await priorityDatabase();
  const rows = await db
    .select({ status: tasksTable.status, tags: tasksTable.tags })
    .from(tasksTable)
    .where(
      and(
        eq(tasksTable.projectId, id),
        eq(tasksTable.backend, "minsky"),
        inArray(tasksTable.status, ["READY", "IN-PROGRESS", "BLOCKED"])
      )
    );
  return rows.map((row) => ({
    status: z.string().parse(row.status),
    tags: tags.parse(JSON.parse(row.tags ?? "[]")),
  }));
}

async function priorityEvidence(projectId: string): Promise<PriorityEvidence> {
  const register = await readRoster()
    .then(readRegister)
    .catch((error) => reportUnavailable("register", error));
  return {
    projectId,
    register,
    now: Date.now(),
    // An owners file is not an authenticated project appointment. Keep every exception
    // unverified until independently supplied evidence is available.
    currentOwner: () => undefined,
    direct: [],
    periods: [],
  };
}

function prioritySources(): AreaPrioritySources {
  const store = createFileAreaOrderStore(defaultCapacityStateDir());
  return {
    resolve: async (slug) =>
      resolveScopeOutcome(
        { kind: "resolved", slug, source: "explicit-flag" },
        await priorityDatabase()
      ),
    areas: async () => registeredAreas(await readRoster()),
    tasks: readTasks,
    store,
    priority: { ...store.priority, evidence: priorityEvidence },
  };
}

export async function answerPrivatePriorities(
  request: ConductorAccessRequest & { body: unknown },
  context: ConductorAccessContext,
  sources: AreaPrioritySources
) {
  if (!evaluateConductorAccess(request, context, CONDUCTOR_PRIORITIES_PATH).allowed) {
    return { status: 403, body: { status: "denied" } };
  }
  return answerPriorities(request.body, sources);
}

export function mountConductorPriorities(
  app: Pick<Application, "post">,
  context: ConductorAccessContext,
  sources: AreaPrioritySources = prioritySources()
): void {
  app.post(CONDUCTOR_PRIORITIES_PATH, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const result = await answerPrivatePriorities(req, context, sources);
    res.status(result.status).json(result.body);
  });
}
