import { isSqlCapable, type PersistenceProvider } from "@minsky/domain/persistence/types";
import { type SizingReader, type TaskSizing } from "@minsky/domain/tasks/task-sizing";
import { readSizingInputs } from "@minsky/domain/tasks/task-sizing-store";

/** No provider lookup until the command actually asks for a forecast. */
export function sizingFrom(getProvider?: () => PersistenceProvider): SizingReader {
  return async (ids) => {
    const provider = getProvider?.();
    if (!isSqlCapable(provider)) throw new Error("No SQL sizing source");
    const db = await provider.getDatabaseConnection();
    if (!db) throw new Error("No sizing database connection");
    return readSizingInputs(db, ids);
  };
}

export function sizingSuffix(result?: TaskSizing): string {
  if (!result) return "";
  if (result.state === "abstained") return ` [sizing unavailable (${result.reason})]`;
  return ` [scope ${result.breadth.size.toUpperCase()}, demand ${result.workload.size.toUpperCase()}, low confidence]`;
}
