import { describe, test, expect } from "bun:test";
import { BaseTaskCommand } from "./base-task-command";
import type { CommandExecutionContext, CommandParameterMap } from "../../command-registry";

const noParams = {} satisfies CommandParameterMap;

/** Exposes the protected `resolveRawSql` helper for direct testing. */
class ProbeCommand extends BaseTaskCommand<typeof noParams> {
  readonly id = "tasks.probe";
  readonly name = "probe";
  readonly description = "probe";
  readonly parameters = noParams;

  async execute() {
    return undefined;
  }

  resolve(ctx: CommandExecutionContext, isJson: boolean) {
    return this.resolveRawSql(ctx, isJson);
  }
}

function makeCtx(provider?: unknown): CommandExecutionContext {
  return {
    format: "json",
    container:
      provider === undefined
        ? undefined
        : {
            has: (key: string) => key === "persistence",
            get: () => provider,
          },
  } as unknown as CommandExecutionContext;
}

describe("BaseTaskCommand.resolveRawSql", () => {
  const cmd = new ProbeCommand();

  test("returns the formatted failure when there is no container", async () => {
    const result = await cmd.resolve(makeCtx(), true);
    expect(result).toEqual({
      earlyReturn: { success: false, message: "Persistence not initialized (no container)" },
    });
  });

  test("returns the formatted failure when the provider has no sql capability", async () => {
    const provider = { capabilities: { sql: false } };
    const result = await cmd.resolve(makeCtx(provider), true);
    expect(result).toEqual({
      earlyReturn: { success: false, message: "SQL not supported by current provider" },
    });
  });

  test("returns the formatted failure when no connection is obtained", async () => {
    const provider = { capabilities: { sql: true }, getRawSqlConnection: async () => null };
    const result = await cmd.resolve(makeCtx(provider), true);
    expect(result).toEqual({
      earlyReturn: { success: false, message: "Could not obtain SQL connection" },
    });
  });

  test("renders the failure as plain text when not in json mode", async () => {
    const result = await cmd.resolve(makeCtx(), false);
    expect(result).toEqual({ earlyReturn: "Persistence not initialized (no container)" });
  });

  test("returns the connection on success", async () => {
    const connection = { marker: "sql" };
    const provider = { capabilities: { sql: true }, getRawSqlConnection: async () => connection };
    const result = await cmd.resolve(makeCtx(provider), true);
    expect("sql" in result && result.sql).toBe(connection as never);
  });
});
