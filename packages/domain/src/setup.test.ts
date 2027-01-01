/**
 * Tests for performSetup — the domain function behind `minsky setup`.
 *
 * Covers the round-trip regression introduced in mt#1939:
 * `minsky setup --client <X>` previously wrote `harness: <X>` as a **root key**
 * in `.minsky/config.local.yaml`, which was then rejected by the strict
 * config-schema validator on any subsequent CLI invocation.
 *
 * The fix: `harness` is now written under `workspace.harness`, which is a
 * recognised field in `workspaceConfigSchema`.
 */

import { describe, test, expect } from "bun:test";
import type { LocalDaemonEnsureOutcome } from "./setup";
import { log } from "@minsky/shared/logger";
import { parse as yamlParse } from "yaml";
import { createMockFilesystem } from "../../../src/utils/test-utils/filesystem/mock-filesystem";
import { performSetup } from "./setup";
import { resolveClaudeJsonPath } from "./mcp/claude-code-paths";
import { workspaceConfigSchema } from "./configuration/schemas";
import { mcpConfigSchema } from "./configuration/schemas/mcp";
import type { FsLike } from "./interfaces/fs-like";
import { PERSISTENCE_CONNECTION_STRING_KEY, type ResolveExistingConnectionDeps } from "./setup-db";
import type { ProvisionProjectRowDeps } from "./project/provision";
import type { ProjectsRepositoryDb } from "./project/projects-repository";

/**
 * Deterministic project-provisioning deps (mt#2934) that never touch git or a
 * live Postgres connection. Tests that are not exercising the provisioning
 * behavior itself must inject this so `performSetup` doesn't attempt a real
 * git-remote read (via `resolveProjectIdentity`'s tier-4 fallback) when
 * `dbConnection.found && connectivity.ok` is true.
 */
const NO_PROVISION_DEPS: ProvisionProjectRowDeps = {
  resolveIdentity: () => ({ kind: "unidentified", reason: "test stub — no identity" }),
};

/**
 * Deterministic "nothing configured" DB-resolution deps (mt#2502). Tests that are not
 * exercising the DB-connection-inheritance behavior itself must inject this so
 * `performSetup` never touches the real config loader or performs a live connectivity
 * probe against whatever Postgres connection happens to be configured on the machine
 * running the test suite.
 */
const NO_DB_DEPS: ResolveExistingConnectionDeps = {
  loadConfig: async () => ({ effectiveValues: {} }),
};

/** Shared fixture connection string used by the DB-inheritance + provisioning test blocks below. */
const TEST_CONNECTION_STRING = "postgresql://user:pass@host:5432/db";

// Minimal .minsky/config.yaml content — performSetup only needs the `mcp` block
// (defaulting to stdio transport when absent), so a tiny stub is sufficient.
const MINIMAL_PROJECT_CONFIG = `
mcp:
  transport: stdio
`;

const REPO_PATH = "/mock/repo";
const CONFIG_YAML_PATH = `${REPO_PATH}/.minsky/config.yaml`;

/**
 * Return type for makeMockFs: the FsLike interface passed to performSetup,
 * plus a readFileSync accessor for test assertions (no raw internal Map exposure).
 */
type MockFsHandle = FsLike & {
  /** Read a written file back as UTF-8 text — throws ENOENT if absent. */
  readFileSync(path: string, encoding: BufferEncoding): string;
  /** Remove a file from the mock store (for simulating missing-file scenarios). */
  deleteFile(path: string): void;
};

/**
 * Build a mock filesystem pre-populated with the minimal project config.
 * The mock filesystem automatically satisfies the `FsLike` interface used
 * by `performSetup` (async `exists`, `readFile`, `writeFile`, `mkdir`).
 *
 * Assertions on written files use `mockFs.readFileSync(path, "utf-8")` rather
 * than accessing internal Map state, so the tests are not coupled to mock
 * implementation details.
 */
function makeMockFs(): MockFsHandle {
  const mockFs = createMockFilesystem({ [CONFIG_YAML_PATH]: MINIMAL_PROJECT_CONFIG });
  // Build an object that satisfies FsLike using plain async wrappers (not createMock
  // wrappers, which return `void | T` and cause assignability errors).
  const fsLike: FsLike = {
    exists: (p: string) => Promise.resolve(mockFs.existsSync(p) as boolean),
    readFile: (p: string, _enc: BufferEncoding) => {
      if (!mockFs.existsSync(p)) return Promise.reject(new Error(`ENOENT: ${p}`));
      return Promise.resolve(mockFs.readFileSync(p, "utf-8") as string);
    },
    writeFile: (p: string, data: string) => {
      mockFs.writeFileSync(p, data);
      return Promise.resolve();
    },
    mkdir: (p: string, opts?: { recursive?: boolean }) => {
      mockFs.mkdirSync(p, opts);
      return Promise.resolve(undefined);
    },
    readdir: (p: string) => Promise.resolve(mockFs.readdirSync(p) as string[]),
    stat: (p: string) =>
      Promise.resolve(mockFs.statSync(p) as import("./interfaces/fs-like").FsStats),
    access: (p: string) => {
      if (!mockFs.existsSync(p)) return Promise.reject(new Error(`ENOENT: ${p}`));
      return Promise.resolve();
    },
    unlink: (_p: string) => Promise.resolve(),
    copyFile: (_src: string, _dest: string) => Promise.resolve(),
    rm: (_p: string, _opts?: { recursive?: boolean; force?: boolean }) => Promise.resolve(),
  };
  return Object.assign(fsLike, {
    readFileSync: (path: string, encoding: BufferEncoding) =>
      mockFs.readFileSync(path, encoding) as string,
    deleteFile: (path: string) => mockFs.files.delete(path),
  });
}

// ─── helpers ────────────────────────────────────────────────────────────────

/**
 * Read the written config.local.yaml content from the mock filesystem and
 * parse it as YAML.  Uses `readFileSync` (an exposed public API) rather than
 * accessing the internal Map directly.
 */
function readLocalConfig(mockHandle: MockFsHandle): Record<string, unknown> {
  const localConfigPath = `${REPO_PATH}/.minsky/config.local.yaml`;
  let raw: string;
  try {
    raw = mockHandle.readFileSync(localConfigPath, "utf-8");
  } catch {
    throw new Error(`config.local.yaml not written to ${localConfigPath}`);
  }
  return yamlParse(raw) as Record<string, unknown>;
}

// ─── schema round-trip tests ─────────────────────────────────────────────────

describe("performSetup — config.local.yaml schema round-trip (mt#1939)", () => {
  const clients = ["cursor", "claude-desktop", "claude-code", "codex", "vscode"] as const;

  for (const client of clients) {
    test(`--client ${client}: written YAML workspace section is accepted by workspaceConfigSchema`, async () => {
      const mockFs = makeMockFs();
      await performSetup({ repoPath: REPO_PATH, client, overwrite: true }, mockFs, NO_DB_DEPS);

      // Validate the `workspace` sub-object against workspaceConfigSchema rather
      // than the full root schema (which accepts any partial config because all
      // its fields are optional). Note config.local.yaml now ALSO carries an
      // `mcp` section (mt#4699) — it has its own round-trip test below.
      const parsed = readLocalConfig(mockFs);
      const result = workspaceConfigSchema.safeParse(parsed.workspace);

      expect(result.success).toBe(true);
      if (!result.success) {
        // Surface the actual validation error to help diagnose failures
        const issues = result.error.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("\n");
        throw new Error(`workspace config validation failed for client=${client}:\n${issues}`);
      }
    });

    test(`--client ${client}: harness is written under workspace.harness, not at root`, async () => {
      const mockFs = makeMockFs();
      await performSetup({ repoPath: REPO_PATH, client, overwrite: true }, mockFs, NO_DB_DEPS);

      const parsed = readLocalConfig(mockFs);

      // Root-level `harness` key must be absent
      expect(Object.keys(parsed)).not.toContain("harness");

      // workspace.harness must carry the client value
      const workspace = parsed.workspace as Record<string, unknown> | undefined;
      expect(workspace).toBeDefined();
      expect(workspace?.harness).toBe(client);
    });
  }
});

describe("performSetup — workspace.harnessSource (mt#5153)", () => {
  test("records how the harness was chosen beside it, and the schema accepts the pair", async () => {
    const mockFs = makeMockFs();
    await performSetup(
      { repoPath: REPO_PATH, client: "claude-code", harnessSource: "mcp-client", overwrite: true },
      mockFs,
      NO_DB_DEPS
    );

    const parsed = readLocalConfig(mockFs);
    const workspace = parsed.workspace as Record<string, unknown>;
    expect(workspace.harness).toBe("claude-code");
    expect(workspace.harnessSource).toBe("mcp-client");
    expect(workspaceConfigSchema.safeParse(workspace).success).toBe(true);
  });

  test("writes NO harnessSource key when the caller did not say — absent, not null", async () => {
    // A file with no source predates the field; `config doctor` (mt#5154) reads
    // absence as "unverified". A `null` would read as a fifth value.
    const mockFs = makeMockFs();
    await performSetup(
      { repoPath: REPO_PATH, client: "cursor", overwrite: true },
      mockFs,
      NO_DB_DEPS
    );

    const workspace = readLocalConfig(mockFs).workspace as Record<string, unknown>;
    expect(Object.keys(workspace)).not.toContain("harnessSource");
  });
});

// ─── mcp section moved to the local overlay (mt#4699) ────────────────────────

describe("performSetup — mcp lands in config.local.yaml, not config.yaml (mt#4699)", () => {
  test("writes an mcp section into the local overlay", async () => {
    const mockFs = makeMockFs();
    await performSetup(
      { repoPath: REPO_PATH, client: "claude-code", overwrite: true },
      mockFs,
      NO_DB_DEPS
    );

    const mcp = readLocalConfig(mockFs).mcp as Record<string, unknown> | undefined;
    expect(mcp).toBeDefined();
    expect(mcp?.transport).toBe("stdio");
  });

  test("falls back to stdio when NOTHING supplies a transport", async () => {
    // Deliberately not the fixture, which carries `mcp: transport: stdio` of its
    // own — with it in place the assertion above passes by reading the project
    // config, not by exercising the default. This is the default's own test.
    const mockFs = makeMockFs();
    await mockFs.writeFile(CONFIG_YAML_PATH, `\ntasks:\n  backend: minsky\n`);

    await performSetup(
      { repoPath: REPO_PATH, client: "claude-code", overwrite: true },
      mockFs,
      NO_DB_DEPS
    );

    expect((readLocalConfig(mockFs).mcp as Record<string, unknown>).transport).toBe("stdio");
  });

  test("the written mcp section is accepted by mcpConfigSchema", async () => {
    // mt#1939's lesson: config.local.yaml is schema-validated, so a section
    // written in the wrong shape is rejected at load time rather than here.
    const mockFs = makeMockFs();
    await performSetup(
      { repoPath: REPO_PATH, client: "claude-code", overwrite: true, mcp: { transport: "stdio" } },
      mockFs,
      NO_DB_DEPS
    );

    const result = mcpConfigSchema.safeParse(readLocalConfig(mockFs).mcp);
    expect(result.success).toBe(true);
    if (!result.success) {
      throw new Error(
        `mcp config validation failed:\n${result.error.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("\n")}`
      );
    }
  });

  test("explicitly-passed options carry transport, port and host through", async () => {
    const mockFs = makeMockFs();
    await performSetup(
      {
        repoPath: REPO_PATH,
        client: "claude-code",
        overwrite: true,
        mcp: { transport: "httpStream", port: 9999, host: "127.0.0.1" },
      },
      mockFs,
      NO_DB_DEPS
    );

    const mcp = readLocalConfig(mockFs).mcp as Record<string, unknown>;
    expect(mcp.transport).toBe("httpStream");
    expect(mcp.port).toBe(9999);
    expect(mcp.host).toBe("127.0.0.1");
  });

  test("port and host are omitted entirely when not supplied", async () => {
    const mockFs = makeMockFs();
    await performSetup(
      { repoPath: REPO_PATH, client: "claude-code", overwrite: true },
      mockFs,
      NO_DB_DEPS
    );

    const mcp = readLocalConfig(mockFs).mcp as Record<string, unknown>;
    expect("port" in mcp).toBe(false);
    expect("host" in mcp).toBe(false);
  });

  test("BACK-COMPAT: a pre-mt#4699 config.yaml carrying mcp is still honoured", async () => {
    // Projects initialized before this change still have `mcp` in the committed
    // config. performSetup must keep reading it when nothing is passed
    // explicitly, or those projects would silently fall back to stdio.
    const mockFs = makeMockFs();
    // Replaces the fixture rather than appending: MINIMAL_PROJECT_CONFIG is
    // itself just an `mcp` block, so appending would duplicate the key.
    await mockFs.writeFile(CONFIG_YAML_PATH, `\nmcp:\n  transport: sse\n  port: 4321\n`);

    await performSetup(
      { repoPath: REPO_PATH, client: "claude-code", overwrite: true },
      mockFs,
      NO_DB_DEPS
    );

    const mcp = readLocalConfig(mockFs).mcp as Record<string, unknown>;
    expect(mcp.transport).toBe("sse");
    expect(mcp.port).toBe(4321);
  });

  test("explicit options WIN over a config.yaml mcp section", async () => {
    const mockFs = makeMockFs();
    await mockFs.writeFile(CONFIG_YAML_PATH, `\nmcp:\n  transport: sse\n`);

    await performSetup(
      { repoPath: REPO_PATH, client: "claude-code", overwrite: true, mcp: { transport: "stdio" } },
      mockFs,
      NO_DB_DEPS
    );

    expect((readLocalConfig(mockFs).mcp as Record<string, unknown>).transport).toBe("stdio");
  });
});

describe("performSetup — baseline behaviour", () => {
  test("writes workspace.mainPath to the repo path", async () => {
    const mockFs = makeMockFs();
    await performSetup(
      { repoPath: REPO_PATH, client: "cursor", overwrite: true },
      mockFs,
      NO_DB_DEPS
    );

    const parsed = readLocalConfig(mockFs);
    const workspace = parsed.workspace as Record<string, unknown> | undefined;
    expect(workspace?.mainPath).toBe(REPO_PATH);
  });

  test("returns success with localConfigPath and client", async () => {
    const mockFs = makeMockFs();
    const result = await performSetup(
      { repoPath: REPO_PATH, client: "cursor", overwrite: true },
      mockFs,
      NO_DB_DEPS
    );

    expect(result.success).toBe(true);
    expect(result.localConfigPath).toBe(`${REPO_PATH}/.minsky/config.local.yaml`);
    expect(result.client).toBe("cursor");
  });

  test("throws when .minsky/config.yaml does not exist", async () => {
    const mockFs = makeMockFs();
    // Remove the project config so the guard fires
    mockFs.deleteFile(CONFIG_YAML_PATH);

    await expect(
      performSetup({ repoPath: REPO_PATH, client: "cursor", overwrite: true }, mockFs, NO_DB_DEPS)
    ).rejects.toThrow("No .minsky/config.yaml found");
  });
});

describe("performSetup — DB-connection inheritance (mt#2502)", () => {
  test("nothing resolves: dbConnection.found is false", async () => {
    const mockFs = makeMockFs();
    const result = await performSetup(
      { repoPath: REPO_PATH, client: "cursor", overwrite: true },
      mockFs,
      NO_DB_DEPS
    );

    expect(result.dbConnection).toEqual({ found: false });
  });

  test("resolves from user config and reuses after a passing connectivity check", async () => {
    const mockFs = makeMockFs();
    let connectivityCalls = 0;
    const result = await performSetup(
      { repoPath: REPO_PATH, client: "cursor", overwrite: true },
      mockFs,
      {
        loadConfig: async () => ({
          effectiveValues: {
            [PERSISTENCE_CONNECTION_STRING_KEY]: {
              value: TEST_CONNECTION_STRING,
              source: "user",
              path: PERSISTENCE_CONNECTION_STRING_KEY,
            },
          },
        }),
        verifyConnectivity: async (cs) => {
          connectivityCalls += 1;
          expect(cs).toBe(TEST_CONNECTION_STRING);
          return { ok: true };
        },
      },
      NO_PROVISION_DEPS
    );

    expect(result.dbConnection.found).toBe(true);
    expect(result.dbConnection.source).toContain("user config");
    expect(result.dbConnection.connectivity).toEqual({ ok: true });
    expect(connectivityCalls).toBe(1);
  });

  test("resolves but connectivity fails: reports the failure, does not throw", async () => {
    const mockFs = makeMockFs();
    const result = await performSetup(
      { repoPath: REPO_PATH, client: "cursor", overwrite: true },
      mockFs,
      {
        loadConfig: async () => ({
          effectiveValues: {
            [PERSISTENCE_CONNECTION_STRING_KEY]: {
              value: "postgresql://user:pass@stale-host:5432/db",
              source: "project",
              path: PERSISTENCE_CONNECTION_STRING_KEY,
            },
          },
        }),
        verifyConnectivity: async () => ({ ok: false, error: "ECONNREFUSED" }),
      }
    );

    expect(result.dbConnection.found).toBe(true);
    expect(result.dbConnection.source).toContain("repo config");
    expect(result.dbConnection.connectivity).toEqual({ ok: false, error: "ECONNREFUSED" });
  });
});

describe("performSetup — project-row provisioning (mt#2934)", () => {
  const CONFIRMED_DB_DEPS: ResolveExistingConnectionDeps = {
    loadConfig: async () => ({
      effectiveValues: {
        [PERSISTENCE_CONNECTION_STRING_KEY]: {
          value: TEST_CONNECTION_STRING,
          source: "user",
          path: PERSISTENCE_CONNECTION_STRING_KEY,
        },
      },
    }),
    verifyConnectivity: async () => ({ ok: true }),
  };

  function makeFakeProjectsDb(): {
    db: ProjectsRepositoryDb;
    inserted: Array<{ slug: string; repoUrl: string | null; displayName?: string | null }>;
  } {
    const inserted: Array<{ slug: string; repoUrl: string | null; displayName?: string | null }> =
      [];
    const db: ProjectsRepositoryDb = {
      select() {
        throw new Error("not used by ensureProjectRow");
      },
      insert() {
        return {
          values(v: { slug: string; repoUrl: string | null; displayName?: string | null }) {
            return {
              onConflictDoNothing() {
                inserted.push(v);
                return Promise.resolve([]);
              },
            };
          },
        };
      },
    };
    return { db, inserted };
  }

  test("a confirmed live connection triggers ensureProjectRow with the resolved slug", async () => {
    const mockFs = makeMockFs();
    const { db, inserted } = makeFakeProjectsDb();
    const connectCalls: string[] = [];

    await performSetup(
      { repoPath: REPO_PATH, client: "cursor", overwrite: true },
      mockFs,
      CONFIRMED_DB_DEPS,
      {
        resolveIdentity: () => ({ kind: "resolved", slug: "acme/widgets", source: "config-slug" }),
        deriveRemoteUrl: () => "https://github.com/acme/widgets.git",
        connect: async (cs) => {
          connectCalls.push(cs);
          return { db, close: async () => {} };
        },
      }
    );

    expect(connectCalls).toEqual([TEST_CONNECTION_STRING]);
    // displayName (mt#4729): auto-derived from the slug when no explicit
    // override is given — see deriveDisplayNameFromSlug (./project/slug.ts).
    expect(inserted).toEqual([
      {
        slug: "acme/widgets",
        repoUrl: "https://github.com/acme/widgets.git",
        displayName: "Widgets",
      },
    ]);
  });

  test("no connection resolved: provisioning is never attempted", async () => {
    const mockFs = makeMockFs();
    const connectCalls: string[] = [];

    await performSetup(
      { repoPath: REPO_PATH, client: "cursor", overwrite: true },
      mockFs,
      NO_DB_DEPS,
      {
        connect: async (cs) => {
          connectCalls.push(cs);
          throw new Error("should not be called");
        },
      }
    );

    expect(connectCalls).toHaveLength(0);
  });

  test("connection resolved but connectivity fails: provisioning is never attempted", async () => {
    const mockFs = makeMockFs();
    const connectCalls: string[] = [];

    await performSetup(
      { repoPath: REPO_PATH, client: "cursor", overwrite: true },
      mockFs,
      {
        loadConfig: CONFIRMED_DB_DEPS.loadConfig,
        verifyConnectivity: async () => ({ ok: false, error: "ECONNREFUSED" }),
      },
      {
        connect: async (cs) => {
          connectCalls.push(cs);
          throw new Error("should not be called");
        },
      }
    );

    expect(connectCalls).toHaveLength(0);
  });

  test("unresolved project identity: ensureProjectRow is skipped, setup still succeeds", async () => {
    const mockFs = makeMockFs();
    const connectCalls: string[] = [];

    const result = await performSetup(
      { repoPath: REPO_PATH, client: "cursor", overwrite: true },
      mockFs,
      CONFIRMED_DB_DEPS,
      {
        resolveIdentity: () => ({ kind: "unidentified", reason: "no slug derivable" }),
        connect: async (cs) => {
          connectCalls.push(cs);
          throw new Error("should not be called");
        },
      }
    );

    expect(result.success).toBe(true);
    expect(connectCalls).toHaveLength(0);
  });

  test("a provisioning error (e.g. insert failure) does not fail setup overall", async () => {
    const mockFs = makeMockFs();

    const result = await performSetup(
      { repoPath: REPO_PATH, client: "cursor", overwrite: true },
      mockFs,
      CONFIRMED_DB_DEPS,
      {
        resolveIdentity: () => ({ kind: "resolved", slug: "acme/widgets", source: "config-slug" }),
        connect: async () => ({
          db: {
            select() {
              throw new Error("unused");
            },
            insert() {
              throw new Error("connection dropped mid-insert");
            },
          },
          close: async () => {},
        }),
      }
    );

    expect(result.success).toBe(true);
  });
});

describe("mt#4707 — ensuring the shared local daemon at setup time", () => {
  /**
   * A stand-in endpoint. The real one is supplied by the `src/`-side adapter,
   * which derives it from the canonical host/port constants — the domain never
   * builds this string, which is the point of carrying it on the outcome
   * (PR #3658 R3).
   */
  const DAEMON_URL = "http://127.0.0.1:48765/mcp";
  const UNAVAILABLE_REASON = "port 48765 is answered by something else";

  /**
   * A recording seam. `performSetup` cannot construct the real
   * `ensureLocalDaemonForSetup` (it lives under `src/`), so what is asserted
   * here is the DECISION: whether the step is invoked, for which client, and
   * at what point relative to the config write.
   */
  function recordingDaemonDep(
    outcome: LocalDaemonEnsureOutcome = { kind: "started", url: DAEMON_URL }
  ) {
    const calls: string[] = [];
    return {
      calls,
      dep: {
        ensureLocalDaemon: async (repoPath: string) => {
          calls.push(repoPath);
          return outcome;
        },
      },
    };
  }

  test("SC1: a claude-code setup ensures the daemon and reports what happened", async () => {
    const mockFs = makeMockFs();
    const { calls, dep } = recordingDaemonDep({ kind: "started", url: DAEMON_URL });

    const result = await performSetup(
      { repoPath: REPO_PATH, client: "claude-code" },
      mockFs,
      NO_DB_DEPS,
      NO_PROVISION_DEPS,
      dep
    );

    expect(calls).toEqual([REPO_PATH]);
    expect(result.localDaemon).toEqual({ kind: "started", url: DAEMON_URL });
  });

  test("SC2: an already-serving daemon is reported, not started again", async () => {
    const mockFs = makeMockFs();
    const { dep } = recordingDaemonDep({ kind: "already-running", url: DAEMON_URL });

    const result = await performSetup(
      { repoPath: REPO_PATH, client: "claude-code" },
      mockFs,
      NO_DB_DEPS,
      NO_PROVISION_DEPS,
      dep
    );

    // Idempotence is enforced inside `ensureDaemonRunning`, which probes health
    // before spawning; what this layer owes is reporting the distinction rather
    // than flattening both into "done".
    expect(result.localDaemon).toEqual({ kind: "already-running", url: DAEMON_URL });
  });

  test("SC3: registrars that still spawn mcp start do not gain a daemon dependency", async () => {
    // vscode, windsurf and codex still emit the stdio-spawn form and talk to no
    // daemon. Cursor now writes the same shim as Claude Code (mt#6884), so it
    // is covered by the Cursor cases below rather than this list.
    for (const client of ["vscode", "windsurf", "codex"]) {
      const mockFs = makeMockFs();
      const { calls, dep } = recordingDaemonDep();

      const result = await performSetup(
        { repoPath: REPO_PATH, client },
        mockFs,
        NO_DB_DEPS,
        NO_PROVISION_DEPS,
        dep
      );

      expect(calls).toEqual([]);
      expect(result.localDaemon).toBeUndefined();
    }
  });

  test("a cursor setup ensures the daemon and reports that it started", async () => {
    const mockFs = makeMockFs();
    const { calls, dep } = recordingDaemonDep({ kind: "started", url: DAEMON_URL });

    const result = await performSetup(
      { repoPath: REPO_PATH, client: "cursor" },
      mockFs,
      NO_DB_DEPS,
      NO_PROVISION_DEPS,
      dep
    );

    expect(calls).toEqual([REPO_PATH]);
    expect(result.localDaemon).toEqual({ kind: "started", url: DAEMON_URL });
  });

  test("a cursor setup reports an already-serving daemon without starting another", async () => {
    const mockFs = makeMockFs();
    const { calls, dep } = recordingDaemonDep({ kind: "already-running", url: DAEMON_URL });

    const result = await performSetup(
      { repoPath: REPO_PATH, client: "cursor" },
      mockFs,
      NO_DB_DEPS,
      NO_PROVISION_DEPS,
      dep
    );

    expect(calls).toEqual([REPO_PATH]);
    expect(result.localDaemon).toEqual({ kind: "already-running", url: DAEMON_URL });
  });

  test("a retained Claude Code minsky-server shim still starts the daemon", async () => {
    const mockFs = makeMockFs();
    const claudeConfig = resolveClaudeJsonPath();
    await mockFs.writeFile(
      claudeConfig,
      JSON.stringify({
        mcpServers: {
          minsky: { url: "https://example.invalid/mcp" },
          "minsky-server": {
            command: "minsky",
            args: ["mcp", "shim", "--url", DAEMON_URL],
          },
        },
      })
    );
    const { calls, dep } = recordingDaemonDep({ kind: "started", url: DAEMON_URL });

    const result = await performSetup(
      { repoPath: REPO_PATH, client: "claude-code" },
      mockFs,
      NO_DB_DEPS,
      NO_PROVISION_DEPS,
      dep
    );

    expect(result.registration.outcome).toBe("left-alone");
    expect(calls).toEqual([REPO_PATH]);
    expect(result.localDaemon).toEqual({ kind: "started", url: DAEMON_URL });
  });

  test("a disabled retained Claude Code minsky-server shim does not start the daemon", async () => {
    const mockFs = makeMockFs();
    const claudeConfig = resolveClaudeJsonPath();
    await mockFs.writeFile(
      claudeConfig,
      JSON.stringify({
        mcpServers: {
          minsky: { url: "https://example.invalid/mcp" },
          "minsky-server": {
            command: "minsky",
            args: ["mcp", "shim", "--url", DAEMON_URL],
            disabled: true,
          },
        },
      })
    );
    const { calls, dep } = recordingDaemonDep({ kind: "started", url: DAEMON_URL });

    const result = await performSetup(
      { repoPath: REPO_PATH, client: "claude-code" },
      mockFs,
      NO_DB_DEPS,
      NO_PROVISION_DEPS,
      dep
    );

    expect(result.registration.outcome).toBe("left-alone");
    expect(calls).toEqual([]);
    expect(result.localDaemon).toBeUndefined();
  });

  test("a foreign Cursor minsky entry left alone does not start the daemon", async () => {
    const mockFs = makeMockFs();
    const foreign = JSON.stringify({
      mcpServers: { minsky: { url: "https://example.invalid/mcp" } },
    });
    await mockFs.writeFile(`${REPO_PATH}/.cursor/mcp.json`, foreign);
    const { calls, dep } = recordingDaemonDep({ kind: "started", url: DAEMON_URL });

    const result = await performSetup(
      { repoPath: REPO_PATH, client: "cursor" },
      mockFs,
      NO_DB_DEPS,
      NO_PROVISION_DEPS,
      dep
    );

    expect(result.registration.outcome).toBe("left-alone");
    expect(calls).toEqual([]);
    expect(result.localDaemon).toBeUndefined();
    expect(mockFs.readFileSync(`${REPO_PATH}/.cursor/mcp.json`, "utf-8")).toBe(foreign);
  });

  test("grok setup writes the Grok-readable mcp.json shim and records harness grok", async () => {
    const mockFs = makeMockFs();
    const { calls, dep } = recordingDaemonDep({ kind: "started", url: DAEMON_URL });

    const result = await performSetup(
      { repoPath: REPO_PATH, client: "grok" },
      mockFs,
      NO_DB_DEPS,
      NO_PROVISION_DEPS,
      dep
    );

    expect(result.success).toBe(true);
    expect(result.client).toBe("grok");
    expect(result.harnessConfigPath).toBe(`${REPO_PATH}/.cursor/mcp.json`);
    expect(mockFs.readFileSync(result.localConfigPath, "utf-8")).toContain("harness: grok");
    const written = JSON.parse(mockFs.readFileSync(result.harnessConfigPath, "utf-8"));
    expect(written.mcpServers.minsky.args).toEqual(["mcp", "shim", "--url", DAEMON_URL]);
    expect(calls).toEqual([REPO_PATH]);
  });

  test("an unavailable daemon does not fail cursor setup — the shim is still written", async () => {
    const mockFs = makeMockFs();
    const result = await performSetup(
      { repoPath: REPO_PATH, client: "cursor" },
      mockFs,
      NO_DB_DEPS,
      NO_PROVISION_DEPS,
      {
        ensureLocalDaemon: async () => ({
          kind: "unavailable",
          reason: UNAVAILABLE_REASON,
        }),
      }
    );

    expect(result.success).toBe(true);
    expect(result.localDaemon).toEqual({
      kind: "unavailable",
      reason: UNAVAILABLE_REASON,
    });
    const written = JSON.parse(mockFs.readFileSync(result.harnessConfigPath, "utf-8"));
    expect(written.mcpServers.minsky.args).toEqual(["mcp", "shim", "--url", DAEMON_URL]);
  });

  test("the daemon step runs BEFORE any config is written (mt#4337's invariant)", async () => {
    // `ensureDaemonRunning`'s refusals all end "Nothing has been written." —
    // true only while nothing has been. This asserts the ordering that keeps
    // those messages honest, rather than trusting statement order to hold
    // through a future edit.
    const mockFs = makeMockFs();
    const order: string[] = [];
    const originalWriteFile = mockFs.writeFile.bind(mockFs);
    mockFs.writeFile = (p: string, data: string) => {
      order.push(`write:${p}`);
      return originalWriteFile(p, data);
    };

    await performSetup(
      { repoPath: REPO_PATH, client: "claude-code" },
      mockFs,
      NO_DB_DEPS,
      NO_PROVISION_DEPS,
      {
        ensureLocalDaemon: async () => {
          order.push("ensure-daemon");
          return { kind: "started", url: DAEMON_URL } as const;
        },
      }
    );

    expect(order[0]).toBe("ensure-daemon");
    expect(order.filter((e) => e.startsWith("write:")).length).toBeGreaterThan(0);
  });

  test("PR #3658 R2 — the 'config was written' claim is made AFTER the writes", async () => {
    // The daemon ACTION must precede the first write (test above) and the
    // operator CLAIM must follow the last one, because it says the config has
    // been written. Emitting it beside the action stated that in the past tense
    // while it was still false — and would have been flatly wrong had the write
    // then thrown. Two requirements pulling opposite ways; both are pinned.
    const mockFs = makeMockFs();
    const order: string[] = [];
    const originalWriteFile = mockFs.writeFile.bind(mockFs);
    mockFs.writeFile = (p: string, data: string) => {
      order.push("write");
      return originalWriteFile(p, data);
    };

    const cliWarn = log.cliWarn;
    (log as { cliWarn: (m: string) => void }).cliWarn = (message: string) => {
      if (message.includes("shared MCP daemon")) order.push("claim");
    };

    try {
      await performSetup(
        { repoPath: REPO_PATH, client: "claude-code" },
        mockFs,
        NO_DB_DEPS,
        NO_PROVISION_DEPS,
        {
          ensureLocalDaemon: async () => {
            order.push("ensure-daemon");
            return { kind: "unavailable", reason: "something else holds the port" };
          },
        }
      );
    } finally {
      (log as { cliWarn: (m: string) => void }).cliWarn = cliWarn;
    }

    const claimIndex = order.indexOf("claim");
    const lastWriteIndex = order.lastIndexOf("write");
    expect(order[0]).toBe("ensure-daemon");
    expect(claimIndex).toBeGreaterThan(lastWriteIndex);
  });

  test("an unavailable daemon does not fail setup — the config is still written", async () => {
    const mockFs = makeMockFs();
    const result = await performSetup(
      { repoPath: REPO_PATH, client: "claude-code" },
      mockFs,
      NO_DB_DEPS,
      NO_PROVISION_DEPS,
      {
        ensureLocalDaemon: async () => ({
          kind: "unavailable",
          reason: UNAVAILABLE_REASON,
        }),
      }
    );

    // The written config is CORRECT without a daemon; it is merely inert. A
    // project that is otherwise set up must not report failure because one
    // machine-local process could not start.
    expect(result.success).toBe(true);
    expect(result.localDaemon).toEqual({
      kind: "unavailable",
      reason: UNAVAILABLE_REASON,
    });
    expect(mockFs.readFileSync(result.localConfigPath, "utf-8")).toContain("claude-code");
  });

  test("a caller that injects nothing is unaffected", async () => {
    // Every pre-mt#4707 caller passes four arguments. The step must be absent,
    // not crash on a missing dep.
    const mockFs = makeMockFs();
    const result = await performSetup(
      { repoPath: REPO_PATH, client: "claude-code" },
      mockFs,
      NO_DB_DEPS,
      NO_PROVISION_DEPS
    );

    expect(result.success).toBe(true);
    expect(result.localDaemon).toBeUndefined();
  });
});

// ─── --overwrite preserves user-authored sections (mt#5017) ──────────────────

/**
 * `setup --overwrite` used to write a freshly generated `{ workspace, mcp }`
 * over the whole of `config.local.yaml`, dropping every other top-level key.
 * Measured on main before the fix: a hand-written `persistence` block — the one
 * holding the Postgres connection string — went from
 * `["workspace","mcp","persistence"]` to `["workspace","mcp"]`, silently, and
 * the same run then failed asking for the connection string it had just
 * destroyed.
 */
describe("performSetup — --overwrite merges rather than replacing (mt#5017)", () => {
  const LOCAL_CONFIG_PATH = `${REPO_PATH}/.minsky/config.local.yaml`;

  const USER_AUTHORED = `workspace:
  mainPath: /stale/path
persistence:
  backend: postgres
  postgres:
    connectionString: postgresql://someone@localhost:5432/theirdb
`;

  test("AT1: a user-authored persistence section survives --overwrite", async () => {
    const mockFs = makeMockFs();
    await mockFs.writeFile(LOCAL_CONFIG_PATH, USER_AUTHORED);

    await performSetup(
      { repoPath: REPO_PATH, client: "cursor", overwrite: true },
      mockFs,
      NO_DB_DEPS
    );

    const parsed = readLocalConfig(mockFs);
    expect(Object.keys(parsed)).toContain("persistence");

    const persistence = parsed.persistence as Record<string, unknown>;
    const postgres = persistence.postgres as Record<string, unknown>;
    expect(postgres.connectionString).toBe("postgresql://someone@localhost:5432/theirdb");
  });

  test("AT3: the sections setup owns are still refreshed, so --overwrite is not a no-op", async () => {
    const mockFs = makeMockFs();
    await mockFs.writeFile(LOCAL_CONFIG_PATH, USER_AUTHORED);

    await performSetup(
      { repoPath: REPO_PATH, client: "cursor", overwrite: true },
      mockFs,
      NO_DB_DEPS
    );

    const parsed = readLocalConfig(mockFs);
    const workspace = parsed.workspace as Record<string, unknown>;

    // The stale mainPath is replaced, and harness is (re)written — setup owns
    // this whole section, so preserving it would be the opposite failure.
    expect(workspace.mainPath).toBe(REPO_PATH);
    expect(workspace.harness).toBe("cursor");
    expect(Object.keys(parsed)).toContain("mcp");
  });

  test("a file with no user-authored sections is regenerated with nothing extra", async () => {
    const mockFs = makeMockFs();
    await mockFs.writeFile(
      LOCAL_CONFIG_PATH,
      `workspace:\n  mainPath: /stale/path\n  harness: cursor\nmcp:\n  transport: stdio\n`
    );

    await performSetup(
      { repoPath: REPO_PATH, client: "cursor", overwrite: true },
      mockFs,
      NO_DB_DEPS
    );

    const parsed = readLocalConfig(mockFs);
    expect(Object.keys(parsed).sort()).toEqual(["mcp", "workspace"]);
  });

  test("preserves an unrelated section too — the rule is by KEY, not a persistence special case", async () => {
    const mockFs = makeMockFs();
    await mockFs.writeFile(
      LOCAL_CONFIG_PATH,
      `workspace:\n  mainPath: /stale/path\nlogger:\n  level: debug\n`
    );

    await performSetup(
      { repoPath: REPO_PATH, client: "cursor", overwrite: true },
      mockFs,
      NO_DB_DEPS
    );

    const parsed = readLocalConfig(mockFs);
    const logger = parsed.logger as Record<string, unknown>;
    expect(logger.level).toBe("debug");
  });

  test("the first setup in a project still writes the file when none exists", async () => {
    const mockFs = makeMockFs();
    // No config.local.yaml seeded — the fresh-project path.
    await performSetup(
      { repoPath: REPO_PATH, client: "cursor", overwrite: true },
      mockFs,
      NO_DB_DEPS
    );

    const parsed = readLocalConfig(mockFs);
    expect(Object.keys(parsed).sort()).toEqual(["mcp", "workspace"]);
  });
});

// ─── the merge outcome is observable from the result (PR #3685 R1) ───────────

/**
 * `preservedLocalConfigKeys` is returned so this is assertable from
 * performSetup's own value. Patching `log.cli` would test what the logger
 * received rather than what setup decided.
 */
describe("performSetup — preserved sections are reported on the result (mt#5017)", () => {
  const LOCAL_CONFIG_PATH = `${REPO_PATH}/.minsky/config.local.yaml`;

  test("names the sections it kept", async () => {
    const mockFs = makeMockFs();
    await mockFs.writeFile(
      LOCAL_CONFIG_PATH,
      `workspace:\n  mainPath: /stale\npersistence:\n  backend: postgres\nlogger:\n  level: debug\n`
    );

    const result = await performSetup(
      { repoPath: REPO_PATH, client: "cursor", overwrite: true },
      mockFs,
      NO_DB_DEPS
    );

    expect(result.preservedLocalConfigKeys.sort()).toEqual(["logger", "persistence"]);
  });

  test("is empty — not absent — when there was nothing to keep", async () => {
    const mockFs = makeMockFs();
    const result = await performSetup(
      { repoPath: REPO_PATH, client: "cursor", overwrite: true },
      mockFs,
      NO_DB_DEPS
    );

    expect(result.preservedLocalConfigKeys).toEqual([]);
  });

  test("does not report the sections setup itself owns", async () => {
    const mockFs = makeMockFs();
    await mockFs.writeFile(
      LOCAL_CONFIG_PATH,
      `workspace:\n  mainPath: /stale\nmcp:\n  transport: stdio\n`
    );

    const result = await performSetup(
      { repoPath: REPO_PATH, client: "cursor", overwrite: true },
      mockFs,
      NO_DB_DEPS
    );

    expect(result.preservedLocalConfigKeys).toEqual([]);
  });
});

// ─── what setup says about the file it refreshed (mt#5778) ───────────────────

describe("performSetup — the report on config.local.yaml (mt#5778)", () => {
  const LOCAL_CONFIG_PATH = `${REPO_PATH}/.minsky/config.local.yaml`;

  async function setupRecordingReports(mockFs: MockFsHandle) {
    const reports: Array<{ keptExisting: boolean }> = [];
    await performSetup(
      { repoPath: REPO_PATH, client: "cursor", overwrite: true },
      mockFs,
      NO_DB_DEPS,
      NO_PROVISION_DEPS,
      { reportLocalConfigRefresh: (_message, fields) => reports.push(fields) }
    );
    return reports;
  }

  test("does not say that sections were kept when none were", async () => {
    expect(await setupRecordingReports(makeMockFs())).toEqual([{ keptExisting: false }]);
  });

  test("says that sections were kept when some were", async () => {
    const mockFs = makeMockFs();
    await mockFs.writeFile(LOCAL_CONFIG_PATH, `logger:\n  level: debug\n`);

    expect(await setupRecordingReports(mockFs)).toEqual([{ keptExisting: true }]);
  });
});

// ─── an unparseable local config fails closed (PR #3685 R1) ──────────────────

describe("performSetup — refuses to overwrite an unparseable config.local.yaml (mt#5017)", () => {
  const LOCAL_CONFIG_PATH = `${REPO_PATH}/.minsky/config.local.yaml`;

  /**
   * Behaviour CHANGE, and the intended one: setup used to replace an unparseable
   * local config outright. It now refuses, because the keys it cannot read are
   * exactly the ones it must not discard — that is this task's whole point.
   */
  test("throws rather than silently replacing it", async () => {
    const mockFs = makeMockFs();
    await mockFs.writeFile(LOCAL_CONFIG_PATH, "persistence:\n  - [unclosed\n:::not yaml:::\n");

    await expect(
      performSetup({ repoPath: REPO_PATH, client: "cursor", overwrite: true }, mockFs, NO_DB_DEPS)
    ).rejects.toThrow(/Cannot merge into the existing config/);
  });

  test("names `minsky setup` in its guidance, not `minsky init`", async () => {
    const mockFs = makeMockFs();
    await mockFs.writeFile(LOCAL_CONFIG_PATH, "persistence:\n  - [unclosed\n:::not yaml:::\n");

    let message = "";
    try {
      await performSetup(
        { repoPath: REPO_PATH, client: "cursor", overwrite: true },
        mockFs,
        NO_DB_DEPS
      );
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    // Re-running `minsky init --overwrite` would not rewrite this file, so
    // pointing the reader there is worse than saying nothing.
    expect(message).toContain("minsky setup --overwrite");
    expect(message).not.toContain("minsky init");
  });
});

describe("performSetup reports what registration did (mt#5163)", () => {
  const CURSOR_CONFIG = `${REPO_PATH}/.cursor/mcp.json`;
  const FOREIGN = JSON.stringify({ mcpServers: { minsky: { command: "something-else" } } });

  test("returns the outcome and puts it in the message", async () => {
    const mockFs = makeMockFs();

    const result = await performSetup(
      { repoPath: REPO_PATH, client: "cursor" },
      mockFs,
      NO_DB_DEPS
    );

    expect(result.registration.outcome).toBe("added");
    expect(result.message).toContain("(added)");
  });

  test("writes the local-daemon shim into .cursor/mcp.json (mt#6884)", async () => {
    const mockFs = makeMockFs();

    await performSetup({ repoPath: REPO_PATH, client: "cursor" }, mockFs, NO_DB_DEPS);

    const written = JSON.parse(mockFs.readFileSync(CURSOR_CONFIG, "utf-8"));
    // Updating test expectation: Cursor setup writes mcp shim, not mcp start.
    expect(written.mcpServers.minsky.args).toEqual([
      "mcp",
      "shim",
      "--url",
      "http://127.0.0.1:48765/mcp",
    ]);
  });

  test("its own overwrite default does not replace an entry that is not Minsky's", async () => {
    const mockFs = makeMockFs();
    await mockFs.writeFile(CURSOR_CONFIG, FOREIGN);

    const result = await performSetup(
      { repoPath: REPO_PATH, client: "cursor" },
      mockFs,
      NO_DB_DEPS
    );

    expect(result.registration.outcome).toBe("left-alone");
    expect(mockFs.readFileSync(CURSOR_CONFIG, "utf-8")).toBe(FOREIGN);
  });
});
