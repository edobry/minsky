import "reflect-metadata";
import assert from "node:assert/strict";
import { CustomConfigurationProvider, initializeConfiguration } from "@minsky/domain/configuration";
import { once } from "node:events";
import express from "express";
import { mountWorkPackageRoutes } from "../../src/cockpit/routes/work-packages";
import { createSharedCommandRegistry } from "../../src/adapters/shared/command-registry";
import {
  createTasksClaimCommand,
  createTasksReleaseCommand,
} from "../../src/adapters/shared/commands/tasks/work-package-commands";
import type { TaskOwnershipConfig } from "@minsky/domain/tasks/task-conversation-identity";
import type postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { KNOWN_KINDS } from "@minsky/domain/agent-identity/kinds";
import { projectsTable } from "@minsky/domain/storage/schemas/projects-schema";
import { MinskyTaskBackend } from "@minsky/domain/tasks/minskyTaskBackend";
import { TaskStatus } from "@minsky/domain/tasks/taskConstants";
import { claimWorkPackage, releaseWorkPackage } from "@minsky/domain/tasks/work-package-claim";
import { completeWorkPackage } from "@minsky/domain/tasks/work-package-lifecycle";
import { succeedWorkPackage } from "@minsky/domain/tasks/work-package-succession";

const PROJECT = "00000000-0000-4000-8000-000000000001";
const NATIVE = "00000000-0000-4000-8000-000000000002";
const OTHER_PROJECT = "00000000-0000-4000-8000-000000000003";
const CLAIMED_AT = new Date("2026-01-01T00:00:00Z");

export async function verifyStarts(writer: postgres.Sql, rival: postgres.Sql) {
  // Boot the actual command registry with defaults only. Its connection is
  // supplied by this fixture, never by user, project or environment settings.
  await initializeConfiguration({
    async createProvider() {
      const provider = new CustomConfigurationProvider({
        sourcesToLoad: ["defaults"],
        enableCache: false,
      });
      await provider.initialize();
      assert(provider.getMetadata().sources.every((s) => !s.loaded || s.name === "defaults"));
      return provider;
    },
  });
  await drizzle(writer)
    .insert(projectsTable)
    .values([
      { id: PROJECT, slug: "fixture-project" },
      { id: OTHER_PROJECT, slug: "other-fixture-project" },
    ]);
  const projectId = PROJECT;
  const id = "mt#3";
  const build = (client: postgres.Sql, kind?: string, project = projectId) =>
    new MinskyTaskBackend({
      name: "minsky",
      workspacePath: import.meta.dir,
      db: drizzle(client),
      currentProjectId: project,
      ownership: {
        source: async () =>
          kind ? { projectId: project, agentId: `${kind}:conv:${NATIVE}` } : null,
        now: () => CLAIMED_AT,
      },
    });
  const codex = build(writer, KNOWN_KINDS.CODEX);
  const claude = build(rival, KNOWN_KINDS.CLAUDE_CODE);
  const unknown = build(writer);
  await writer`INSERT INTO tasks (id, status, kind, project_id) VALUES
    (${id}, 'READY', 'implementation', ${projectId}),
    ('mt#4', 'READY', 'implementation', ${projectId}),
    ('mt#5', 'READY', 'implementation', ${projectId})`;
  const ready = { kind: "implementation", projectId, status: TaskStatus.READY } as const;
  const start = (service: MinskyTaskBackend, taskId = id) =>
    service.setTaskStatusIfUnchanged(taskId, ready, TaskStatus.IN_PROGRESS);
  const outcomes = await Promise.allSettled([start(codex), start(claude)]);
  assert.equal(outcomes.filter((outcome) => outcome.status === "fulfilled").length, 1);
  const codexWon = outcomes[0].status === "fulfilled";
  const [winner, loser] = codexWon ? [codex, claude] : [claude, codex];
  const winnerResult = outcomes[codexWon ? 0 : 1];
  const loserResult = outcomes[codexWon ? 1 : 0];
  assert(winnerResult.status === "fulfilled" && loserResult.status === "rejected");
  const key = winnerResult.value.ownerConversationId;
  assert(key && /^[0-9a-f]{64}$/.test(key));
  assert.equal(winnerResult.value.recordsAffected, 1);
  const collision = { reason: "owned-by-another-conversation", ownerConversationId: key };
  assert.equal(loserResult.reason.reason, collision.reason);
  assert.equal(loserResult.reason.ownerConversationId, key);
  assert.deepEqual(await start(winner), {
    recordsAffected: 0,
    replayed: true,
    ownerConversationId: key,
  });
  await assert.rejects(() => start(loser), collision);
  const task = await unknown.getTask(id);
  assert.equal(task?.status, TaskStatus.IN_PROGRESS);
  assert.equal(task.ownerConversationId, key);
  assert.deepEqual(task.claimedAt, CLAIMED_AT);
  assert.deepEqual(task.ownerAddress, {
    conversationId: key,
    harness: codexWon ? "codex" : "claude_code",
    agentSessionId: NATIVE,
  });
  // Even a stale metadata update or a direct create must not circumvent a checked start.
  await assert.rejects(
    () =>
      loser.setTaskMetadata(id, {
        id,
        title: "Stale",
        spec: "",
        status: TaskStatus.READY,
        backend: "minsky",
      }),
    { reason: "invalid-transition" }
  );
  await assert.rejects(
    () =>
      winner.createTaskFromTitleAndSpec("Skip the claim", "", {
        id: "mt#8",
        status: TaskStatus.IN_PROGRESS,
      }),
    { reason: "invalid-transition" }
  );
  assert.equal(await winner.getTask("mt#8"), null);
  assert.deepEqual(await unknown.getTask(id), task);
  const stale = await winner.setTaskStatusIfUnchanged(
    id,
    { ...ready, kind: "state-ops" },
    TaskStatus.IN_PROGRESS
  );
  assert.deepEqual(stale, { recordsAffected: 0 });
  assert.deepEqual((await unknown.getTasks([id]))[0], task);
  assert.deepEqual(
    (await unknown.listTasks()).find((t) => t.id === id),
    task
  );
  const legacy = await codex.getTask("mt#2");
  assert(legacy && !Object.hasOwn(legacy, "ownerConversationId"));
  assert.deepEqual(legacy.claimedAt, CLAIMED_AT);

  await assert.rejects(() => start(unknown, "mt#4"), { reason: "unverified-conversation" });
  const wrong = build(rival, KNOWN_KINDS.CODEX, OTHER_PROJECT);
  await assert.rejects(() => start(wrong, "mt#4"), {
    reason: "project-mismatch",
    ownerConversationId: null,
  });
  assert.equal((await winner.getTask("mt#4"))?.ownerConversationId, null);
  assert.equal((await winner.getTask("mt#4"))?.status, TaskStatus.READY);
  await writer`ALTER TABLE task_conversation_owners ADD CONSTRAINT reject_fixture CHECK (task_id <> 'mt#5')`;
  await assert.rejects(() => start(winner, "mt#5"), /reject_fixture|task_conversation_owners/);
  assert.equal((await winner.getTask("mt#5"))?.status, TaskStatus.READY);
  assert.equal((await winner.getTask("mt#5"))?.ownerConversationId, null);

  await winner.setTaskStatus(id, TaskStatus.IN_REVIEW);
  assert.equal((await loser.getTask(id))?.ownerConversationId, key);
  await assert.rejects(() => loser.setTaskStatus(id, TaskStatus.IN_PROGRESS), collision);
  await winner.setTaskStatus(id, TaskStatus.IN_PROGRESS);
  await winner.setTaskStatus(id, TaskStatus.PLANNING);
  assert.equal((await loser.getTask(id))?.ownerConversationId, null);
  await winner.setTaskStatus(id, TaskStatus.READY);
  const reclaimed = await start(loser);
  assert(reclaimed.ownerConversationId && reclaimed.ownerConversationId !== key);
  await loser.setTaskStatus(id, TaskStatus.CLOSED);
  assert.equal((await winner.getTask(id))?.ownerConversationId, null);
}

export async function verifyPackages(writer: postgres.Sql, rival: postgres.Sql) {
  const id = "mt#6";
  await writer`INSERT INTO tasks (id, status, kind, project_id)
    VALUES (${id}, 'READY', 'work-package', ${PROJECT}), ('mt#7', 'READY', 'work-package', ${PROJECT})`;
  const db = drizzle(writer);
  const other = drizzle(rival);
  const config = (kind: string) => ({
    source: async () => ({ projectId: PROJECT, agentId: `${kind}:conv:${NATIVE}` }),
  });
  const owner = config(KNOWN_KINDS.CODEX);
  const competitor = config(KNOWN_KINDS.CLAUDE_CODE);
  const claim = { taskId: id, claimedBy: "audit label" };
  const reader = new MinskyTaskBackend({
    name: "minsky",
    db,
    workspacePath: import.meta.dir,
    ownership: {},
  });
  const invoke = async (
    command: "tasks.claim" | "tasks.release",
    ownership: TaskOwnershipConfig,
    extra = {}
  ) => {
    const registry = createSharedCommandRegistry();
    const provider = () => ({ getDatabaseConnection: async () => db });
    registry.registerCommand(createTasksClaimCommand(provider, ownership));
    registry.registerCommand(createTasksReleaseCommand(provider, ownership));
    const handler = registry.getCommand(command);
    assert(handler);
    return handler.execute({ taskId: id, callerActorId: "operator", ...extra }, {});
  };
  const spoof = await invoke(
    "tasks.claim",
    {},
    {
      claimedBy: `${KNOWN_KINDS.CODEX}:conv:${NATIVE}`,
      ownerConversationId: "guessed",
    }
  );
  assert(
    spoof &&
      typeof spoof === "object" &&
      "reason" in spoof &&
      spoof.reason === "unverified-conversation"
  );
  const refused = await claimWorkPackage(db, claim, CLAIMED_AT, {});
  assert(!refused.ok && refused.reason === "unverified-conversation");
  assert.equal((await reader.getTask(id))?.status, TaskStatus.READY);
  await assert.rejects(
    () =>
      reader.setTaskStatusIfUnchanged(
        id,
        { status: TaskStatus.READY, projectId: PROJECT, kind: "work-package" },
        TaskStatus.IN_PROGRESS
      ),
    { reason: "unverified-conversation" }
  );
  const won = await claimWorkPackage(db, claim, CLAIMED_AT, owner);
  assert(won.ok && won.ownerConversationId);
  assert.equal((await reader.getTask(id))?.ownerConversationId, won.ownerConversationId);
  const lost = await claimWorkPackage(other, claim, CLAIMED_AT, competitor);
  assert(!lost.ok && lost.reason === "owned-by-another-conversation");
  assert.equal(lost.ownerConversationId, won.ownerConversationId);
  const replay = await claimWorkPackage(
    other,
    { ...claim, claimedBy: "new label" },
    new Date(0),
    owner
  );
  assert(replay.ok && replay.replayed);
  assert.equal(replay.claimedBy, claim.claimedBy);
  assert.deepEqual(replay.claimedAt, CLAIMED_AT);
  const events = await writer`SELECT event_type FROM system_events WHERE related_task_id = ${id}`;
  assert.equal(events.length, 1);
  const release = { taskId: id, byConversation: null };
  const stale = await releaseWorkPackage(db, release, CLAIMED_AT, {
    ownership: owner,
    automatic: true,
  });
  assert(!stale.ok && stale.reason === "verified-owner");
  assert.equal((await reader.getTask(id))?.ownerConversationId, won.ownerConversationId);
  assert((await releaseWorkPackage(db, release, CLAIMED_AT, { ownership: owner })).ok);
  assert.equal((await reader.getTask(id))?.ownerConversationId, null);
  const response = await invoke("tasks.claim", competitor, claim);
  assert(response && typeof response === "object" && "ownerConversationId" in response);
  assert.equal(response.ownerConversationId, (await reader.getTask(id))?.ownerConversationId);
  assert.notEqual(response.ownerConversationId, won.ownerConversationId);
  await invoke("tasks.release", competitor, { notes: "explicit" });
  assert.equal((await reader.getTask(id))?.ownerConversationId, null);
  assert((await claimWorkPackage(db, claim, CLAIMED_AT, owner)).ok);
  const succession = await succeedWorkPackage(
    db,
    {
      taskId: id,
      spec: "Next steps for the remaining member",
      members: [{ taskId: "mt#4", statusAtWrite: "READY", rationale: "Still open" }],
      byConversation: null,
      notes: "Release explicitly",
      releaseClaim: true,
    },
    CLAIMED_AT,
    owner
  );
  assert(succession.ok && succession.release?.ok);
  assert.equal((await reader.getTask(id))?.ownerConversationId, null);
  const next = await claimWorkPackage(other, claim, CLAIMED_AT, competitor);
  assert(
    next.ok && next.ownerConversationId && next.ownerConversationId !== won.ownerConversationId
  );
  assert((await completeWorkPackage(db, { taskId: id, notes: "done" }, CLAIMED_AT, owner)).ok);
  assert.equal((await reader.getTask(id))?.ownerConversationId, null);
  assert.equal((await reader.getTask(id))?.status, TaskStatus.DONE);
  const transfers =
    await writer`SELECT origin FROM work_package_transfers WHERE package_task_id = ${id} ORDER BY seq`;
  assert.deepEqual(
    transfers.map((row) => row.origin),
    ["release", "release", "succession", "release", "completed"]
  );
  await verifyPackageRoute(db, reader, owner, competitor);
}

async function verifyPackageRoute(
  db: ReturnType<typeof drizzle>,
  reader: MinskyTaskBackend,
  owner: TaskOwnershipConfig,
  competitor: TaskOwnershipConfig
) {
  const app = express();
  app.use(express.json());
  let requestContext: TaskOwnershipConfig = {};
  mountWorkPackageRoutes(app, {
    getDbOverride: async () => db,
    ownershipForRequest: () => requestContext,
  });
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert(address && typeof address === "object");
    const send = async (verb: "claim" | "release") => {
      const response = await fetch(
        `http://127.0.0.1:${address.port}/api/work-packages/mt%237/${verb}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ claimedBy: "same label", ownerConversationId: "requested owner" }),
          signal: AbortSignal.timeout(5000),
        }
      );
      return { status: response.status, data: (await response.json()) as Record<string, unknown> };
    };
    const refused = await send("claim");
    assert.equal(refused.status, 409);
    assert.equal(refused.data.reason, "unverified-conversation");
    assert.equal((await reader.getTask("mt#7"))?.status, TaskStatus.READY);
    requestContext = owner;
    const claimed = await send("claim");
    assert.equal(claimed.status, 200);
    assert.equal(
      claimed.data.ownerConversationId,
      (await reader.getTask("mt#7"))?.ownerConversationId
    );
    requestContext = competitor;
    const lost = await send("claim");
    assert.equal(lost.status, 409);
    assert.equal(lost.data.ownerConversationId, claimed.data.ownerConversationId);
    requestContext = owner;
    assert.equal((await send("release")).status, 200);
    assert.equal((await reader.getTask("mt#7"))?.ownerConversationId, null);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done, reject) => server.close((err) => (err ? reject(err) : done())));
  }
}
