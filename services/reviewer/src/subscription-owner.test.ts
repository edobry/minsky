import { REVIEWER_CALLTIME_ENV_VAR_NAMES } from "./config";
import { describe, expect, test } from "bun:test";
import {
  assertRegistration,
  recoverPending,
  requireGrant,
  requireStoredGrant,
  exclusiveSubscription,
  assertPrivateEntry,
} from "./subscription-owner";

const env = {
  REVIEWER_EXCLUSIVE_SUBSCRIPTION: "true",
  XDG_CONFIG_HOME: "/state",
  REVIEWER_PROVIDER: "openai",
  REVIEWER_OPENAI_AUTH: "subscription",
  [REVIEWER_CALLTIME_ENV_VAR_NAMES.ROUTE_BY_AUTHOR]: "false",
};

describe("exclusive Reviewer enrollment", () => {
  test("leaves existing launches unchanged unless explicitly enabled", () => {
    expect(exclusiveSubscription({})).toBe(false);
    expect(exclusiveSubscription({ REVIEWER_EXCLUSIVE_SUBSCRIPTION: "false" })).toBe(false);
    expect(exclusiveSubscription(env)).toBe(true);
  });

  for (const [key, value] of Object.entries({
    REVIEWER_EXCLUSIVE_SUBSCRIPTION: "yes",
    REVIEWER_PROVIDER: "anthropic",
    REVIEWER_OPENAI_AUTH: "api-key",
    [REVIEWER_CALLTIME_ENV_VAR_NAMES.ROUTE_BY_AUTHOR]: "true",
    XDG_CONFIG_HOME: "/tmp",
    OPENAI_API_KEY: "forbidden",
    ANTHROPIC_API_KEY: "forbidden",
    GOOGLE_AI_API_KEY: "forbidden",
    GEMINI_API_KEY: "forbidden",
    XAI_API_KEY: "forbidden",
    CURSOR_API_KEY: "forbidden",
  })) {
    test(`rejects incompatible ${key}`, () => {
      expect(() => exclusiveSubscription({ ...env, [key]: value })).toThrow();
    });
  }

  test("routing by author needs the Claude side on a plan as well, never on a key", () => {
    const routed = {
      ...env,
      [REVIEWER_CALLTIME_ENV_VAR_NAMES.ROUTE_BY_AUTHOR]: "true",
      REVIEWER_ANTHROPIC_AUTH: "subscription",
    };
    expect(exclusiveSubscription(routed)).toBe(true);
    for (const wrong of [
      { REVIEWER_ANTHROPIC_AUTH: undefined },
      { REVIEWER_ANTHROPIC_AUTH: "api-key" },
      { ANTHROPIC_API_KEY: "forbidden" },
      { ANTHROPIC_AUTH_TOKEN: "forbidden" },
      { [REVIEWER_CALLTIME_ENV_VAR_NAMES.ROUTE_BY_AUTHOR]: "yes" },
    ])
      expect(() => exclusiveSubscription({ ...routed, ...wrong })).toThrow();
  });

  test("accepts a renewable plan grant even when its access token needs refreshing", () => {
    const grant = {
      hostId: "host",
      clientId: "client",
      scope: "openid chatgpt.tokens.use.direct",
      accessToken: "expired",
      refreshToken: "renew",
      expiresAtMs: 1,
    };
    expect(requireGrant(grant)).toEqual(grant);
    for (const invalid of [
      null,
      { hostId: "host" },
      { ...grant, scope: "openid" },
      { ...grant, clientId: "dynamic_agent_client" },
      { ...grant, refreshToken: "" },
      { ...grant, accessToken: undefined },
      { ...grant, expiresAtMs: NaN },
    ]) {
      expect(() => requireGrant(invalid)).toThrow();
    }
  });

  test("rejects shared, linked or substituted entries before reading the grant", () => {
    const file = { uid: 10001, mode: 0o100600, nlink: 1 };
    expect(() => assertPrivateEntry(file, 10001, "file")).not.toThrow();
    expect(() => assertPrivateEntry({ ...file, mode: 0o040700 }, 10001, "directory")).not.toThrow();
    for (const unsafe of [{ uid: 0 }, { mode: 0o100644 }, { mode: 0o120600 }, { nlink: 2 }]) {
      expect(() => assertPrivateEntry({ ...file, ...unsafe }, 10001, "file")).toThrow();
    }
    expect(() => assertPrivateEntry({ ...file, mode: 0o040777 }, 10001, "directory")).toThrow();
  });
});

test("startup rejects an unreadable grant without exposing parser details", () => {
  expect(() =>
    requireStoredGrant(() => {
      throw new SyntaxError("sensitive grant content");
    })
  ).toThrow(/^Reviewer requires an enrolled ChatGPT plan$/);
});

describe("single owner interrupted writes", () => {
  const grant = {
    hostId: "host",
    clientId: "issued",
    accessToken: "a",
    refreshToken: "new",
    scope: "chatgpt.tokens.use.direct",
    expiresAtMs: 1,
  };
  test("a successor recovers initial enrollment or the newest rotation before revocation", () => {
    for (const previous of [null, { ...grant, refreshToken: "old" }]) {
      const recovered: string[] = [];
      recoverPending(
        ["reviewer-siwc.json.412.tmp"],
        () => previous,
        () => grant,
        (name) => recovered.push(name)
      );
      expect(recovered).toEqual(["reviewer-siwc.json.412.tmp"]);
    }
  });
  test("refuses partial, ambiguous and unrelated writes before reporting success", () => {
    for (const [files, pending] of [
      [["first"], null],
      [["first", "second"], grant],
      [["first"], { ...grant, clientId: "other" }],
    ] as const) {
      const recovered: string[] = [];
      expect(() =>
        recoverPending(
          files,
          () => grant,
          () => pending,
          (file) => recovered.push(file)
        )
      ).toThrow();
      expect(recovered).toEqual([]);
    }
  });
});

describe("exclusive registration continuity", () => {
  const pin = {
    issuer: "https://auth.openai.com",
    clientId: "issued",
    hostId: "urn:uuid:11111111-1111-4111-8111-111111111111",
    subject: "operator",
  };
  const record = { registration: pin, clientId: pin.clientId, hostId: pin.hostId };
  test("accepts matching registration and preserves strict enrollment without a pin", () => {
    expect(() => assertRegistration(record, pin)).not.toThrow();
    expect(() => assertRegistration({ hostId: "strict" }, undefined)).not.toThrow();
  });
  test("fails closed on lost, substituted or inconsistent identity", () => {
    expect(() => assertRegistration(record, undefined)).toThrow();
    expect(() => assertRegistration({ hostId: pin.hostId }, pin)).toThrow();
    for (const key of ["subject", "clientId", "issuer", "hostId"]) {
      expect(() => assertRegistration(record, { ...pin, [key]: "changed" })).toThrow();
    }
    expect(() => assertRegistration({ ...record, clientId: "different" }, pin)).toThrow();
    expect(() => assertRegistration({ ...record, hostId: "different" }, pin)).toThrow();
  });
});
