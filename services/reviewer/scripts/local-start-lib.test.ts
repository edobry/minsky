import { describe, expect, test } from "bun:test";
import {
  DEFAULT_LOCAL_DB_URL,
  applyEarlyRunDefaults,
  isAlreadyExistsError,
  minskyConfigDir,
  parseDbTarget,
  validateWebhookUrl,
} from "./local-start-lib";

describe("parseDbTarget", () => {
  test("default URL is a local minsky_reviewer DB", () => {
    expect(parseDbTarget(DEFAULT_LOCAL_DB_URL)).toEqual({
      host: "localhost",
      port: "5432",
      database: "minsky_reviewer",
      isLocal: true,
    });
  });

  test("a remote host is never treated as local", () => {
    const t = parseDbTarget("postgresql://user:pw@db.example.com:6543/minsky");
    expect(t?.isLocal).toBe(false);
    expect(t?.database).toBe("minsky");
    expect(t?.port).toBe("6543");
  });

  test("127.0.0.1 is local; port defaults to 5432", () => {
    expect(parseDbTarget("postgres://127.0.0.1/x")).toMatchObject({ isLocal: true, port: "5432" });
  });

  test("non-postgres or db-less URLs return null", () => {
    expect(parseDbTarget("mysql://localhost/x")).toBeNull();
    expect(parseDbTarget("postgresql://localhost:5432/")).toBeNull();
    expect(parseDbTarget("not a url")).toBeNull();
  });
});

describe("applyEarlyRunDefaults", () => {
  const SWEEPER = "MERGE_STATE_SWEEPER_ENABLED";
  const PR_WATCH = "PR_WATCH_ENABLED";

  test("fills unset and empty values, reports which", () => {
    const env: Record<string, string | undefined> = { [PR_WATCH]: "" };
    expect(applyEarlyRunDefaults(env).sort()).toEqual([SWEEPER, PR_WATCH]);
    expect(env[SWEEPER]).toBe("false");
    expect(env[PR_WATCH]).toBe("false");
  });

  test("never overrides an operator-set value", () => {
    const env: Record<string, string | undefined> = { [SWEEPER]: "true" };
    expect(applyEarlyRunDefaults(env)).toEqual([PR_WATCH]);
    expect(env[SWEEPER]).toBe("true");
  });
});

describe("isAlreadyExistsError", () => {
  test("matches createdb's duplicate message only", () => {
    expect(isAlreadyExistsError('createdb: error: database "x" already exists')).toBe(true);
    expect(isAlreadyExistsError("createdb: error: connection refused")).toBe(false);
  });
});

describe("minskyConfigDir", () => {
  test("prefers XDG_CONFIG_HOME, falls back to ~/.config", () => {
    expect(minskyConfigDir({ XDG_CONFIG_HOME: "/x" }, "/home/u")).toBe("/x/minsky");
    expect(minskyConfigDir({}, "/home/u")).toBe("/home/u/.config/minsky");
    expect(minskyConfigDir({ XDG_CONFIG_HOME: "" }, "/home/u")).toBe("/home/u/.config/minsky");
  });
});

describe("validateWebhookUrl", () => {
  test("accepts https, rejects http and garbage", () => {
    expect(validateWebhookUrl("https://host.ts.net/")).toBe("https://host.ts.net/");
    expect(validateWebhookUrl("http://host.ts.net/")).toBeNull();
    expect(validateWebhookUrl("host.ts.net")).toBeNull();
  });
});
