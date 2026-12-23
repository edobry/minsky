/**
 * mt#6139: every boolean a shared command declares must be one the mapper
 * converts from text. The mapper reads the advertised schema, which leaves some
 * declared parameters out, so this compares the two for every shared command.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { booleanParamsOf, type CommandMapper } from "../../mcp/command-mapper";
import { unwrappedZodType } from "../shared/bridges/parameter-mapper";
import { CommandCategory, sharedCommandRegistry } from "../shared/command-registry";
import { registerAllSharedCommands } from "../shared/commands/index";
import { registerSharedCommandsWithMcp } from "./shared-command-integration";

type Registered = Parameters<CommandMapper["addCommand"]>[0];

describe("booleans of shared commands seen by the mapper (mt#6139)", () => {
  let before: ReturnType<typeof sharedCommandRegistry.getAllCommands> = [];

  // The registration functions write to the process-wide registry, so it is
  // emptied for this file and put back afterwards.
  beforeAll(async () => {
    before = sharedCommandRegistry.getAllCommands();
    sharedCommandRegistry.clear();
    await registerAllSharedCommands();
    // `forge.*` registers when its module loads, so a second registration
    // does not bring it back.
    for (const command of before) {
      if (!sharedCommandRegistry.getCommand(command.id)) {
        sharedCommandRegistry.registerCommand(command);
      }
    }
  });

  afterAll(() => {
    sharedCommandRegistry.clear();
    for (const command of before) sharedCommandRegistry.registerCommand(command);
  });

  test("equal the booleans the commands declare", () => {
    const found: string[] = [];
    registerSharedCommandsWithMcp(
      {
        addCommand: (config: Registered) => {
          for (const key of booleanParamsOf(config).keys()) found.push(`${config.name}.${key}`);
        },
      } as unknown as CommandMapper,
      { categories: Object.values(CommandCategory) }
    );

    const declared = sharedCommandRegistry.getAllCommands().flatMap((command) =>
      Object.entries(command.parameters)
        // A plain-object legacy schema is converted by neither side.
        .filter(([, param]) => typeof param.schema?.safeParse === "function")
        .filter(([, param]) => unwrappedZodType(param.schema) === "boolean")
        .map(([key]) => `${command.id}.${key}`)
    );

    expect(declared.length).toBeGreaterThan(100);
    // A command that registers only when its module loads.
    expect(found).toContain("forge.ci_run_rerun.fullRerun");
    expect(found.sort()).toEqual(declared.sort());
  });
});
