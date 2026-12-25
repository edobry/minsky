/**
 * Tests for the `setup` shared command's DB-connection inheritance (mt#2502).
 *
 * Hermetic: injects a mock `performSetup` + `runInteractiveSetupDb` (both defined as
 * `SetupCommandDeps`) so no filesystem, config loader, terminal prompt, or live database
 * is touched. Covers the three scenarios named in the mt#2502 spec: resolve-and-reuse,
 * nothing-resolves (wizard fallback), and idempotent re-run (wizard invoked only once
 * across two consecutive `setup` calls once a connection has been written).
 */

import { describe, test, expect } from "bun:test";
import { sharedCommandRegistry } from "../command-registry";
import { registerSetupCommands, type SetupCommandDeps } from "./setup";
import type { SetupResult } from "@minsky/domain/setup";
import {
  describeDeclaredCompile,
  describeFileOwnership,
  type FileOwnershipReport,
  type GeneratedOutputsResult,
} from "@minsky/domain/init/generated-outputs";

const BASE_RESULT: Omit<SetupResult, "dbConnection"> = {
  success: true,
  localConfigPath: "/mock/repo/.minsky/config.local.yaml",
  harnessConfigPath: "/mock/repo/.cursor/mcp.json",
  client: "cursor",
  message: "Setup complete.",
  registration: {
    outcome: "added",
    name: "minsky",
    filePath: "/mock/repo/.cursor/mcp.json",
    message: "MCP registration (cursor): added.",
  },
  // mt#5017: empty is the ordinary outcome — nothing user-authored needed
  // keeping. Distinct from the merge not having run, which is why the field is
  // required rather than optional.
  preservedLocalConfigKeys: [],
};

const WIZARD_SUCCESS_MESSAGE = "Postgres configured via wizard.";
// A placeholder, not a connection to anything.
const MADE_UP_RULE_FILE = ".claude/rules/made-up.md";
const MADE_UP_CONNECTION = "postgresql://user:pass@host:5432/db"; // gitleaks:allow

const NOTHING_DECLARED: GeneratedOutputsResult = {
  compile: {
    status: "no-declared-targets",
    targets: [],
    filesWritten: [],
    failures: [],
    skippedSources: [],
  },
  lines: [],
};

// The step that generates files is a fake in every test here, so that no test compiles into, or
// writes a `.gitignore` in, the folder the tests run from.
function registerWithDeps(overrides: SetupCommandDeps): void {
  registerSetupCommands({ generateDeclaredOutputs: async () => NOTHING_DECLARED, ...overrides });
}

type RunCommandResult = {
  success: boolean;
  message: string;
  ownFiles?: string[];
  generatedFiles?: string[];
  trackedGenerated?: string[] | null;
};

const CONNECTED: SetupCommandDeps = {
  performSetup: async () => ({
    ...BASE_RESULT,
    dbConnection: {
      found: true,
      connectionString: MADE_UP_CONNECTION,
      source: "user config",
      sourceName: "user",
      connectivity: { ok: true },
    },
  }),
  runInteractiveSetupDb: async () => ({ success: true, message: "wizard ran" }),
};

describe("setup command: the files generated from .minsky/", () => {
  test("a failed compile fails the command and is named with its reason and the command to run", async () => {
    const failed: GeneratedOutputsResult = {
      compile: {
        status: "failed",
        targets: ["claude-rules"],
        filesWritten: [],
        failures: [{ subject: "rule made-up-rule", reason: "made-up reason" }],
        skippedSources: [{ kind: "rule", name: "made-up-rule", reason: "made-up reason" }],
      },
      lines: describeDeclaredCompile({
        status: "failed",
        targets: ["claude-rules"],
        filesWritten: [],
        failures: [{ subject: "rule made-up-rule", reason: "made-up reason" }],
        skippedSources: [{ kind: "rule", name: "made-up-rule", reason: "made-up reason" }],
      }),
    };
    registerWithDeps({ ...CONNECTED, generateDeclaredOutputs: async () => failed });

    const result = await runCommand();

    expect(result.success).toBe(false);
    expect(result.message).toContain("rule made-up-rule: made-up reason");
    expect(result.message).toContain("then run: minsky compile");
    // The rest of the setup is still reported.
    expect(result.message).toContain("Using existing Postgres connection");
  });

  test("returns the two lists and the tracked files, and prints them", async () => {
    const fileOwnership: FileOwnershipReport = {
      ownFiles: [".gitignore", ".minsky/config.yaml", ".minsky/rules/"],
      generatedFiles: [MADE_UP_RULE_FILE],
      generatedIn: [{ path: ".claude/rules/", files: 1 }],
      handWritten: [],
      trackedGenerated: [MADE_UP_RULE_FILE],
      ignoreBlock: "created",
      localConfigIgnored: true,
    };
    registerWithDeps({
      ...CONNECTED,
      generateDeclaredOutputs: async () => ({
        compile: { ...NOTHING_DECLARED.compile, status: "compiled", targets: ["claude-rules"] },
        fileOwnership,
        lines: describeFileOwnership(fileOwnership),
      }),
    });

    const result = await runCommand();

    expect(result.success).toBe(true);
    expect(result.ownFiles).toEqual(fileOwnership.ownFiles);
    // Updating test expectation: the lists and the command name files, where they named the
    // folder (`.claude/rules/`, `git rm -r --cached -- .claude/rules`), which also holds the
    // user's own files.
    expect(result.generatedFiles).toEqual([MADE_UP_RULE_FILE]);
    expect(result.trackedGenerated).toEqual([MADE_UP_RULE_FILE]);
    expect(result.message).toContain(`git rm --cached -- '${MADE_UP_RULE_FILE}'`);
    expect(result.message).toContain("`minsky compile`");
  });
});

async function runCommand(params: Record<string, unknown> = {}): Promise<RunCommandResult> {
  const cmd = sharedCommandRegistry.getCommand("setup");
  if (!cmd) throw new Error("setup command not registered");
  return (await cmd.execute(
    { client: "cursor", skipAgentSettings: true, ...params },
    {}
  )) as RunCommandResult;
}

describe("setup command — DB-connection inheritance (mt#2502)", () => {
  test("resolves-and-reuses: prints the source, verifies connectivity, skips the wizard", async () => {
    let wizardCalls = 0;
    registerWithDeps({
      performSetup: async () => ({
        ...BASE_RESULT,
        dbConnection: {
          found: true,
          connectionString: MADE_UP_CONNECTION,
          source: "user config (~/.config/minsky/config.yaml)",
          sourceName: "user",
          connectivity: { ok: true },
        },
      }),
      runInteractiveSetupDb: async () => {
        wizardCalls += 1;
        return { success: true, message: "wizard ran" };
      },
    });

    const result = await runCommand();

    expect(result.success).toBe(true);
    expect(result.message).toContain("Using existing Postgres connection from user config");
    expect(wizardCalls).toBe(0);
  });

  test("nothing resolves: falls into the interactive setup db wizard", async () => {
    let wizardCalls = 0;
    let wizardParams: unknown;
    registerWithDeps({
      performSetup: async () => ({
        ...BASE_RESULT,
        dbConnection: { found: false },
      }),
      runInteractiveSetupDb: async (options) => {
        wizardCalls += 1;
        wizardParams = options;
        return { success: true, message: WIZARD_SUCCESS_MESSAGE };
      },
    });

    const result = await runCommand({ connectionString: "postgresql://a:b@c:5432/d", yes: true });

    expect(wizardCalls).toBe(1);
    expect(wizardParams).toEqual({
      connectionString: "postgresql://a:b@c:5432/d",
      yes: true,
    });
    expect(result.message).toContain(WIZARD_SUCCESS_MESSAGE);
  });

  test("resolved connection fails connectivity: falls back to the wizard with a diagnostic", async () => {
    let wizardCalls = 0;
    registerWithDeps({
      performSetup: async () => ({
        ...BASE_RESULT,
        dbConnection: {
          found: true,
          connectionString: "postgresql://user:pass@stale-host:5432/db",
          source: "repo config (.minsky/config.yaml)",
          sourceName: "project",
          connectivity: { ok: false, error: "ECONNREFUSED" },
        },
      }),
      runInteractiveSetupDb: async () => {
        wizardCalls += 1;
        return { success: true, message: WIZARD_SUCCESS_MESSAGE };
      },
    });

    const result = await runCommand();

    expect(wizardCalls).toBe(1);
    expect(result.message).toContain("repo config");
    expect(result.message).toContain("ECONNREFUSED");
    expect(result.message).toContain(WIZARD_SUCCESS_MESSAGE);
  });

  test("idempotent re-run: the wizard only fires once across two consecutive setup calls", async () => {
    let wizardCalls = 0;
    let configWritten = false;

    registerWithDeps({
      performSetup: async () => ({
        ...BASE_RESULT,
        dbConnection: configWritten
          ? {
              found: true,
              connectionString: MADE_UP_CONNECTION,
              source: "user config (~/.config/minsky/config.yaml)",
              sourceName: "user",
              connectivity: { ok: true },
            }
          : { found: false },
      }),
      runInteractiveSetupDb: async () => {
        wizardCalls += 1;
        // Simulate the wizard having written the connection to user config, which the
        // NEXT `setup` invocation's config-loader resolution would now pick up.
        configWritten = true;
        return { success: true, message: WIZARD_SUCCESS_MESSAGE };
      },
    });

    const first = await runCommand();
    const second = await runCommand();

    expect(wizardCalls).toBe(1);
    expect(first.message).toContain(WIZARD_SUCCESS_MESSAGE);
    expect(second.message).toContain("Using existing Postgres connection from user config");
  });
});
