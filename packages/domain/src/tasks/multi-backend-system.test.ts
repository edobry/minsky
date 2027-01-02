import { describe, it, expect } from "bun:test";

import { KNOWN_KINDS } from "../agent-identity/kinds";
import { UnconfiguredPersistenceProvider } from "../persistence/unconfigured-provider";
import { FakeTaskService } from "./fake-task-service";
import {
  createMockBackend,
  createTaskServiceWithMocks,
  mockTaskSpecs,
} from "./mock-backend-factory";
import { createTaskService } from "./multi-backend-service";
import type { TaskOwnershipConfig } from "./task-conversation-identity";
import { TaskStatus } from "./taskConstants";
import { createConfiguredTaskService } from "./taskService";
import type { CreateTaskOptions, TaskBackend, TaskStatusSnapshot } from "./types";

const CREATE_TASK_METHOD = "createTaskFromTitleAndSpec";

describe("Multi-Backend Task System", () => {
  describe("TaskBackend Interface", () => {
    it("should include prefix property for qualified IDs", () => {
      const mockBackend = createMockBackend("Markdown", "md");

      expect(mockBackend.name).toBe("Markdown");
      expect(mockBackend.prefix).toBe("md");
      expect(typeof mockBackend.exportTask).toBe("function");
      expect(typeof mockBackend.importTask).toBe("function");
      expect(typeof mockBackend.validateLocalId).toBe("function");
    });

    it("should support different backend prefixes", () => {
      const markdownBackend = createMockBackend("Markdown", "md");
      const githubBackend = createMockBackend("GitHub Issues", "gh");

      expect(markdownBackend.prefix).toBe("md");
      expect(githubBackend.prefix).toBe("gh");
    });

    it("should validate local IDs according to backend rules", () => {
      const backend = createMockBackend("test", "test");

      expect(backend.validateLocalId("123")).toBe(true);
      expect(backend.validateLocalId("task-123")).toBe(true);
      expect(backend.validateLocalId("")).toBe(false);
    });
  });

  describe("Multi-Backend TaskService", () => {
    describe("Backend Registration", () => {
      it("should register multiple backends", () => {
        const {
          service,
          mdBackend: _mdBackend,
          ghBackend: _ghBackend,
        } = createTaskServiceWithMocks();
        const backends = service.listBackends();
        expect(backends.length).toBe(2);
        expect(backends.map((b) => b.prefix)).toEqual(["md", "gh"]);
      });
    });

    describe("Task Operations", () => {
      it("should support task creation across backends", async () => {
        const { service } = createTaskServiceWithMocks();
        const spec = mockTaskSpecs.simple();

        const created = await service.createTaskFromTitleAndSpec(spec.title, spec.spec);
        expect(created).toBeDefined();
        expect(created.title).toBe(spec.title);
      });

      it("says so when the backend of a task cannot save a task text", async () => {
        const { service } = createTaskServiceWithMocks();
        const created = await service.createTaskFromTitleAndSpec("Bakery log", "old text");
        const replace = service.replaceTaskSpec?.bind(service);
        const attempt = replace ? replace(created.id, "old text", "new text") : Promise.resolve();
        await expect(attempt).rejects.toMatchObject({ name: "TaskTextNotSavedError" });
        await expect(attempt).rejects.toThrow("cannot save a task text");
      });

      it("says the same for a plain update of the text, as for an empty stored text", async () => {
        const { service } = createTaskServiceWithMocks();
        const created = await service.createTaskFromTitleAndSpec("Bakery log", "");
        const attempt = service.updateTask(created.id, { spec: "new text" });
        await expect(attempt).rejects.toMatchObject({ name: "TaskTextNotSavedError" });
      });

      describe("mt#2572 Bug 4: backend param routing", () => {
        it("throws a clear error when requested backend is not registered", async () => {
          const { service } = createTaskServiceWithMocks();
          // Service has "Markdown" (md) and "GitHub Issues" (gh); "minsky" is not registered
          await expect(
            service.createTaskFromTitleAndSpec("Test Task", "spec body", { backend: "minsky" })
          ).rejects.toThrow("is not registered");
        });

        it("routes to the specified backend by name when registered", async () => {
          const { service } = createTaskServiceWithMocks();
          // "GitHub Issues" backend (prefix "gh") is registered; request by name
          const created = await service.createTaskFromTitleAndSpec("Test Task", "spec body", {
            backend: "GitHub Issues",
          });
          // The qualified id must have the "gh" prefix — proving the gh backend was used
          expect(created.id).toMatch(/^gh#/);
        });

        it("routes to the specified backend by prefix when registered", async () => {
          const { service } = createTaskServiceWithMocks();
          // "Markdown" backend (prefix "md") is registered; request by prefix
          const created = await service.createTaskFromTitleAndSpec("Test Task", "spec body", {
            backend: "md",
          });
          expect(created.id).toMatch(/^md#/);
        });

        it("uses the default backend when no backend option is provided", async () => {
          const { service } = createTaskServiceWithMocks();
          // First registered backend ("Markdown", prefix "md") is the default
          const created = await service.createTaskFromTitleAndSpec("Test Task", "spec body");
          expect(created.id).toMatch(/^md#/);
        });
      });

      it("should support task listing from all backends", async () => {
        const { service } = createTaskServiceWithMocks();
        const all = await service.listTasks();
        expect(all.length).toBe(4);
        const ids = all.map((t) => t.id);
        expect(ids).toContain("md#1");
        expect(ids).toContain("gh#1");
      });
    });

    describe("ID Management", () => {
      it("should convert all task IDs to qualified format", async () => {
        const { service } = createTaskServiceWithMocks();
        const all = await service.listTasks();
        expect(all.every((t) => /.+#.+/.test(t.id))).toBe(true);
      });
    });
  });
});

describe("conversation ownership across backends", () => {
  const PROJECT = "project-a";
  const WORKSPACE = "/test/workspace";
  const OWNED_ID = "mt#1";
  const UNOWNED_ID = "gh#1";
  const OWNERSHIP_ERROR = "TaskOwnershipError";
  const UNSUPPORTED = { name: OWNERSHIP_ERROR, reason: "unsupported-backend" };
  const { TODO, PLANNING, READY, IN_PROGRESS, IN_REVIEW, BLOCKED, DONE, CLOSED } = TaskStatus;

  const ownership: TaskOwnershipConfig = {
    source: async () => ({
      projectId: PROJECT,
      agentId: `${KNOWN_KINDS.CODEX}:conv:01920c42-f991-7abe-bbe2-a8f6f349cb27`,
    }),
  };
  const observed: TaskStatusSnapshot = {
    status: READY,
    kind: "implementation",
    projectId: PROJECT,
  };

  /** An in-memory backend that records every write it receives. */
  function recordingBackend(prefix: string, config?: TaskOwnershipConfig) {
    const task = { id: `${prefix}#1`, title: "Plan", status: READY, projectId: PROJECT };
    const store = new FakeTaskService({ initialTasks: [task], ownership: config });
    const writes: Array<{ method: string; value: unknown }> = [];
    const setTaskStatus = store.setTaskStatus.bind(store);
    const setTaskStatusIfUnchanged = store.setTaskStatusIfUnchanged.bind(store);
    const createTask = store.createTaskFromTitleAndSpec.bind(store);
    const backend: TaskBackend = Object.assign(store, {
      name: `${prefix}-backend`,
      prefix,
      getCapabilities: () => ({ supportsTags: true }),
      setTaskStatus: async (id: string, status: string) => {
        writes.push({ method: "setTaskStatus", value: status });
        return setTaskStatus(id, status);
      },
      setTaskStatusIfUnchanged: async (
        id: string,
        expected: TaskStatusSnapshot,
        status: TaskStatus
      ) => {
        writes.push({ method: "setTaskStatusIfUnchanged", value: status });
        return setTaskStatusIfUnchanged(id, expected, status);
      },
      createTaskFromTitleAndSpec: async (
        title: string,
        spec: string,
        options?: CreateTaskOptions
      ) => {
        writes.push({ method: CREATE_TASK_METHOD, value: options?.status });
        return createTask(title, spec, options);
      },
      setTaskMetadata: async (_id: string, metadata: unknown) => {
        writes.push({ method: "setTaskMetadata", value: metadata });
      },
      updateTags: async (_id: string, tags: string[]) => {
        writes.push({ method: "updateTags", value: tags });
      },
    });
    return { backend, writes };
  }

  /** `gh` is the default backend and never records owners; `mt` does when ownership is on. */
  function fixture(config?: TaskOwnershipConfig) {
    const service = createTaskService({
      workspacePath: WORKSPACE,
      ...(config ? { ownership: config } : {}),
    });
    const unowned = recordingBackend("gh");
    const owned = recordingBackend("mt", config);
    service.registerBackend(unowned.backend);
    service.registerBackend(owned.backend);
    const start = (id: string) => service.setTaskStatusIfUnchanged?.(id, observed, IN_PROGRESS);
    return { service, unowned, owned, start };
  }

  describe("enabled marker", () => {
    it("is on only when an ownership configuration was given, even an empty one", () => {
      const enabled = (config?: TaskOwnershipConfig) =>
        createTaskService({ workspacePath: WORKSPACE, ownership: config })
          .conversationOwnershipEnabled;

      expect(enabled(ownership)).toBe(true);
      expect(enabled({})).toBe(true);
      expect(enabled()).toBe(false);
    });

    /** The options the configured factory hands to the service factory. */
    async function configure(config?: { ownership: TaskOwnershipConfig | undefined }) {
      const received: Array<Parameters<typeof createTaskService>[0]> = [];
      const service = await createConfiguredTaskService(
        {
          workspacePath: WORKSPACE,
          persistenceProvider: new UnconfiguredPersistenceProvider("no database in tests", false),
          logSink: { error: () => {}, warn: () => {} },
          ...config,
        },
        {
          createTaskService: (options) => {
            received.push(options);
            return createTaskService(options);
          },
          loadTaskConfiguration: async () => {
            throw new Error("no configuration in tests");
          },
        }
      );
      return { service, received };
    }

    it("reaches the service through the configured factory", async () => {
      const { service, received } = await configure({ ownership });

      expect(service.conversationOwnershipEnabled).toBe(true);
      expect(received).toHaveLength(1);
      expect(received[0]?.ownership).toBe(ownership);
    });

    it("leaves the service factory call unchanged without the option", async () => {
      for (const config of [undefined, { ownership: undefined }]) {
        const { service, received } = await configure(config);

        expect(service.conversationOwnershipEnabled).toBe(false);
        expect(received.map((options) => Object.keys(options))).toEqual([["workspacePath"]]);
      }
    });
  });

  describe("status writes", () => {
    it.each([IN_PROGRESS, IN_REVIEW, DONE])(
      "refuses a move to %s on a backend that cannot record an owner",
      async (status) => {
        const { service, unowned } = fixture(ownership);

        await expect(service.setTaskStatus(UNOWNED_ID, status)).rejects.toMatchObject(UNSUPPORTED);
        await expect(
          service.setTaskStatusIfUnchanged?.(UNOWNED_ID, observed, status)
        ).rejects.toMatchObject(UNSUPPORTED);

        expect(unowned.writes).toEqual([]);
        expect(await service.getTaskStatus(UNOWNED_ID)).toBe(READY);
      }
    );

    it("refuses an unqualified id that falls back to an unsupported default backend", async () => {
      const { service, unowned, owned } = fixture(ownership);

      await expect(service.setTaskStatus("1", IN_PROGRESS)).rejects.toMatchObject(UNSUPPORTED);
      expect(unowned.writes).toEqual([]);
      expect(owned.writes).toEqual([]);
    });

    it("returns the owner from the routed backend and reports a repeated start as a replay", async () => {
      const { start, unowned } = fixture(ownership);

      const first = await start(OWNED_ID);
      const second = await start(OWNED_ID);

      expect(first).toEqual({
        recordsAffected: 1,
        ownerConversationId: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      expect(second).toEqual({
        recordsAffected: 0,
        replayed: true,
        ownerConversationId: first?.ownerConversationId,
      });
      expect(unowned.writes).toEqual([]);
    });

    it("keeps the owner and replay fields of an unconditional write", async () => {
      const { service } = fixture(ownership);

      const first = await service.setTaskStatus(OWNED_ID, IN_PROGRESS);
      const second = await service.setTaskStatus(OWNED_ID, IN_PROGRESS);

      expect(first.ownerConversationId).toMatch(/^[a-f0-9]{64}$/);
      expect(second).toEqual({
        recordsAffected: 0,
        replayed: true,
        ownerConversationId: first.ownerConversationId,
      });
    });

    it("passes on the refusal of a start that has no verified conversation", async () => {
      const { service, start } = fixture({});

      await expect(start(OWNED_ID)).rejects.toMatchObject({
        name: OWNERSHIP_ERROR,
        reason: "unverified-conversation",
      });
      expect(await service.getTaskStatus(OWNED_ID)).toBe(READY);
    });

    it("writes to any backend and adds no owner while ownership is off", async () => {
      const { service, start } = fixture();

      expect(await service.setTaskStatus(UNOWNED_ID, IN_PROGRESS)).toEqual({ recordsAffected: 1 });
      expect(await start(OWNED_ID)).toEqual({ recordsAffected: 1 });
    });
  });

  describe("task creation", () => {
    it.each([IN_PROGRESS, IN_REVIEW, BLOCKED, "IN_PROGRESS"])(
      "refuses to create a task that is already %s",
      async (status) => {
        const { service, owned } = fixture(ownership);

        await expect(
          service.createTaskFromTitleAndSpec("Plan", "text", { backend: "mt", status })
        ).rejects.toThrow(/create it without a status/i);
        expect(owned.writes).toEqual([]);
      }
    );

    it.each([undefined, TODO, PLANNING, READY, DONE, CLOSED])(
      "still creates a task with initial status %p",
      async (status) => {
        const { service, owned } = fixture(ownership);

        await service.createTaskFromTitleAndSpec("Plan", "text", { backend: "mt", status });

        expect(owned.writes).toEqual([{ method: CREATE_TASK_METHOD, value: status }]);
      }
    );

    it("passes an active initial status on while ownership is off", async () => {
      const { service, unowned } = fixture();

      await service.createTaskFromTitleAndSpec("Plan", "text", { status: IN_PROGRESS });

      expect(unowned.writes).toEqual([{ method: CREATE_TASK_METHOD, value: IN_PROGRESS }]);
    });
  });

  describe("generic updates", () => {
    it.each([OWNED_ID, UNOWNED_ID])(
      "refuses a status in an update of %s before writing any other field",
      async (id) => {
        const { service, owned, unowned } = fixture(ownership);

        await expect(
          service.updateTask(id, { title: "New", tags: ["a"], status: IN_PROGRESS })
        ).rejects.toThrow(/setTaskStatus/);

        expect(owned.writes).toEqual([]);
        expect(unowned.writes).toEqual([]);
      }
    );

    it("leaves the status out of the metadata when the update has none", async () => {
      const { service, owned } = fixture(ownership);

      await service.updateTask(OWNED_ID, { title: "New", status: undefined, tags: ["a"] });

      expect(owned.writes.map((write) => write.method)).toEqual(["setTaskMetadata", "updateTags"]);
      expect(owned.writes[0]?.value).toMatchObject({ id: OWNED_ID, title: "New" });
      expect(owned.writes[0]?.value).not.toHaveProperty("status");
    });

    it("sends the given or the current status while ownership is off", async () => {
      const { service, owned } = fixture();

      await service.updateTask(OWNED_ID, { title: "New" });
      await service.updateTask(OWNED_ID, { status: DONE });

      expect(owned.writes.map((write) => write.value)).toEqual([
        expect.objectContaining({ title: "New", status: READY }),
        expect.objectContaining({ title: "Plan", status: DONE }),
      ]);
    });
  });
});
