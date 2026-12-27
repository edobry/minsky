/**
 * Cockpit credential integration tests (mt#2146)
 *
 * Tests the credential add/remove flow with real domain modules — specifically
 * the ConfigWriter + Zod schema validation path that the mock-based tests in
 * cockpit.test.ts bypass. Uses a temp config directory for filesystem isolation.
 *
 * Originating incident: mt#2138 — the Zod config schema was missing the
 * `railway` block, so `POST /api/credentials/add` with provider=railway
 * failed with a schema validation error. The mock-based tests never exercised
 * this path because `makeCredentialModuleStub()` returns hardcoded success
 * without calling the real ConfigWriter.
 */
/* eslint-disable custom/no-real-fs-in-tests -- integration test: exercises real ConfigWriter + Zod schema against temp dirs */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { __setCredentialInvalidationPersistenceProviderForTests } from "@minsky/domain/credentials/invalidations";
import { removalNote, replacementNote } from "@minsky/domain/credentials/file-notes";
import { createServer } from "http";
import type { Server } from "http";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createConfigWriter } from "@minsky/domain/configuration/config-writer";
import {
  KNOWN_PROVIDER_IDS,
  getCredentialProvider,
  listCredentialProviders,
} from "@minsky/domain/credentials";
import { createCockpitServer } from "./server";
import type { CredentialModuleOverride } from "./server";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function makeTempConfigDir(): string {
  return mkdtempSync(join(tmpdir(), "minsky-cred-test-"));
}

// mt#2538: createCockpitServer now generates/persists a real bearer token on
// first use unless overridden, and requires that token (or the bootstrap
// cookie) on every mutation — pass a fixed test token so these tests never
// touch ~/.local/state/minsky/cockpit-token and can authenticate the
// POST /api/credentials/add calls below.
const TEST_TOKEN = "test-cred-integration-token";
const AUTH_HEADERS = {
  "Content-Type": "application/json",
  Authorization: `Bearer ${TEST_TOKEN}`,
} as const;

async function startTestServer(
  opts?: Parameters<typeof createCockpitServer>[0]
): Promise<{ url: string; close: () => Promise<void> }> {
  const app = createCockpitServer({ overrideToken: TEST_TOKEN, ...opts });
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("unexpected addr shape");
  const url = `http://127.0.0.1:${addr.port}`;
  const close = () =>
    new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  return { url, close };
}

/**
 * Build a CredentialModuleOverride that uses the REAL ConfigWriter (with
 * temp configDir) but stubs out the external API calls (validate/test).
 * This tests: server route -> credential module -> ConfigWriter -> Zod schema.
 */
function makeRealWriterOverride(configDir: string): CredentialModuleOverride {
  return {
    getCredentialProvider: (id: string) => {
      const provider = getCredentialProvider(id);
      if (!provider) return undefined;
      return {
        validate: async (_token: string) => ({ ok: true, detail: "stub-ok" }),
      };
    },
    addCredential: async (providerId: string, token: string) => {
      const provider = getCredentialProvider(providerId);
      if (!provider) {
        throw new Error(`Unknown credential provider: ${providerId}`);
      }

      const writer = createConfigWriter({
        validate: true,
        configDir,
        format: "yaml",
        createBackup: false,
      });
      const writeResult = await writer.setConfigValue(provider.configPath, token);
      if (!writeResult.success) {
        throw new Error(`Failed to persist credential: ${writeResult.error}`);
      }

      return {
        provider: provider.id,
        validate: { ok: true, detail: "stub-ok" },
        stored: { configFilePath: writeResult.filePath },
        test: { ok: true, detail: "stub-smoke-ok" },
      };
    },
    listCredentials: async () => [],
    removeCredential: async (_provider: string) => ({ removed: true }),
    listCredentialProviders: () => listCredentialProviders(),
  };
}

// ---------------------------------------------------------------------------
// 1. Schema-level integration: ConfigWriter + Zod for every provider
// ---------------------------------------------------------------------------

describe("Credential schema integration", () => {
  test("provider registry is non-empty", () => {
    expect(KNOWN_PROVIDER_IDS.length).toBeGreaterThan(0);
  });

  test("all registered provider configPaths pass Zod schema validation", async () => {
    expect(KNOWN_PROVIDER_IDS.length).toBeGreaterThan(0);

    const tempDir = makeTempConfigDir();
    try {
      for (const providerId of KNOWN_PROVIDER_IDS) {
        const provider = getCredentialProvider(providerId);
        if (!provider) throw new Error(`Provider '${providerId}' not found in registry`);

        const writer = createConfigWriter({
          validate: true,
          configDir: tempDir,
          format: "yaml",
          createBackup: false,
        });
        const result = await writer.setConfigValue(provider.configPath, "test-token-value");

        expect(result.success).toBe(true);
        expect(result.error).toBeUndefined();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  for (const providerId of KNOWN_PROVIDER_IDS) {
    test(`provider '${providerId}' configPath writes and validates individually`, async () => {
      const tempDir = makeTempConfigDir();
      try {
        const provider = getCredentialProvider(providerId);
        if (!provider) throw new Error(`Provider '${providerId}' not found in registry`);
        const writer = createConfigWriter({
          validate: true,
          configDir: tempDir,
          format: "yaml",
          createBackup: false,
        });

        const result = await writer.setConfigValue(provider.configPath, "test-token");
        expect(result.success).toBe(true);
        expect(result.filePath).toContain(tempDir);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  }

  // mt#2664: this test's original premise ("unknown top-level key is rejected
  // by strictObject schema") is stale. mt#2161 deliberately replaced the root
  // `configurationSchema`'s top-level shape from `z.strictObject` to
  // `z.object` -- see packages/domain/src/configuration/schemas/index.ts's
  // "Strictness policy (mt#2161, replaces mt#1612)" docstring -- so an
  // unrecognized top-level key no longer fails `configurationSchema.safeParse`.
  // That change shipped in commit 5860fbc4c ("fix(mt#2161): warn-and-continue
  // on unknown top-level config keys"), landing AFTER this test was authored
  // in mt#2146 (commit f23fa0b6f, whose own message still describes "the real
  // Zod strictObject schema").
  //
  // Note this ConfigWriter code path itself does NOT strip the unknown key --
  // `setConfigValue` writes the raw `currentConfig` object to disk (see
  // config-writer.ts), not `validationResult.data`, so the unrecognized key is
  // persisted verbatim. The "stripped, with a warning" half of mt#2161's
  // warn-and-continue policy is implemented separately, at config-LOAD time,
  // by `loader.ts`'s `KNOWN_TOP_LEVEL_KEYS` check -- not exercised by this
  // ConfigWriter-focused test. What changed here, and what this test now
  // asserts, is narrower: an unrecognized top-level key no longer makes
  // `setConfigValue` reject the write.
  test("unknown top-level key no longer fails schema validation on write -- mt#2161", async () => {
    const tempDir = makeTempConfigDir();
    try {
      const writer = createConfigWriter({
        validate: true,
        configDir: tempDir,
        format: "yaml",
        createBackup: false,
      });
      const result = await writer.setConfigValue("bogusTopLevel.key", "value");
      expect(result.success).toBe(true);
      expect(result.error).toBeUndefined();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// The answer says what the backup still holds (mt#6404)
// ---------------------------------------------------------------------------

describe("Credential routes and the configuration backup", () => {
  const variables = ["HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME"] as const;
  const before = variables.map((name) => [name, process.env[name]] as const);
  let home: string;

  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "minsky-cred-backup-"));
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = join(home, ".config");
    process.env.XDG_STATE_HOME = join(home, ".local", "state");
    __setCredentialInvalidationPersistenceProviderForTests(async () => null);
  });

  afterAll(() => {
    __setCredentialInvalidationPersistenceProviderForTests(null);
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });

  test("adding over a key and removing it both name the backup, never a key", async () => {
    // The real credential module. This provider checks the shape only, so
    // nothing is called. Joined at run time: no key-shaped literal in the file.
    const key = (tag: string) => ["sk", "ant", "oat01", tag + "x".repeat(60)].join("-");
    const [first, second] = [key("first"), key("second")];
    const backup = join(home, ".config", "minsky", "config.yaml.backup");
    const { url, close } = await startTestServer();
    const send = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${url}${path}`, {
        method,
        headers: AUTH_HEADERS,
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.status).toBe(200);
      return res.text();
    };
    try {
      const add = (token: string) =>
        send("POST", "/api/credentials/add", { provider: "claude-code-token", token });
      const initial = await add(first);
      const replacing = await add(second);
      const removing = await send("DELETE", "/api/credentials/claude-code-token");

      expect((JSON.parse(initial) as { note?: string }).note).toBeUndefined();
      expect((JSON.parse(replacing) as { note?: string }).note).toBe(
        replacementNote({ previousKeyBackup: backup }) ?? "no sentence"
      );
      expect((JSON.parse(removing) as { note?: string }).note).toBe(
        removalNote({ removed: true, backupFiles: [backup] }) ?? "no sentence"
      );
      for (const answer of [initial, replacing, removing]) {
        expect(answer).not.toContain(first);
        expect(answer).not.toContain(second);
      }
    } finally {
      await close();
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Server-route integration: POST /api/credentials/add with real ConfigWriter
// ---------------------------------------------------------------------------

describe("Credential server-route integration", () => {
  for (const providerId of KNOWN_PROVIDER_IDS) {
    test(`POST /api/credentials/add succeeds for provider '${providerId}'`, async () => {
      const tempDir = makeTempConfigDir();
      const { url, close } = await startTestServer({
        overrideCredentialModule: makeRealWriterOverride(tempDir),
      });
      try {
        const res = await fetch(`${url}/api/credentials/add`, {
          method: "POST",
          headers: AUTH_HEADERS,
          body: JSON.stringify({ provider: providerId, token: "test-token-value" }),
        });

        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          provider: string;
          validate: { ok: boolean };
          stored?: { configFilePath: string };
        };
        expect(body.provider).toBe(providerId);
        expect(body.validate.ok).toBe(true);
        expect(body.stored).toBeDefined();
        if (!body.stored) throw new Error("stored should be defined");
        expect(body.stored.configFilePath).toContain(tempDir);
      } finally {
        await close();
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  }

  test("POST /api/credentials/add rejects unknown provider", async () => {
    const tempDir = makeTempConfigDir();
    const { url, close } = await startTestServer({
      overrideCredentialModule: makeRealWriterOverride(tempDir),
    });
    try {
      const res = await fetch(`${url}/api/credentials/add`, {
        method: "POST",
        headers: AUTH_HEADERS,
        body: JSON.stringify({ provider: "nonexistent", token: "test-token" }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe("unknown_provider");
    } finally {
      await close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
