import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { FakePersistenceProvider } from "@minsky/domain/persistence/fake-persistence-provider";
import {
  systemEventsTable,
  type SystemEvent,
} from "@minsky/domain/storage/schemas/system-events-schema";

/** Capture the rows the real event emitter writes, with deterministic database defaults. */
export function captureWorkspaceEvents() {
  const events: SystemEvent[] = [];
  const getDatabaseConnection = async () => ({
    select: () => {
      let table: unknown;
      let params: unknown[] = [];
      const query = {
        from: (source: unknown) => {
          table = source;
          return query;
        },
        orderBy: () => query,
        limit: () => query,
        where: (condition: SQL) => {
          params = new PgDialect().sqlToQuery(condition).params;
          return query;
        },
        then: (resolve: (rows: unknown[]) => unknown) => {
          // No claims. Match the event type and task id bound by listEvents.
          const rows =
            table === systemEventsTable
              ? events
                  .filter((row) => row.eventType === params[0] && row.relatedTaskId === params[1])
                  .map((row) => ({ ...row, createdAt: new Date(row.createdAt) }))
              : [];
          return Promise.resolve(rows).then(resolve);
        },
      };
      return query;
    },
    insert: () => ({
      values: async (row: Omit<SystemEvent, "id" | "createdAt">) => {
        events.push({ ...row, id: String(events.length), createdAt: "2026-12-01T00:00:00.000Z" });
      },
    }),
  });
  const provider = Object.assign(new FakePersistenceProvider(), { getDatabaseConnection });
  return { events, provider };
}
