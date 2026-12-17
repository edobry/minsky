import { describe, test, expect } from "bun:test";
import { ValidationError } from "@minsky/domain/errors/index";
import { requireTaskSqlDb } from "./require-task-sql-db";

const messages = { unavailable: "no sql provider", noConnection: "no connection" };

describe("requireTaskSqlDb", () => {
  test("returns the connection when the provider yields one", async () => {
    const db = { marker: "db" };
    const result = await requireTaskSqlDb(
      () => ({ getDatabaseConnection: async () => db }),
      messages
    );
    expect(result).toBe(db as never);
  });

  test("throws ValidationError(unavailable) when the provider is undefined", async () => {
    const err = await requireTaskSqlDb(() => undefined, messages).catch((e) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toBe("no sql provider");
  });

  test("throws ValidationError(unavailable) when the provider lacks getDatabaseConnection", async () => {
    const err = await requireTaskSqlDb(() => ({}), messages).catch((e) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toBe("no sql provider");
  });

  test("throws ValidationError(noConnection) when the connection is falsy", async () => {
    const err = await requireTaskSqlDb(
      () => ({ getDatabaseConnection: async () => undefined }),
      messages
    ).catch((e) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toBe("no connection");
  });
});
