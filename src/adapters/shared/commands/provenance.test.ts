/**
 * Tests for provenance.get shared command
 *
 * @see mt#1085 — provenance.get MCP exposure
 */

import { describe, test, expect, beforeEach, afterEach, mock } from "bun:test";
import { z } from "zod";
import { createSharedCommandRegistry, CommandCategory } from "../command-registry";
import type { SharedCommandRegistry } from "../command-registry";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import type { ProvenanceRecord } from "@minsky/domain/provenance/types";
import { AuthorshipTier } from "@minsky/domain/provenance/types";
import { ProvenanceService } from "@minsky/domain/provenance/provenance-service";

// Type alias — keeps the "getProvenanceForArtifact" string literal in one place.
type GetProvenanceFn = InstanceType<typeof ProvenanceService>["getProvenanceForArtifact"];

// ---------------------------------------------------------------------------
// Shared test fixtures
// ---------------------------------------------------------------------------

const MOCK_RECORD: ProvenanceRecord = {
  id: "prov-abc123",
  artifactId: "42",
  artifactType: "pr",
  taskId: "mt#1085",
  sessionId: "session-xyz",
  transcriptId: null,
  taskOrigin: "human",
  specAuthorship: "human",
  initiationMode: "interactive",
  humanMessages: 5,
  totalMessages: 10,
  corrections: 1,
  participants: [],
  substantiveHumanInput: null,
  trajectoryChanges: null,
  authorshipTier: AuthorshipTier.HUMAN_AUTHORED,
  tierRationale: "preliminary tier",
  policyVersion: "1.0.0",
  judgingModel: null,
  computedAt: new Date("2026-01-01"),
  createdAt: new Date("2026-01-01"),
  updatedAt: new Date("2026-01-01"),
};

// ---------------------------------------------------------------------------
// Helper: build a minimal mock AppContainerInterface
// ---------------------------------------------------------------------------

function buildMockContainer(
  getProvenanceForArtifact: (
    artifactId: string,
    artifactType: string
  ) => Promise<ProvenanceRecord | null>
): AppContainerInterface {
  // Fake DB — never actually called; ProvenanceService is prototype-patched below
  const fakeDb = {} as never;

  const fakePersistenceProvider = {
    getDatabaseConnection: mock(() => Promise.resolve(fakeDb)),
  } as unknown as ReturnType<AppContainerInterface["get"]>;

  return {
    has: mock((key: string) => key === "persistence") as AppContainerInterface["has"],
    get: mock((_key: string) => fakePersistenceProvider) as AppContainerInterface["get"],
    // Stubs — the command never calls these
    register: mock(() => ({}) as AppContainerInterface),
    set: mock(() => ({}) as AppContainerInterface),
    initialize: mock(() => Promise.resolve()),
    close: mock(() => Promise.resolve()),
  };
}

// ---------------------------------------------------------------------------
// Helper: get command or throw (avoids non-null assertions in every test)
// ---------------------------------------------------------------------------

function requireCommand(registry: SharedCommandRegistry, id: string) {
  const cmd = registry.getCommand(id);
  if (!cmd) throw new Error(`Command ${id} not registered`);
  return cmd;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("provenance.get shared command", () => {
  let registry: SharedCommandRegistry;
  // Original prototype method — saved once per test and restored unconditionally
  // in afterEach so a mid-test throw cannot leave the prototype polluted.
  let originalGetProvenanceForArtifact: GetProvenanceFn | undefined;

  beforeEach(async () => {
    registry = createSharedCommandRegistry();
    const { registerProvenanceCommands } = await import("./provenance");
    registerProvenanceCommands(undefined, registry);
    originalGetProvenanceForArtifact = ProvenanceService.prototype.getProvenanceForArtifact;
  });

  afterEach(() => {
    mock.restore();
    // Unconditionally restore the prototype method — fires even if the test threw.
    if (originalGetProvenanceForArtifact !== undefined) {
      ProvenanceService.prototype.getProvenanceForArtifact = originalGetProvenanceForArtifact;
    }
  });

  test("is registered in the command registry", () => {
    const cmd = registry.getCommand("provenance.get");
    expect(cmd).toBeDefined();
    expect(cmd?.name).toBe("get");
    expect(cmd?.category).toBeDefined();
  });

  test("returns an existing provenance record", async () => {
    const getProvenanceForArtifact = mock(() => Promise.resolve(MOCK_RECORD));

    // Patch ProvenanceService at the prototype level so the dynamic import inside
    // the command sees the mock. afterEach restores this unconditionally.
    ProvenanceService.prototype.getProvenanceForArtifact =
      getProvenanceForArtifact as GetProvenanceFn;

    const container = buildMockContainer(getProvenanceForArtifact);
    const cmd = requireCommand(registry, "provenance.get");

    const result = await cmd.execute({ artifactId: "42", artifactType: "pr" }, { container });

    expect(result).toEqual(MOCK_RECORD);
    expect(getProvenanceForArtifact).toHaveBeenCalledWith("42", "pr");
  });

  test("returns null for a missing record", async () => {
    const getProvenanceForArtifact = mock(() => Promise.resolve(null));

    ProvenanceService.prototype.getProvenanceForArtifact =
      getProvenanceForArtifact as GetProvenanceFn;

    const container = buildMockContainer(getProvenanceForArtifact);
    const cmd = requireCommand(registry, "provenance.get");

    const result = await cmd.execute({ artifactId: "999", artifactType: "pr" }, { container });

    expect(result).toBeNull();
  });

  test("throws a validation error for an invalid artifactType", () => {
    const cmd = requireCommand(registry, "provenance.get");

    // artifactType must be one of the valid enum values; "unknown_type" is invalid.
    // The Zod schema validation is done by the registry bridge before execute() is
    // called in production, but we can verify the schema rejects the bad value here.
    const param = cmd.parameters["artifactType"];
    expect(param).toBeDefined();
    if (!param) return;
    const parsed = param.schema.safeParse("unknown_type");
    expect(parsed.success).toBe(false);
  });

  test("throws when persistence provider is missing from container", async () => {
    const emptyContainer: AppContainerInterface = {
      has: mock(() => false) as AppContainerInterface["has"],
      get: mock(() => {
        throw new Error("not found");
      }) as AppContainerInterface["get"],
      register: mock(() => ({}) as AppContainerInterface),
      set: mock(() => ({}) as AppContainerInterface),
      initialize: mock(() => Promise.resolve()),
      close: mock(() => Promise.resolve()),
    };

    const cmd = requireCommand(registry, "provenance.get");

    await expect(
      cmd.execute({ artifactId: "1", artifactType: "pr" }, { container: emptyContainer })
    ).rejects.toThrow("DI container missing 'persistence'");
  });
});

// ---------------------------------------------------------------------------
// provenance.recompute — deprecated alias for authorship.recompute
// ---------------------------------------------------------------------------

const PROVENANCE_RECOMPUTE_ID = "provenance.recompute";

describe("provenance.recompute deprecated alias", () => {
  test("provenance.recompute is registered when provenance commands are registered", async () => {
    const registry = createSharedCommandRegistry();
    const { registerProvenanceCommands } = await import("./provenance");
    registerProvenanceCommands(undefined, registry);

    const cmd = registry.getCommand(PROVENANCE_RECOMPUTE_ID);
    expect(cmd).toBeDefined();
    expect(cmd?.name).toBe("recompute");
    expect(cmd?.category).toBeDefined();
    expect(cmd?.description).toContain("DEPRECATED");
  });

  test("provenance.recompute delegates to authorship.recompute in the same registry", async () => {
    const registry = createSharedCommandRegistry();

    // Register a spy command in place of authorship.recompute so we can
    // verify delegation without pulling in the full DI stack.
    const recomputeResult = { processed: 5, updated: 3, skipped: 2, dryRun: false };
    const authorshipRecomputeExecute = mock(() => Promise.resolve(recomputeResult));
    registry.registerCommand({
      id: "authorship.recompute",
      category: CommandCategory.AUTHORSHIP,
      name: "recompute",
      description: "Stub",
      parameters: {
        dryRun: { schema: z.boolean(), required: false, defaultValue: false },
      },
      execute: authorshipRecomputeExecute,
    });

    const { registerProvenanceCommands } = await import("./provenance");
    registerProvenanceCommands(undefined, registry);
    registerProvenanceCommands(undefined, createSharedCommandRegistry());

    const cmd = requireCommand(registry, PROVENANCE_RECOMPUTE_ID);
    const result = await cmd.execute({ dryRun: false }, {});

    expect(authorshipRecomputeExecute).toHaveBeenCalledTimes(1);
    expect(authorshipRecomputeExecute).toHaveBeenCalledWith({ dryRun: false }, {});
    expect(result).toEqual(recomputeResult);
  });

  test("the production alias emits one deprecation event naming both commands", () => {
    // The old proxy read through a different object than the patched warning method.
    // Observe the real structured event in a fresh process, outside the silent preload.
    const probe = `
      import "reflect-metadata";
      import { createSharedCommandRegistry, CommandCategory } from "../command-registry";
      import { registerProvenanceCommands } from "./provenance";
      const registry = createSharedCommandRegistry();
      registry.registerCommand({
        id: "authorship.recompute", category: CommandCategory.AUTHORSHIP,
        name: "recompute", description: "fixture", parameters: {},
        execute: async ({ dryRun }) => ({ dryRun }),
      });
      registerProvenanceCommands(undefined, registry);
      await registry.getCommand("provenance.recompute").execute({ dryRun: true }, {});
    `;
    const child = Bun.spawnSync([process.execPath, "--no-env-file", "-e", probe], {
      cwd: import.meta.dir,
      env: { MINSKY_LOG_MODE: "STRUCTURED", LOGLEVEL: "warn" },
      timeout: 10000,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    const events = child.stdout
      .toString()
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    expect(events).toEqual([
      expect.objectContaining({
        level: "warn",
        command: PROVENANCE_RECOMPUTE_ID,
        replacement: "authorship.recompute",
      }),
    ]);
  });

  test("provenance.recompute throws when authorship.recompute is not registered", async () => {
    // Verify the alias fails cleanly if authorship commands were never registered.
    const registry = createSharedCommandRegistry();
    const { registerProvenanceCommands } = await import("./provenance");
    registerProvenanceCommands(undefined, registry);

    const cmd = requireCommand(registry, PROVENANCE_RECOMPUTE_ID);

    await expect(cmd.execute({ dryRun: false }, {})).rejects.toThrow(
      "authorship.recompute is not registered"
    );
  });
});
