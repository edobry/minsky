import { beforeAll, describe, expect, test } from "bun:test";
import { SignJWT, generateKeyPair, type CryptoKey } from "jose";
import {
  SubscriptionAuthorizationError,
  authorizationFailure,
  createAuthorization,
  exchangeAuthorization,
  revokeAuthorization,
} from "./subscription-authorization";

const NOW = 1_800_000_000_000;
const DYNAMIC_CLIENT_ID = "dynamic_agent_client";
const CLIENT_ID = "app_issued_client";
const ISSUER = "https://auth.openai.com";
const REDIRECT = "http://127.0.0.1:1455/auth/callback";
const SCOPE = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const ACCESS = "access-secret-value";
const REFRESH = "refresh-secret-value";

let privateKey: CryptoKey;
let publicKey: CryptoKey;
let otherPrivateKey: CryptoKey;

beforeAll(async () => {
  ({ privateKey, publicKey } = await generateKeyPair("RS256"));
  ({ privateKey: otherPrivateKey } = await generateKeyPair("RS256"));
});

interface ClaimOptions {
  nonce?: string;
  issuer?: string;
  audience?: string | string[];
  expSeconds?: number;
  sub?: string;
  key?: CryptoKey;
  claims?: Record<string, unknown>;
}

async function signIdToken(nonce: string, options: ClaimOptions = {}): Promise<string> {
  const jwt = new SignJWT({ nonce: options.nonce ?? nonce, ...options.claims })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(options.issuer ?? ISSUER)
    .setAudience(options.audience ?? CLIENT_ID)
    .setIssuedAt(NOW / 1000 - 10)
    .setExpirationTime(options.expSeconds ?? NOW / 1000 + 3600);
  if (options.sub !== "") jwt.setSubject(options.sub ?? "user-1");
  return jwt.sign(options.key ?? privateKey);
}

interface Call {
  url: string;
  init: RequestInit;
  form: URLSearchParams;
}

function fakeHttp(responses: Array<Response | Error>) {
  const calls: Call[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    calls.push({ url, init: init ?? {}, form: new URLSearchParams(String(init?.body ?? "")) });
    const next = responses.shift();
    if (!next) throw new Error("unexpected request");
    if (next instanceof Error) throw next;
    return next;
  };
  return { calls, fetchImpl };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function callbackFor(state: string, extra: Record<string, string> = {}): URL {
  const url = new URL(REDIRECT);
  url.searchParams.set("code", "auth-code");
  url.searchParams.set("state", state);
  url.searchParams.set("client_id", CLIENT_ID);
  for (const [k, v] of Object.entries(extra)) url.searchParams.set(k, v);
  return url;
}

async function tokenBody(nonce: string, overrides: Record<string, unknown> = {}) {
  return {
    access_token: ACCESS,
    refresh_token: REFRESH,
    id_token: await signIdToken(nonce),
    expires_in: 3600,
    scope: SCOPE,
    ...overrides,
  };
}

const keys = async () => publicKey;
const clock = { now: () => NOW, keys, expectedSubject: "user-1" };

async function expectRejected(promise: Promise<unknown>, code?: string): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(SubscriptionAuthorizationError);
    if (code) expect<string>((error as SubscriptionAuthorizationError).code).toBe(code);
    const text = String((error as Error).message);
    for (const secret of [ACCESS, REFRESH, "auth-code", "boom-secret"]) {
      expect(text).not.toContain(secret);
    }
    return error as Error;
  }
  throw new Error("expected rejection");
}

describe("createAuthorization", () => {
  test("builds the pinned authorize request", () => {
    const attempt = createAuthorization();
    const url = new URL(attempt.url);
    expect(`${url.origin}${url.pathname}`).toBe("https://auth.openai.com/api/accounts/authorize");
    const p = url.searchParams;
    expect(p.get("client_id")).toBe(DYNAMIC_CLIENT_ID);
    expect(p.get("redirect_uri")).toBe(REDIRECT);
    expect(p.get("response_type")).toBe("code");
    expect(p.get("scope")).toBe(SCOPE);
    expect(p.get("agent_name_hint")).toBe("minsky-reviewer");
    expect(p.get("code_challenge_method")).toBe("S256");
    expect(p.get("state")).toBe(attempt.state);
    expect(p.get("ext_agent_host_id")).toMatch(/^urn:uuid:[0-9a-f-]{36}$/);
    expect(p.get("nonce")).toBeTruthy();
    expect(p.get("nonce")).not.toBe(attempt.state);
  });

  test("challenge is the S256 of the verifier and attempts differ", async () => {
    const a = createAuthorization();
    const b = createAuthorization();
    expect(a.state).not.toBe(b.state);
    expect(a.state.length).toBeGreaterThanOrEqual(22);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(a.verifier));
    expect(new URL(a.url).searchParams.get("code_challenge")).toBe(
      Buffer.from(digest).toString("base64url")
    );
  });
});

describe("exchangeAuthorization", () => {
  test("returns token state and sends the pinned token request", async () => {
    const attempt = createAuthorization();
    const http = fakeHttp([json(await tokenBody(attempt.nonce))]);
    const state = await exchangeAuthorization(attempt, callbackFor(attempt.state), {
      ...clock,
      fetch: http.fetchImpl,
    });
    expect(state).toEqual({
      hostId: attempt.hostId,
      clientId: CLIENT_ID,
      accessToken: ACCESS,
      refreshToken: REFRESH,
      idToken: expect.any(String),
      scope: SCOPE,
      expiresAtMs: NOW + 3_600_000,
    });
    const [call] = http.calls;
    expect(call?.url).toBe("https://auth.openai.com/api/accounts/oauth/token");
    expect(call?.init.redirect).toBe("error");
    expect(call?.init.signal).toBeTruthy();
    expect(call?.form.get("grant_type")).toBe("authorization_code");
    expect(call?.form.get("client_id")).toBe(CLIENT_ID);
    expect(call?.form.get("code")).toBe("auth-code");
    expect(call?.form.get("code_verifier")).toBe(attempt.verifier);
    expect(call?.form.get("redirect_uri")).toBe(REDIRECT);
  });

  const badCallbacks: Array<[string, (state: string) => URL, string]> = [
    ["wrong port", (s) => new URL(callbackFor(s).href.replace(":1455", ":1456")), "callback"],
    [
      "wrong host",
      (s) => new URL(callbackFor(s).href.replace("127.0.0.1", "localhost")),
      "callback",
    ],
    ["wrong path", (s) => new URL(callbackFor(s).href.replace("/auth/callback", "/x")), "callback"],
    ["https scheme", (s) => new URL(callbackFor(s).href.replace("http:", "https:")), "callback"],
    ["placeholder client", (s) => callbackFor(s, { client_id: DYNAMIC_CLIENT_ID }), "callback"],
    ["state mismatch", () => callbackFor("other-state"), "state"],
    ["duplicate state", (s) => new URL(`${callbackFor(s).href}&state=${s}`), "callback"],
    ["duplicate code", (s) => new URL(`${callbackFor(s).href}&code=two`), "callback"],
    ["provider error", (s) => callbackFor(s, { error: "access_denied" }), "provider_error"],
    [
      "missing code",
      (s) => {
        const u = callbackFor(s);
        u.searchParams.delete("code");
        return u;
      },
      "callback",
    ],
    [
      "missing client id",
      (s) => {
        const u = callbackFor(s);
        u.searchParams.delete("client_id");
        return u;
      },
      "callback",
    ],
  ];

  for (const [name, build, code] of badCallbacks) {
    test(`rejects callback: ${name} without any request`, async () => {
      const attempt = createAuthorization();
      const http = fakeHttp([]);
      await expectRejected(
        exchangeAuthorization(attempt, build(attempt.state), { ...clock, fetch: http.fetchImpl }),
        code
      );
      expect(http.calls).toHaveLength(0);
    });
  }

  test("rejects an HTTP error from the token endpoint without revoking", async () => {
    const attempt = createAuthorization();
    const http = fakeHttp([json({ error: "invalid_grant" }, 400)]);
    await expectRejected(
      exchangeAuthorization(attempt, callbackFor(attempt.state), {
        ...clock,
        fetch: http.fetchImpl,
      }),
      "token_http"
    );
    expect(http.calls).toHaveLength(1);
  });

  test("does not propagate raw transport errors", async () => {
    const attempt = createAuthorization();
    const http = fakeHttp([new Error("boom-secret")]);
    await expectRejected(
      exchangeAuthorization(attempt, callbackFor(attempt.state), {
        ...clock,
        fetch: http.fetchImpl,
      }),
      "token_transport"
    );
  });

  const badTokens: Array<[string, (n: string) => Promise<Record<string, unknown>>, string]> = [
    [
      "missing granted scope",
      async (n) => tokenBody(n, { scope: "openid offline_access" }),
      "scope",
    ],
    ["missing scope field", async (n) => tokenBody(n, { scope: undefined }), "scope"],
    ["zero expiry", async (n) => tokenBody(n, { expires_in: 0 }), "token_response"],
    ["expiry inside skew", async (n) => tokenBody(n, { expires_in: 30 }), "token_response"],
    ["non-numeric expiry", async (n) => tokenBody(n, { expires_in: "3600" }), "token_response"],
    [
      "missing access token",
      async (n) => tokenBody(n, { access_token: undefined }),
      "token_response",
    ],
    ["missing id token", async (n) => tokenBody(n, { id_token: undefined }), "token_response"],
    [
      "valid signature for a different account",
      async (n) => tokenBody(n, { id_token: await signIdToken(n, { sub: "user-2" }) }),
      "id_token",
    ],
    [
      "wrong nonce",
      async (n) => tokenBody(n, { id_token: await signIdToken(n, { nonce: "other" }) }),
      "id_token",
    ],
    [
      "wrong issuer",
      async (n) =>
        tokenBody(n, { id_token: await signIdToken(n, { issuer: "https://evil.example" }) }),
      "id_token",
    ],
    [
      "wrong audience",
      async (n) => tokenBody(n, { id_token: await signIdToken(n, { audience: "someone" }) }),
      "id_token",
    ],
    [
      "expired",
      async (n) => tokenBody(n, { id_token: await signIdToken(n, { expSeconds: NOW / 1000 - 5 }) }),
      "id_token",
    ],
    [
      "missing subject",
      async (n) => tokenBody(n, { id_token: await signIdToken(n, { sub: "" }) }),
      "id_token",
    ],
    [
      "wrong signing key",
      async (n) => tokenBody(n, { id_token: await signIdToken(n, { key: otherPrivateKey }) }),
      "id_token",
    ],
    ["garbage id token", async (n) => tokenBody(n, { id_token: "not.a.jwt" }), "id_token"],
  ];

  for (const [name, build, code] of badTokens) {
    test(`rejects token response: ${name} and revokes the refresh token`, async () => {
      const attempt = createAuthorization();
      const http = fakeHttp([json(await build(attempt.nonce)), new Response("{}")]);
      await expectRejected(
        exchangeAuthorization(attempt, callbackFor(attempt.state), {
          ...clock,
          fetch: http.fetchImpl,
        }),
        code
      );
      expect(http.calls).toHaveLength(2);
      expect(http.calls[1]?.url).toBe("https://auth.openai.com/api/accounts/oauth/revoke");
      expect(http.calls[1]?.form.get("token")).toBe(REFRESH);
    });
  }

  test("a missing refresh token is rejected with nothing to revoke", async () => {
    const attempt = createAuthorization();
    const http = fakeHttp([json(await tokenBody(attempt.nonce, { refresh_token: undefined }))]);
    await expectRejected(
      exchangeAuthorization(attempt, callbackFor(attempt.state), {
        ...clock,
        fetch: http.fetchImpl,
      }),
      "token_response"
    );
    expect(http.calls).toHaveLength(1);
  });

  test("a failing revocation still reports the original failure", async () => {
    const attempt = createAuthorization();
    const http = fakeHttp([
      json(await tokenBody(attempt.nonce, { scope: "openid" })),
      new Error("boom-secret"),
    ]);
    await expectRejected(
      exchangeAuthorization(attempt, callbackFor(attempt.state), {
        ...clock,
        fetch: http.fetchImpl,
      }),
      "scope"
    );
    expect(http.calls).toHaveLength(2);
  });
});

describe("revokeAuthorization", () => {
  const grant = { hostId: "urn:uuid:x", clientId: CLIENT_ID, refreshToken: REFRESH };

  test("posts the refresh token with its hint to the pinned endpoint", async () => {
    const http = fakeHttp([new Response("{}")]);
    await revokeAuthorization(grant, { fetch: http.fetchImpl });
    const [call] = http.calls;
    expect(call?.url).toBe("https://auth.openai.com/api/accounts/oauth/revoke");
    expect(call?.init.method).toBe("POST");
    expect(call?.init.redirect).toBe("error");
    expect(call?.init.signal).toBeTruthy();
    expect(call?.form.get("token")).toBe(REFRESH);
    expect(call?.form.get("token_type_hint")).toBe("refresh_token");
    expect(call?.form.get("client_id")).toBe(CLIENT_ID);
  });

  test("rejects without a refresh token or client id, making no request", async () => {
    const http = fakeHttp([]);
    await expectRejected(revokeAuthorization({ hostId: "h" }, { fetch: http.fetchImpl }));
    expect(http.calls).toHaveLength(0);
  });

  test("rejects on HTTP error and transport error without leaking", async () => {
    const http = fakeHttp([json({}, 500), new Error("boom-secret")]);
    await expectRejected(revokeAuthorization(grant, { fetch: http.fetchImpl }), "revoke_http");
    await expectRejected(revokeAuthorization(grant, { fetch: http.fetchImpl }), "revoke_transport");
  });
});

test("an enrollment storage failure prevents the provider exchange", async () => {
  const attempt = createAuthorization();
  const http = fakeHttp([json(await tokenBody(attempt.nonce))]);
  const exchange = exchangeAuthorization(attempt, callbackFor(attempt.state), {
    ...clock,
    fetch: http.fetchImpl,
    beforeExchange: () => {
      throw Error("no durable storage");
    },
  });
  await expect(exchange).rejects.toThrow();
  expect(http.calls).toHaveLength(0);
});

test("a lost exchange response leaves durable recovery required", async () => {
  const attempt = createAuthorization();
  let armed = false;
  let askedWhileArmed = false;
  await expect(
    exchangeAuthorization(attempt, callbackFor(attempt.state), {
      ...clock,
      beforeExchange: () => {
        armed = true;
      },
      fetch: async () => {
        askedWhileArmed = armed;
        throw Error("lost reply");
      },
    })
  ).rejects.toThrow();
  expect(askedWhileArmed).toBe(true);
  expect(armed).toBe(true);
});

test("a merely accepted revocation cannot authorize local cleanup", async () => {
  const http = fakeHttp([new Response(null, { status: 202 })]);
  await expectRejected(
    revokeAuthorization(
      { hostId: "fixture", clientId: CLIENT_ID, refreshToken: REFRESH },
      { fetch: http.fetchImpl }
    ),
    "revoke_http"
  );
});

const HOST = "urn:uuid:11111111-1111-4111-8111-111111111111";
const registration = { issuer: ISSUER, subject: "user-1", clientId: CLIENT_ID, hostId: HOST };
const EMAIL = "person@example.com";
const verifiedClaims = { email: EMAIL, email_verified: true };
type Identity = {
  issuer: string;
  subject: string;
  clientId: string;
  hostId: string;
  email: string;
};

async function runApproval(
  options: ClaimOptions,
  approve: (identity: Identity) => Promise<boolean>
) {
  const attempt = createAuthorization();
  const id_token = await signIdToken(attempt.nonce, options);
  const http = fakeHttp([json(await tokenBody(attempt.nonce, { id_token })), new Response("{}")]);
  const result = exchangeAuthorization(attempt, callbackFor(attempt.state), {
    now: clock.now,
    keys,
    fetch: http.fetchImpl,
    approveLink: approve,
  });
  return { attempt, http, result };
}

describe("returning registration", () => {
  test("reuses the issued client and host without a dynamic client or name hint", () => {
    const attempt = createAuthorization(registration);
    const p = new URL(attempt.url).searchParams;
    expect(p.get("client_id")).toBe(CLIENT_ID);
    expect(p.get("ext_agent_host_id")).toBe(HOST);
    expect(p.has("agent_name_hint")).toBe(false);
    expect(attempt.hostId).toBe(HOST);
    expect(attempt.registration).toEqual(registration);
  });

  const invalid: Array<[string, Record<string, unknown>]> = [
    ["missing issuer", { issuer: undefined }],
    ["wrong issuer", { issuer: "https://evil.example" }],
    ["dynamic client", { clientId: DYNAMIC_CLIENT_ID }],
    ["blank client", { clientId: "" }],
    ["malformed client", { clientId: "bad client!" }],
    ["non-uuid host", { hostId: "host-1" }],
    ["blank subject", { subject: "  " }],
    ["missing subject", { subject: undefined }],
  ];
  for (const [name, patch] of invalid) {
    test(`rejects an incomplete registration: ${name}`, () => {
      expect(() => createAuthorization({ ...registration, ...patch } as never)).toThrow(
        SubscriptionAuthorizationError
      );
    });
  }

  test("accepts an omitted callback client and returns the matching registration", async () => {
    const attempt = createAuthorization(registration);
    const http = fakeHttp([json(await tokenBody(attempt.nonce))]);
    const cb = callbackFor(attempt.state);
    cb.searchParams.delete("client_id");
    const grant = await exchangeAuthorization(attempt, cb, {
      now: clock.now,
      keys,
      fetch: http.fetchImpl,
    });
    expect(http.calls[0]?.form.get("client_id")).toBe(CLIENT_ID);
    expect(grant.registration).toEqual(registration);
    expect(grant.hostId).toBe(HOST);
  });

  for (const supplied of ["other_client", ""]) {
    test(`rejects a substituted callback client (${supplied || "blank"}) before exchange`, async () => {
      const attempt = createAuthorization(registration);
      const http = fakeHttp([]);
      await expectRejected(
        exchangeAuthorization(attempt, callbackFor(attempt.state, { client_id: supplied }), {
          now: clock.now,
          keys,
          fetch: http.fetchImpl,
        }),
        "callback"
      );
      expect(http.calls).toHaveLength(0);
    });
  }

  test("a different verified account is rejected and revoked", async () => {
    const attempt = createAuthorization(registration);
    const id_token = await signIdToken(attempt.nonce, { sub: "user-2" });
    const http = fakeHttp([json(await tokenBody(attempt.nonce, { id_token })), new Response("{}")]);
    const error = await expectRejected(
      exchangeAuthorization(attempt, callbackFor(attempt.state), {
        now: clock.now,
        keys,
        fetch: http.fetchImpl,
      })
    );
    expect(authorizationFailure(error)).toEqual({ stage: "subject", cleanup: "confirmed" });
    expect(http.calls[1]?.url).toContain("/oauth/revoke");
  });

  test("cannot combine with expectedSubject or approveLink", async () => {
    for (const extra of [{ expectedSubject: "user-1" }, { approveLink: async () => true }]) {
      const attempt = createAuthorization(registration);
      const http = fakeHttp([]);
      await expectRejected(
        exchangeAuthorization(attempt, callbackFor(attempt.state), {
          now: clock.now,
          keys,
          fetch: http.fetchImpl,
          ...extra,
        })
      );
      expect(http.calls).toHaveLength(0);
    }
  });

  test("a forged incomplete attempt registration is rejected before exchange", async () => {
    const attempt = {
      ...createAuthorization(registration),
      registration: { ...registration, hostId: "x" },
    };
    const http = fakeHttp([]);
    await expectRejected(
      exchangeAuthorization(attempt, callbackFor(attempt.state), {
        now: clock.now,
        keys,
        fetch: http.fetchImpl,
      })
    );
    expect(http.calls).toHaveLength(0);
  });
});

describe("explicit link approval", () => {
  test("approves a verified identity and returns the registration", async () => {
    const seen: Identity[] = [];
    const { attempt, http, result } = await runApproval({ claims: verifiedClaims }, async (i) => {
      seen.push(i);
      return true;
    });
    const grant = await result;
    expect(seen).toEqual([
      {
        issuer: ISSUER,
        subject: "user-1",
        clientId: CLIENT_ID,
        hostId: attempt.hostId,
        email: EMAIL,
      },
    ]);
    expect(grant.registration).toEqual({
      issuer: ISSUER,
      subject: "user-1",
      clientId: CLIENT_ID,
      hostId: attempt.hostId,
    });
    expect(http.calls).toHaveLength(1);
  });

  test("the strict path returns no registration and still requires expectedSubject", async () => {
    const attempt = createAuthorization();
    const http = fakeHttp([json(await tokenBody(attempt.nonce))]);
    const grant = await exchangeAuthorization(attempt, callbackFor(attempt.state), {
      ...clock,
      fetch: http.fetchImpl,
    });
    expect("registration" in grant).toBe(false);
    const again = createAuthorization();
    const http2 = fakeHttp([json(await tokenBody(again.nonce)), new Response("{}")]);
    const error = await expectRejected(
      exchangeAuthorization(again, callbackFor(again.state), {
        now: clock.now,
        keys,
        fetch: http2.fetchImpl,
      })
    );
    expect(authorizationFailure(error).stage).toBe("subject");
  });

  test("cannot combine with expectedSubject", async () => {
    const attempt = createAuthorization();
    const http = fakeHttp([]);
    await expectRejected(
      exchangeAuthorization(attempt, callbackFor(attempt.state), {
        ...clock,
        fetch: http.fetchImpl,
        approveLink: async () => true,
      })
    );
    expect(http.calls).toHaveLength(0);
  });

  const unverified: Array<[string, Record<string, unknown>]> = [
    ["no email", {}],
    ["email not verified", { email: EMAIL, email_verified: false }],
    ["email_verified as string", { email: EMAIL, email_verified: "true" }],
    ["no email_verified", { email: EMAIL }],
    ["blank email", { email: "", email_verified: true }],
    ["whitespace email", { email: "a b@example.com", email_verified: true }],
    ["control char email", { email: "a\n@example.com", email_verified: true }],
    ["no at sign", { email: "nobody", email_verified: true }],
  ];
  for (const [name, claims] of unverified) {
    test(`does not ask for approval: ${name}`, async () => {
      let asked = 0;
      const { http, result } = await runApproval({ claims }, async () => {
        asked++;
        return true;
      });
      const error = await expectRejected(result);
      expect(asked).toBe(0);
      expect(authorizationFailure(error).cleanup).toBe("confirmed");
      expect(http.calls[1]?.url).toContain("/oauth/revoke");
    });
  }

  test("a nonce mismatch fails before approval", async () => {
    let asked = 0;
    const { result } = await runApproval({ claims: verifiedClaims, nonce: "other" }, async () => {
      asked++;
      return true;
    });
    const error = await expectRejected(result);
    expect(asked).toBe(0);
    expect(authorizationFailure(error)).toEqual({ stage: "nonce", cleanup: "confirmed" });
  });

  const approvers: Array<[string, () => Promise<boolean>]> = [
    ["declined", async () => false],
    ["non-boolean", async () => "yes" as never],
    [
      "throwing",
      async () => {
        throw new Error(EMAIL);
      },
    ],
  ];
  for (const [name, approve] of approvers) {
    test(`${name} approval revokes with the approval stage and never emits the identity`, async () => {
      const { http, result } = await runApproval({ claims: verifiedClaims }, approve);
      const error = await expectRejected(result);
      expect(authorizationFailure(error)).toEqual({ stage: "approval", cleanup: "confirmed" });
      expect(String(error.message)).not.toContain(EMAIL);
      expect(http.calls[1]?.form.get("token")).toBe(REFRESH);
    });
  }

  test("a failed revocation after denial is reported as unconfirmed", async () => {
    const attempt = createAuthorization();
    const id_token = await signIdToken(attempt.nonce, { claims: verifiedClaims });
    const http = fakeHttp([json(await tokenBody(attempt.nonce, { id_token })), new Error("x")]);
    const error = await expectRejected(
      exchangeAuthorization(attempt, callbackFor(attempt.state), {
        now: clock.now,
        keys,
        fetch: http.fetchImpl,
        approveLink: async () => false,
      })
    );
    expect(authorizationFailure(error)).toEqual({ stage: "approval", cleanup: "unconfirmed" });
  });
});

describe("redacted enrollment diagnostics", () => {
  test("does not trust thrown objects, messages or malformed category values", () => {
    const forged = Object.assign(new SubscriptionAuthorizationError("scope"), {
      stage: REFRESH,
      cleanup: ACCESS,
    });
    for (const error of [
      forged,
      new Error(ACCESS),
      { code: ACCESS, stage: "scope", cleanup: "confirmed" },
    ]) {
      expect(authorizationFailure(error)).toEqual({ stage: "unknown", cleanup: "not_attempted" });
    }
  });

  for (const [name, stage, cleanup] of [
    ["lost", "token_transport", "not_attempted"],
    ["interrupted-body", "token_transport", "not_attempted"],
    ["denied", "token_http", "not_attempted"],
    ["bad-json", "token_response", "not_attempted"],
    ["expiry", "token_expiry", "confirmed"],
    ["scope", "scope", "confirmed"],
    ["keys", "signing_keys", "confirmed"],
    ["claims", "id_token", "confirmed"],
    ["user", "subject", "confirmed"],
    ["nonce", "nonce", "confirmed"],
    ["failed-cleanup", "subject", "unconfirmed"],
    ["prepare", "storage_prepare", "not_attempted"],
  ] as const) {
    test(`reports ${name} without exposing inputs or losing the cleanup result`, async () => {
      const attempt = createAuthorization();
      const claims: ClaimOptions = {};
      if (name === "user" || name === "failed-cleanup") claims.sub = ACCESS;
      if (name === "nonce") claims.nonce = REFRESH;
      if (name === "claims") claims.audience = REFRESH;
      const body = await tokenBody(attempt.nonce, {
        id_token: await signIdToken(attempt.nonce, claims),
        ...(name === "expiry" && { expires_in: "3600" }),
        ...(name === "scope" && { scope: ACCESS }),
      });
      const responses: Record<string, Response | Error> = {
        lost: new Error(ACCESS),
        denied: json({ error: REFRESH }, 400),
        "bad-json": new Response(ACCESS),
      };
      const http = fakeHttp([
        name === "interrupted-body"
          ? new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode('{"refresh_token":"'));
                  controller.error(new Error(REFRESH));
                },
              }),
              { status: 200 }
            )
          : (responses[name] ?? json(body)),
        name === "failed-cleanup"
          ? new Response(REFRESH, { status: 202 })
          : new Response(null, { status: 200 }),
      ]);
      const failure = await expectRejected(
        exchangeAuthorization(attempt, callbackFor(attempt.state), {
          ...clock,
          fetch: http.fetchImpl,
          beforeExchange: () => {
            if (name === "prepare") throw Error(REFRESH);
          },
          keys: async () => {
            if (name === "keys") throw Error(ACCESS);
            return publicKey;
          },
        })
      );
      expect(authorizationFailure(failure)).toEqual({ stage, cleanup });
      expect(http.calls).toHaveLength(name === "prepare" ? 0 : cleanup === "not_attempted" ? 1 : 2);
    });
  }
});

test("a signed token for multiple clients cannot authorize a first link", async () => {
  let approvals = 0;
  const { http, result } = await runApproval(
    { claims: verifiedClaims, audience: [CLIENT_ID, "other-client"] },
    async () => {
      approvals++;
      return true;
    }
  );
  const error = await expectRejected(result);
  expect(authorizationFailure(error)).toEqual({ stage: "id_token", cleanup: "confirmed" });
  expect(approvals).toBe(0);
  expect(http.calls[1]?.form.get("token")).toBe(REFRESH);
});
