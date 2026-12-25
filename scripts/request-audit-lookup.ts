/**
 * The request audit's lookups in Minsky's database and on GitHub: does a named
 * record exist, what is its status, and, for a record of a direction or a
 * brief, what does it say.
 */
import { resolve } from "node:path";

import type { RecordFact } from "@minsky/domain/request-audit/check";

/** All text in an ask's answer, plus the label of the option he picked. */
export function answerText(
  payload: unknown,
  options: ReadonlyArray<{ label: string; value: unknown }>
): string {
  const texts: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === "string") texts.push(value);
    else if (value !== null && typeof value === "object") Object.values(value).forEach(collect);
  };
  collect(payload);
  const picked = options.filter(({ value }) => texts.includes(String(value)));
  return [...texts, ...picked.map(({ label }) => label)].join("\n");
}

/** Look the records up in Minsky's database and on GitHub. */
export async function lookUpRecords(
  refs: string[],
  withText: readonly string[]
): Promise<ReadonlyMap<string, RecordFact>> {
  if (refs.length === 0) return new Map();
  await import("reflect-metadata");
  const { initializeConfiguration, CustomConfigFactory } = await import(
    "@minsky/domain/configuration"
  );
  const { getMemoryRecordById } = await import("@minsky/domain/memory/memory-service");
  const { createCliContainer } = await import("../src/composition/cli");
  const { trySqlDatabase } = await import("../src/adapters/shared/commands/resolve-sql-database");
  const { requireAskRepository } = await import("../src/adapters/shared/commands/asks");
  const { buildProductionResolvers, classifyRef, resolveRefs } = await import(
    "../src/adapters/shared/commands/refs"
  );
  await initializeConfiguration(new CustomConfigFactory(), {
    workingDirectory: resolve(import.meta.dir, ".."),
  });
  const container = await createCliContainer();
  await container.initialize();

  const taskIds = refs.map(classifyRef).flatMap(({ kind, id }) => (kind === "task" ? [id] : []));
  const taskService = container.get("taskService");
  const tasks = taskService.getTasks(taskIds);
  const hisAnswers = new Map<string, string>();
  const results = await resolveRefs(refs, {
    ...buildProductionResolvers(container, undefined),
    async getTaskStatus(id) {
      const task = (await tasks).find((candidate) => candidate.id === id);
      return task ? { found: true, status: task.status, title: task.title } : { found: false };
    },
    async getAskState(id) {
      // One at a time, as `refs status` does it: an audit names a handful of asks.
      const ask = await (await requireAskRepository(container, "request-audit")).getById(id);
      if (!ask) return { found: false };
      if (ask.response?.responder === "operator") {
        hisAnswers.set(id, answerText(ask.response.payload, ask.options ?? []));
      }
      return { found: true, status: ask.state };
    },
  });
  // A handful per audit, so one at a time. A text that cannot be read fails the run:
  // read as empty, it would report his words as missing from a record that holds them.
  const texts = new Map<string, string>();
  for (const { ref, kind, id, outcome } of results) {
    if (outcome !== "found" || !withText.includes(ref)) continue;
    if (kind === "task") texts.set(ref, (await taskService.getTaskSpecContent(id)).content);
    if (kind === "memory") {
      const db = await trySqlDatabase(container, "request-audit: no database connection");
      if (!db) throw new Error(`The database is unavailable, so ${ref} cannot be read.`);
      texts.set(ref, (await getMemoryRecordById(db, id))?.content ?? "");
    }
  }
  return new Map(
    results.map((result) => [
      result.ref,
      { ...result, hisAnswer: hisAnswers.get(result.id), text: texts.get(result.ref) },
    ])
  );
}
