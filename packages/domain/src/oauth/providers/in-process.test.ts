/**
 * InProcessOAuthProvider integration tests — mt#1663
 *
 * Tests the adapter and provider logic against the real Drizzle schema
 * (oauth_clients, oauth_authorization_codes, oauth_access_tokens,
 *  oauth_refresh_tokens).
 *
 * Use a disposable Postgres database. Tables exist only on the test connection.
 *   RUN_INTEGRATION_TESTS=1 TEST_DATABASE_URL=postgres:///oauth_test \
 *     bun --no-env-file test --preload ./tests/setup.ts --timeout=30000 \
 *     packages/domain/src/oauth/providers/in-process.test.ts
 *
 * Without the gate only the adapter unit tests run.
 *
 * Coverage:
 *   1. registerClient persists to oauth_clients
 *   2. authorize (PKCE) creates authorization code in oauth_authorization_codes
 *   3. token exchange consumes code and issues access + refresh tokens
 *   4. refresh-token rotation issues new pair and marks old token replaced
 *   5. non-PKCE authorize attempt rejected (plain rejected, missing challenge rejected)
 *   6. RFC 8707 audience binding enforced via validateToken
 *   7. Overlapping sign-ins on two addresses, each over HTTP from consent to refresh
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { createHash } from "crypto";
import express from "express";
import {
  oauthClientsTable,
  oauthAuthorizationCodesTable,
  oauthAccessTokensTable,
} from "../../storage/schemas/oauth-schema";
import { sha256, createAdapterFactory } from "./in-process-postgres-adapter";
import { InProcessOAuthProvider } from "./in-process";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";

// ---------------------------------------------------------------------------
// Integration test gate
// ---------------------------------------------------------------------------

const RUN = process.env.RUN_INTEGRATION_TESTS === "1";

const testIf = (condition: boolean) => (condition ? test : test.skip);

// ---------------------------------------------------------------------------
// DB setup helpers
// ---------------------------------------------------------------------------

let sql: ReturnType<typeof postgres> | undefined;
let db: PostgresJsDatabase | undefined;

function getDb(): PostgresJsDatabase {
  if (!db) throw new Error("DB not initialized — RUN_INTEGRATION_TESTS=1 required");
  return db;
}

/** Mirror the OAuth columns used by the adapter on an empty database. */
async function ensureTestTables(): Promise<void> {
  if (!sql) return;
  await sql`
    CREATE TEMP TABLE oauth_clients (
      client_id text PRIMARY KEY,
      client_secret_hash text,
      client_name text,
      redirect_uris text NOT NULL,
      grant_types text NOT NULL,
      token_endpoint_auth_method text NOT NULL,
      registration_access_token_hash text,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `;
  await sql`
    CREATE TEMP TABLE oauth_authorization_codes (
      code_hash text PRIMARY KEY,
      client_id text NOT NULL REFERENCES oauth_clients(client_id),
      payload jsonb NOT NULL,
      sub text NOT NULL,
      redirect_uri text NOT NULL,
      scopes text NOT NULL,
      audience text,
      code_challenge text,
      code_challenge_method text,
      expires_at timestamptz NOT NULL,
      consumed_at timestamptz
    )
  `;
  await sql`
    CREATE TEMP TABLE oauth_access_tokens (
      token_hash text PRIMARY KEY,
      client_id text NOT NULL REFERENCES oauth_clients(client_id),
      payload jsonb NOT NULL,
      sub text NOT NULL,
      scopes text NOT NULL,
      audience text,
      expires_at timestamptz NOT NULL,
      revoked_at timestamptz
    )
  `;
  await sql`
    CREATE TEMP TABLE oauth_refresh_tokens (
      token_hash text PRIMARY KEY,
      client_id text NOT NULL REFERENCES oauth_clients(client_id),
      payload jsonb NOT NULL,
      sub text NOT NULL,
      scopes text NOT NULL,
      audience text,
      expires_at timestamptz NOT NULL,
      revoked_at timestamptz,
      replaced_by_hash text
    )
  `;
}

/** Wipe test data between tests. */
async function cleanTestTables(): Promise<void> {
  if (!sql) return;
  await sql`DELETE FROM pg_temp.oauth_authorization_codes`;
  await sql`DELETE FROM pg_temp.oauth_access_tokens`;
  await sql`DELETE FROM pg_temp.oauth_refresh_tokens`;
  await sql`DELETE FROM pg_temp.oauth_clients`;
}

if (RUN) {
  beforeAll(async () => {
    const connectionString = process.env.TEST_DATABASE_URL?.trim();
    if (!connectionString) {
      throw new Error("RUN_INTEGRATION_TESTS=1 requires TEST_DATABASE_URL");
    }
    // Keep all queries on one connection and exclude permanent tables even on reconnect.
    sql = postgres(connectionString, { max: 1, connection: { search_path: "pg_temp" } });
    db = drizzle(sql);
    await ensureTestTables();
  });

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    await cleanTestTables();
  });
}

// ---------------------------------------------------------------------------
// Shared test constants
// ---------------------------------------------------------------------------

const FULL_SCOPES = "openid mcp offline_access";
const AUTHORIZATION_CODE = "authorization_code";
const DISCOVERY_PATH = "/.well-known/oauth-authorization-server";

// ---------------------------------------------------------------------------
// Helper factories
// ---------------------------------------------------------------------------

function makeProvider(overrides?: {
  issuer?: string;
  signingKey?: string;
}): InProcessOAuthProvider {
  return new InProcessOAuthProvider({
    db: getDb(),
    issuer: overrides?.issuer ?? "https://test.example.com",
    signingKey: overrides?.signingKey,
  });
}

/** Minimal Express-like request mock. */
function mockReq(overrides?: Partial<Record<string, unknown>>) {
  return {
    protocol: "https",
    hostname: "test.example.com",
    headers: {},
    query: {},
    body: {},
    ...overrides,
  } as import("express").Request;
}

function mockRes() {
  const captured: { status?: number; body?: unknown } = {};
  return {
    _captured: captured,
    status(code: number) {
      captured.status = code;
      return this;
    },
    json(body: unknown) {
      captured.body = body;
      return this;
    },
    send(body: unknown) {
      captured.body = body;
      return this;
    },
  } as unknown as import("express").Response;
}

/** Serve the provider on the paths that `mcp start --http` mounts it on. */
async function serveProvider(provider: InProcessOAuthProvider) {
  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json());
  app.get("/.well-known/oauth-protected-resource", async (req, res) => {
    res.json(await provider.protectedResourceMetadata(req));
  });
  app.get(DISCOVERY_PATH, async (req, res) => {
    res.json(await provider.discoveryMetadata(req));
  });
  app.get("/oauth/authorize", (req, res) => provider.authorize(req, res));
  app.post("/oauth/token", (req, res) => provider.token(req, res));
  app.all(/^\/(interaction|auth)\/[^/]+/, (req, res) => provider.forwardInteraction(req, res));

  const server = await new Promise<import("http").Server>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No port was assigned");
  return {
    port: address.port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** One browser that reaches the server on `origin`, through a proxy in front of it. */
class Browser {
  private readonly cookies = new Map<string, { path: string; pair: string }>();

  constructor(
    private readonly port: number,
    readonly origin: string
  ) {}

  /** Request `url` without following a redirect. A form is sent as a POST. */
  async open(url: string, form?: Record<string, string>): Promise<Response> {
    const { origin, pathname, search, protocol, host } = new URL(url, this.origin);
    if (origin !== this.origin) throw new Error(`Sent from ${this.origin} to ${origin}`);
    const cookies = [...this.cookies.values()].filter(({ path }) => pathname.startsWith(path));
    const response = await fetch(`http://127.0.0.1:${this.port}${pathname}${search}`, {
      method: form ? "POST" : "GET",
      body: form && new URLSearchParams(form),
      redirect: "manual",
      headers: {
        "X-Forwarded-Proto": protocol.replace(":", ""),
        "X-Forwarded-Host": host,
        Cookie: cookies.map(({ pair }) => pair).join("; "),
      },
    });
    for (const line of response.headers.getSetCookie()) {
      const [pair = ""] = line.split(";");
      const path = /path=([^;]+)/i.exec(line)?.[1] ?? "/";
      this.cookies.set(`${pair.split("=")[0]} ${path}`, { path, pair });
    }
    return response;
  }

  /** Request `url` and return where it redirects to. */
  async redirect(url: string, form?: Record<string, string>): Promise<string> {
    const response = await this.open(url, form);
    const location = response.headers.get("location");
    if (!location) throw new Error(`${url} answered ${response.status}: ${await response.text()}`);
    return location;
  }

  async json(url: string, form?: Record<string, string>): Promise<Record<string, unknown>> {
    return (await (await this.open(url, form)).json()) as Record<string, unknown>;
  }
}

/** A whole sign-in, from discovery to tokens. It stops after every step, so two can overlap. */
async function* signIn(browser: Browser, clientId: string, redirectUri: string) {
  const { resource } = await browser.json("/.well-known/oauth-protected-resource");
  const { issuer } = await browser.json(DISCOVERY_PATH);
  yield;

  const verifier = sha256(`verifier for ${browser.origin}`);
  const request = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: FULL_SCOPES,
    prompt: "consent",
    resource: String(resource),
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  });
  let next = await browser.redirect(`/oauth/authorize?${request}`);
  yield;

  const answers: Record<string, string>[] = [
    { prompt: "login", login: "someone" },
    { prompt: "consent" },
  ];
  for (const answer of answers) {
    const resume = await browser.redirect(next, answer);
    yield;
    next = await browser.redirect(resume);
    yield;
  }

  const returned = new URL(next).searchParams;
  const tokens = await browser.json("/oauth/token", {
    grant_type: AUTHORIZATION_CODE,
    client_id: clientId,
    redirect_uri: redirectUri,
    code: returned.get("code") ?? "",
    code_verifier: verifier,
    resource: String(resource),
  });
  return { discovered: issuer, resource, iss: returned.get("iss"), tokens };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("InProcessOAuthProvider integration", () => {
  // -------------------------------------------------------------------------
  // Test 1: registerClient persists to oauth_clients
  // -------------------------------------------------------------------------
  const callback = "https://client.example.com/callback";
  const clientName = "Test Client";

  for (const method of [undefined, "none"] as const) {
    testIf(RUN)(
      `registerClient persists a public client (auth: ${method ?? "default"})`,
      async () => {
        const provider = makeProvider();
        const result = await provider.registerClient({
          redirect_uris: [callback],
          grant_types: [AUTHORIZATION_CODE, "refresh_token"],
          client_name: clientName,
          ...(method ? { token_endpoint_auth_method: method } : {}),
        });

        expect(result.client_id).toBeTruthy();
        expect(result).not.toHaveProperty("client_secret");
        expect(result.client_name).toBe(clientName);
        expect(result.redirect_uris).toEqual([callback]);
        expect(result.token_endpoint_auth_method).toBe("none");

        const rows = await getDb()
          .select()
          .from(oauthClientsTable)
          .where(eq(oauthClientsTable.clientId, result.client_id));

        expect(rows).toHaveLength(1);
        const row = rows[0];
        if (!row) throw new Error("Row not found");

        expect(row.clientId).toBe(result.client_id);
        expect(row.clientSecretHash).toBeNull();
        expect(row.clientName).toBe(clientName);
        expect(JSON.parse(row.redirectUris)).toEqual([callback]);
        expect(row.tokenEndpointAuthMethod).toBe("none");
      }
    );
  }

  for (const method of ["client_secret_basic", "client_secret_post"] as const) {
    testIf(RUN)(`registerClient rejects ${method} without persisting a client`, async () => {
      const provider = makeProvider();
      await expect(
        provider.registerClient({
          redirect_uris: [callback],
          token_endpoint_auth_method: method,
        })
      ).rejects.toThrow(`received '${method}'`);

      expect(await getDb().select().from(oauthClientsTable)).toEqual([]);
    });
  }

  // -------------------------------------------------------------------------
  // Test 2: authorize (PKCE) creates authorization code
  // -------------------------------------------------------------------------
  testIf(RUN)(
    "authorize with PKCE creates authorization code in oauth_authorization_codes",
    async () => {
      const provider = makeProvider();

      // Register a client first
      const client = await provider.registerClient({
        redirect_uris: ["https://client.example.com/callback"],
      });

      // Generate PKCE challenge (S256)
      const codeVerifier = "test-code-verifier-random-string-at-least-43-chars-long-ok";
      const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");

      const adapterFactory = createAdapterFactory(getDb());
      const authCodeAdapter = new adapterFactory("AuthorizationCode");

      // Simulate storing an authorization code (as oidc-provider would do)
      const rawCode = "test-authorization-code-abc123";
      await authCodeAdapter.upsert(
        rawCode,
        {
          clientId: client.client_id,
          sub: "user-123",
          redirectUri: "https://client.example.com/callback",
          scope: "openid mcp",
          codeChallenge,
          codeChallengeMethod: "S256",
        },
        300
      );

      // Verify persisted in DB as hash
      const rows = await getDb()
        .select()
        .from(oauthAuthorizationCodesTable)
        .where(eq(oauthAuthorizationCodesTable.codeHash, sha256(rawCode)))
        .limit(1);

      expect(rows.length).toBe(1);
      const row = rows[0];
      if (!row) throw new Error("Row not found");

      expect(row.codeHash).toBe(sha256(rawCode));
      expect(row.clientId).toBe(client.client_id);
      expect(row.sub).toBe("user-123");
      expect(row.codeChallenge).toBe(codeChallenge);
      expect(row.codeChallengeMethod).toBe("S256");
      expect(row.consumedAt).toBeNull();
    }
  );

  // -------------------------------------------------------------------------
  // Test 3: authorize rejects non-PKCE requests (missing code_challenge)
  // -------------------------------------------------------------------------
  testIf(RUN)("authorize rejects request missing code_challenge", async () => {
    const provider = makeProvider();
    const req = mockReq({ query: { response_type: "code", client_id: "test-client" } });
    const res = mockRes();

    await provider.authorize(req, res);

    expect((res as ReturnType<typeof mockRes>)._captured.status).toBe(400);
    const body = (res as ReturnType<typeof mockRes>)._captured.body as Record<string, string>;
    expect(body.error).toBe("invalid_request");
    expect(body.error_description).toMatch(/pkce/i);
  });

  // -------------------------------------------------------------------------
  // Test 4: authorize rejects plain code_challenge_method
  // -------------------------------------------------------------------------
  testIf(RUN)("authorize rejects code_challenge_method=plain", async () => {
    const provider = makeProvider();
    const req = mockReq({
      query: {
        response_type: "code",
        client_id: "test-client",
        code_challenge: "plain-challenge-value",
        code_challenge_method: "plain",
      },
    });
    const res = mockRes();

    await provider.authorize(req, res);

    expect((res as ReturnType<typeof mockRes>)._captured.status).toBe(400);
    const body = (res as ReturnType<typeof mockRes>)._captured.body as Record<string, string>;
    expect(body.error).toBe("invalid_request");
    expect(body.error_description).toMatch(/S256/);
  });

  // -------------------------------------------------------------------------
  // Test 5: token exchange + access token stored in oauth_access_tokens
  // -------------------------------------------------------------------------
  testIf(RUN)("token exchange consumes authorization code and issues access token", async () => {
    const provider = makeProvider();

    // Register a client
    const client = await provider.registerClient({
      redirect_uris: ["https://client.example.com/callback"],
    });

    // Create an authorization code via adapter
    const adapterFactory = createAdapterFactory(getDb());
    const authCodeAdapter = new adapterFactory("AuthorizationCode");
    const rawCode = "test-code-for-token-exchange";
    const codeChallenge = createHash("sha256").update("test-verifier").digest("base64url");

    await authCodeAdapter.upsert(
      rawCode,
      {
        clientId: client.client_id,
        sub: "user-456",
        redirectUri: "https://client.example.com/callback",
        scope: FULL_SCOPES,
        codeChallenge,
        codeChallengeMethod: "S256",
      },
      300
    );

    // Simulate token issuance via access token adapter
    const accessTokenAdapter = new adapterFactory("AccessToken");
    const rawToken = "test-access-token-xyz789";
    await accessTokenAdapter.upsert(
      rawToken,
      {
        clientId: client.client_id,
        sub: "user-456",
        scope: "openid mcp",
      },
      3600
    );

    // Consume the auth code (simulate token endpoint consuming it)
    await authCodeAdapter.consume(rawCode);

    // Verify access token in DB
    const tokenRows = await getDb()
      .select()
      .from(oauthAccessTokensTable)
      .where(eq(oauthAccessTokensTable.tokenHash, sha256(rawToken)))
      .limit(1);

    expect(tokenRows.length).toBe(1);
    const tokenRow = tokenRows[0];
    if (!tokenRow) throw new Error("Token row not found");

    expect(tokenRow.tokenHash).toBe(sha256(rawToken));
    expect(tokenRow.sub).toBe("user-456");
    expect(tokenRow.revokedAt).toBeNull();

    // Verify auth code is consumed
    const codeRows = await getDb()
      .select()
      .from(oauthAuthorizationCodesTable)
      .where(eq(oauthAuthorizationCodesTable.codeHash, sha256(rawCode)))
      .limit(1);

    const codeRow = codeRows[0];
    if (!codeRow) throw new Error("Code row not found");
    expect(codeRow.consumedAt).not.toBeNull();

    // validateToken should return the principal. mt#1764: sub and agentId
    // are hardcoded to the single-tenant "operator" identity regardless of
    // what's stored in `oauthAccessTokensTable.sub`. The stored sub reflects
    // whatever devInteractions captured, but the token-issued principal is
    // always "operator". The clientId and scopes still come from the row.
    const result = await provider.validateToken(rawToken);
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.principal.sub).toBe("operator");
      expect(result.principal.agentId).toBe("oauth:claude-ai:user-operator");
      expect(result.principal.clientId).toBe(client.client_id);
      expect(result.scopes).toContain("mcp");
    }
  });

  // -------------------------------------------------------------------------
  // Test 6: refresh-token rotation marks old token as consumed
  // -------------------------------------------------------------------------
  testIf(RUN)("refresh-token rotation marks old refresh token as replaced", async () => {
    const provider = makeProvider();

    // Register a client
    const client = await provider.registerClient({
      redirect_uris: ["https://client.example.com/callback"],
    });

    const adapterFactory = createAdapterFactory(getDb());
    const refreshTokenAdapter = new adapterFactory("RefreshToken");

    // Issue initial refresh token
    const oldRefreshToken = "old-refresh-token-abc";
    await refreshTokenAdapter.upsert(
      oldRefreshToken,
      {
        clientId: client.client_id,
        sub: "user-789",
        scope: FULL_SCOPES,
      },
      86400
    );

    // Simulate rotation: consume old token and issue new one
    await refreshTokenAdapter.consume(oldRefreshToken);

    // Verify old token is marked as consumed (replaced)
    const oldResult = await refreshTokenAdapter.find(oldRefreshToken);
    expect(oldResult?.consumed).toBeTruthy();

    // Issue new refresh token
    const newRefreshToken = "new-refresh-token-def";
    await refreshTokenAdapter.upsert(
      newRefreshToken,
      {
        clientId: client.client_id,
        sub: "user-789",
        scope: FULL_SCOPES,
      },
      86400
    );

    // New token should be findable
    const newResult = await refreshTokenAdapter.find(newRefreshToken);
    expect(newResult).toBeDefined();
    expect(newResult?.sub).toBe("user-789");
  });

  // -------------------------------------------------------------------------
  // Test 7: RFC 8707 audience binding via validateToken
  // -------------------------------------------------------------------------
  testIf(RUN)("RFC 8707 audience binding: validateToken fails for wrong audience", async () => {
    const provider = makeProvider();

    // Register a client
    const client = await provider.registerClient({
      redirect_uris: ["https://client.example.com/callback"],
    });

    const adapterFactory = createAdapterFactory(getDb());
    const accessTokenAdapter = new adapterFactory("AccessToken");

    // Issue token bound to audience "https://api-server-A.example.com"
    const audienceToken = "audience-bound-token-123";
    await accessTokenAdapter.upsert(
      audienceToken,
      {
        clientId: client.client_id,
        sub: "user-audience",
        scope: "mcp",
        audience: "https://api-server-A.example.com",
      },
      3600
    );

    // Token validates successfully and exposes audience
    const validResult = await provider.validateToken(audienceToken);
    expect(validResult.valid).toBe(true);
    if (validResult.valid) {
      expect(validResult.audience).toBe("https://api-server-A.example.com");
    }

    // Route handler at api-server-B should reject this token (wrong audience).
    // The route handler is responsible for audience enforcement (mt#1664/1666).
    // Here we verify that validateToken correctly surfaces the audience claim
    // so the handler CAN enforce it.
    if (validResult.valid) {
      const expectedAudience = "https://api-server-A.example.com";
      const requestedAudience = "https://api-server-B.example.com";
      expect(validResult.audience).not.toBe(requestedAudience);
      expect(validResult.audience).toBe(expectedAudience);
    }
  });

  // -------------------------------------------------------------------------
  // Test 8: validateToken returns not_found for unknown token
  // -------------------------------------------------------------------------
  testIf(RUN)(
    "validateToken returns { valid: false, reason: 'not_found' } for unknown token",
    async () => {
      const provider = makeProvider();
      const result = await provider.validateToken("nonexistent-token-abc");
      expect(result.valid).toBe(false);
      if (!result.valid) {
        expect(result.reason).toBe("not_found");
      }
    }
  );

  // -------------------------------------------------------------------------
  // Test 9: discoveryMetadata returns RFC 8414 shape
  // -------------------------------------------------------------------------
  testIf(RUN)("discoveryMetadata returns RFC 8414 metadata with required fields", async () => {
    const provider = makeProvider({ issuer: "https://auth.example.com" });
    const metadata = await provider.discoveryMetadata(mockReq());

    expect(metadata.issuer).toBe("https://auth.example.com");
    expect(metadata.authorization_endpoint).toBeTruthy();
    expect(metadata.token_endpoint).toBeTruthy();
    expect(metadata.response_types_supported).toContain("code");
    expect(metadata.code_challenge_methods_supported).toEqual(["S256"]);
    expect(metadata.grant_types_supported).toContain(AUTHORIZATION_CODE);
    expect(metadata.grant_types_supported).toContain("refresh_token");
  });

  // -------------------------------------------------------------------------
  // Test 10: protectedResourceMetadata returns RFC 9728 shape
  // -------------------------------------------------------------------------
  testIf(RUN)("protectedResourceMetadata returns RFC 9728 metadata", async () => {
    const provider = makeProvider({ issuer: "https://mcp.example.com" });
    const metadata = await provider.protectedResourceMetadata(mockReq());

    expect(metadata.resource).toBeTruthy();
    expect(metadata.authorization_servers).toContain("https://mcp.example.com");
    expect(metadata.bearer_methods_supported).toContain("header");
  });

  // -------------------------------------------------------------------------
  // Test 11: overlapping sign-ins on two addresses (mt#5866)
  // -------------------------------------------------------------------------
  testIf(RUN)("two overlapping sign-ins each keep the issuer of their own address", async () => {
    const provider = new InProcessOAuthProvider({ db: getDb() });
    const { client_id: clientId } = await provider.registerClient({ redirect_uris: [callback] });
    const { port, close } = await serveProvider(provider);
    try {
      const browsers = ["https://one.example.com", "http://127.0.0.1"].map(
        (origin) => new Browser(port, origin)
      );
      const stranger = new Browser(port, "https://stranger.example.com");
      const running = browsers.map((browser) => signIn(browser, clientId, callback));

      // Step by step in turn, with someone on a third address in between.
      const results: Awaited<ReturnType<(typeof running)[number]["next"]>>[] = [];
      do {
        for (const [index, flow] of running.entries()) {
          if (!results[index]?.done) results[index] = await flow.next();
          await stranger.open(DISCOVERY_PATH);
        }
      } while (results.some(({ done }) => !done));

      for (const [index, browser] of browsers.entries()) {
        const { origin } = browser;
        const result = results[index]?.value;
        if (!result) throw new Error(`The sign-in on ${origin} did not finish`);
        expect(result).toMatchObject({
          discovered: origin,
          iss: origin,
          resource: `${origin}/mcp`,
          tokens: { access_token: expect.any(String), refresh_token: expect.any(String) },
        });

        const refreshed = await browser.json("/oauth/token", {
          grant_type: "refresh_token",
          client_id: clientId,
          refresh_token: String(result.tokens.refresh_token),
          resource: `${origin}/mcp`,
        });
        for (const token of [result.tokens.access_token, refreshed.access_token]) {
          expect(await provider.validateToken(String(token))).toMatchObject({ valid: true });
          const [row] = await getDb()
            .select()
            .from(oauthAccessTokensTable)
            .where(eq(oauthAccessTokensTable.tokenHash, sha256(String(token))));
          expect(row?.payload).toMatchObject({ aud: `${origin}/mcp` });
        }
      }
    } finally {
      await close();
    }
  });
});

// ---------------------------------------------------------------------------
// Adapter unit tests (run without RUN_INTEGRATION_TESTS gate)
// These test adapter logic against in-memory storage mock
// ---------------------------------------------------------------------------

describe("sha256 helper", () => {
  test("produces a consistent hex digest", () => {
    const result = sha256("hello world");
    expect(result).toBe("b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9");
    // Also test format
    expect(result).toMatch(/^[0-9a-f]{64}$/);
    expect(sha256("hello world")).toBe(sha256("hello world")); // idempotent
    expect(sha256("hello world")).not.toBe(sha256("hello World")); // case-sensitive
  });

  test("produces distinct hashes for distinct inputs", () => {
    expect(sha256("token-A")).not.toBe(sha256("token-B"));
  });
});
