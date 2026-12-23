import { describe, expect, test } from "bun:test";
import type { EmbeddingService } from "@minsky/domain/ai/embeddings/types";
import { FakePersistenceProvider } from "@minsky/domain/persistence/fake-persistence-provider";
import type { VectorStorage } from "@minsky/domain/storage/vector/types";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import { TaskSimilarityService } from "@minsky/domain/tasks/task-similarity-service";
import { TasksSearchCommand } from "../../../src/adapters/shared/commands/tasks/similarity-commands";
import { createPartialMock } from "../../../src/utils/test-utils/mocking";

const backend = "minsky";
const open = { id: "mt#2", title: "Open", status: "TODO", backend };
const done = { id: "mt#1", title: "Done", status: "DONE", backend };
const shipped = { ...done, id: "mt#3", title: "Shipped" };
const other = { ...open, id: "gh#4", title: "Elsewhere", backend: "github-issues" };
const candidates = [done, open, shipped, other];
type SearchParams = Parameters<TasksSearchCommand["execute"]>[0];
type SearchArgs = Parameters<TaskSimilarityService["searchByText"]>;

async function search(options: Partial<SearchParams>) {
  const tasks = new FakeTaskService({ initialTasks: candidates });
  const calls: SearchArgs[] = [];

  class SearchService extends TaskSimilarityService {
    override async searchByText(...args: SearchArgs) {
      calls.push(args);
      return super.searchByText(...args);
    }
  }

  // The vector store returns the same ranking for every request. Only Minsky
  // knows which candidates match the backend and status in the live task rows.
  const service = new SearchService(
    createPartialMock<EmbeddingService>({ generateEmbedding: async () => [1] }),
    createPartialMock<VectorStorage>({
      search: async () => candidates.map(({ id }, rank) => ({ id, score: rank / 10 })),
    }),
    (id) => tasks.getTask(id),
    () => tasks.listTasks(),
    (id) => tasks.getTaskSpecContent(id)
  );
  class SearchCommand extends TasksSearchCommand {
    override createService = async () => service;
  }
  const command = new SearchCommand(
    () => new FakePersistenceProvider({ sql: false }),
    () => tasks
  );
  const result = await command.execute({ query: "session", ...options } as SearchParams, {
    format: "json",
  });
  return { result, filters: calls.map((call) => call[3]) };
}

describe("Task search applies filters once", () => {
  test("combines the backend with default exclusions before ranking is limited", async () => {
    const { result, filters } = await search({ backend, limit: 1 });

    expect(filters).toEqual([{ backend, statusExclude: ["DONE", "CLOSED"] }]);
    expect(result).toMatchObject({ count: 1, results: [{ id: open.id, status: open.status }] });
  });

  test("keeps all three ranked backend matches when all statuses are requested", async () => {
    const { result, filters } = await search({ backend, all: true });

    expect(filters).toEqual([{ backend }]);
    expect(result).toMatchObject({
      count: 3,
      results: [done, open, shipped].map(({ id, status }) => ({ id, status })),
    });
  });

  test("performs one search with an explicit status across backends", async () => {
    const { result, filters } = await search({ status: open.status });

    expect(filters).toEqual([{ status: open.status }]);
    expect(result).toMatchObject({ count: 2, results: [{ id: open.id }, { id: other.id }] });
  });

  test("keeps completed tasks when explicitly narrowing a backend to DONE", async () => {
    const { result, filters } = await search({ backend, status: done.status });

    expect(filters).toEqual([{ backend, status: done.status }]);
    expect(result).toMatchObject({ count: 2, results: [{ id: done.id }, { id: shipped.id }] });
  });
});
