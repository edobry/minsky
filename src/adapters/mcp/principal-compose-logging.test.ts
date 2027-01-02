import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { CommandMapper } from "../../mcp/command-mapper";
import type { MinskyMCPServer, ToolDefinition } from "../../mcp/server";
import { CommandCategory, type SharedCommand } from "../shared/command-registry";
import { registerSharedCommandsWithMcp } from "./shared-command-integration";

const INVENTED = "Invented assistant line that verification later withholds from the writer.";
const SHEET = {
  asked: "Why does the nightly export take two hours?",
  trueNow: "The export now takes 9 minutes.",
  decisions: "Kept the old file format.",
  needed: "Nothing.",
  problems: "None.",
  words: "None.",
  lastMessages: `Claude: ${INVENTED}`,
};

function fixture(options: { fail?: boolean } = {}) {
  const diagnostics: unknown[] = [];
  const events = (...args: unknown[]) => {
    diagnostics.push(args);
  };
  const executionLog = { debug: events, error: events, warn: events };
  const command: SharedCommand = {
    id: "principal.compose",
    category: CommandCategory.PRINCIPAL,
    name: "principal.compose",
    description: "Invented compose",
    requiresSetup: false,
    parameters: Object.fromEntries(
      Object.keys(SHEET).map((key) => [key, { schema: z.string(), required: true }])
    ),
    execute: async () => {
      if (options.fail) throw new Error("compose-failed");
      return { composed: true, message: "ok" };
    },
  };
  const tools: ToolDefinition[] = [];
  const mapper = new CommandMapper(
    { addTool: (tool: ToolDefinition) => tools.push(tool) } as unknown as MinskyMCPServer,
    undefined,
    executionLog
  );
  registerSharedCommandsWithMcp(mapper, {
    categories: [command.category],
    registry: { getCommandsByCategory: () => [command] },
    executionLog,
    debugContextLog: events,
  });
  const run = async (input: Record<string, unknown>) => {
    const mapped = tools[0]?.handler;
    if (!mapped) throw new Error("Missing mapper");
    return mapped(input);
  };
  return { run, diagnostics };
}

function expectLastMessagesOmitted(diagnostics: unknown[]) {
  const text = Bun.inspect(diagnostics, { depth: 30 });
  expect(text).not.toContain(INVENTED);
  expect(text).toContain("[omitted");
}

describe("principal.compose argument logging", () => {
  test("a successful call does not log raw lastMessages", async () => {
    const { run, diagnostics } = fixture();
    expect(await run(SHEET)).toEqual({ composed: true, message: "ok" });
    expect(diagnostics.length).toBeGreaterThan(0);
    expectLastMessagesOmitted(diagnostics);
  });

  test("a failed call does not log raw lastMessages", async () => {
    const { run, diagnostics } = fixture({ fail: true });
    await expect(run(SHEET)).rejects.toThrow("compose-failed");
    expect(diagnostics.length).toBeGreaterThan(0);
    expectLastMessagesOmitted(diagnostics);
  });
});
