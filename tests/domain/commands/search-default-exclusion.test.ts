import { describe, expect, test } from "bun:test";
import type { EmbeddingService } from "@minsky/domain/ai/embeddings/types";
import { FakePersistenceProvider } from "@minsky/domain/persistence/fake-persistence-provider";
import type { VectorStorage } from "@minsky/domain/storage/vector/types";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import { TaskSimilarityService } from "@minsky/domain/tasks/task-similarity-service";
import { TasksSearchCommand } from "../../../src/adapters/shared/commands/tasks/similarity-commands";
import { createPartialMock } from "../../../src/utils/test-utils/mocking";

const active = [
  { id: "mt#1", title: "Planned", status: "TODO" },
  { id: "mt#2", title: "Started", status: "IN-PROGRESS" },
];
const terminal = [
  { id: "mt#3", title: "Shipped", status: "DONE" },
  { id: "mt#4", title: "Retired", status: "CLOSED" },
];
const ranked = [...terminal, ...active];

async function runSearch(all?: boolean) {
  const tasks = new FakeTaskService({ initialTasks: ranked });
  class SearchCommand extends TasksSearchCommand {
    override createService = async () =>
      new TaskSimilarityService(
        createPartialMock<EmbeddingService>({ generateEmbedding: async () => [1] }),
        createPartialMock<VectorStorage>({
          search: async () => ranked.map(({ id }, index) => ({ id, score: index / 10 })),
        }),
        (id) => tasks.getTask(id),
        () => tasks.listTasks(),
        (id) => tasks.getTaskSpecContent(id)
      );
  }
  const command = new SearchCommand(
    () => new FakePersistenceProvider({ sql: false }),
    () => tasks
  );
  return command.execute({ query: "rules", all } as Parameters<TasksSearchCommand["execute"]>[0], {
    format: "json",
  });
}

describe("Task search default exclusions", () => {
  test("excludes DONE and CLOSED even when they rank ahead of both active tasks", async () => {
    expect(await runSearch()).toMatchObject({ count: active.length, results: active });
  });

  test("all restores both terminal statuses in their original ranking", async () => {
    expect(await runSearch(true)).toMatchObject({ count: ranked.length, results: ranked });
  });
});
