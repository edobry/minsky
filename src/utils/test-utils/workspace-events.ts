import { FakePersistenceProvider } from "@minsky/domain/persistence/fake-persistence-provider";
import type { SystemEvent } from "@minsky/domain/storage/schemas/system-events-schema";

/** Capture the rows the real event emitter writes, with deterministic database defaults. */
export function captureWorkspaceEvents() {
  const events: SystemEvent[] = [];
  const getDatabaseConnection = async () => ({
    insert: () => ({
      values: async (row: Omit<SystemEvent, "id" | "createdAt">) => {
        events.push({ ...row, id: String(events.length), createdAt: "2026-12-01T00:00:00Z" });
      },
    }),
  });
  const provider = Object.assign(new FakePersistenceProvider(), { getDatabaseConnection });
  return { events, provider };
}
