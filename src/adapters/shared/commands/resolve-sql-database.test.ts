import { describe, test, expect } from "bun:test";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { requireSqlDatabase } from "./resolve-sql-database";

type ContainerSubset = Pick<AppContainerInterface, "has" | "get">;

const COMMAND_LABEL = "transcripts.list";

// Exact, full-string expectations: every command that calls requireSqlDatabase
// must produce these messages byte-for-byte, so a substring match is too loose.
const MISSING_PERSISTENCE_MESSAGE =
  "DI container missing 'persistence'. " +
  "Ensure the container was initialized before running this command.";

function noConnectionMessage(label: string): string {
  return `getDatabaseConnection() returned null. ${label} requires a PostgreSQL backend with Drizzle ORM.`;
}

function contextWith(entries: Record<string, unknown>) {
  const container: ContainerSubset = {
    has: ((key: string) => key in entries) as ContainerSubset["has"],
    get: ((key: string) => entries[key]) as ContainerSubset["get"],
  };
  return { container: container as AppContainerInterface };
}

describe("requireSqlDatabase", () => {
  test("returns the connection from the persistence provider", async () => {
    const db = { marker: "db" };
    const context = contextWith({ persistence: { getDatabaseConnection: async () => db } });

    expect(await requireSqlDatabase(context, COMMAND_LABEL)).toBe(db as never);
  });

  test("throws the missing-persistence message when there is no container", async () => {
    await expect(requireSqlDatabase({}, COMMAND_LABEL)).rejects.toHaveProperty(
      "message",
      MISSING_PERSISTENCE_MESSAGE
    );
  });

  test("throws the missing-persistence message when the container has no persistence entry", async () => {
    await expect(requireSqlDatabase(contextWith({}), COMMAND_LABEL)).rejects.toHaveProperty(
      "message",
      MISSING_PERSISTENCE_MESSAGE
    );
  });

  test("names the calling command when the provider returns no connection", async () => {
    const context = contextWith({ persistence: { getDatabaseConnection: async () => null } });

    await expect(requireSqlDatabase(context, "transcripts.search-text")).rejects.toHaveProperty(
      "message",
      noConnectionMessage("transcripts.search-text")
    );
  });
});
