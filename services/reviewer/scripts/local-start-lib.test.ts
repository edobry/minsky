import { describe, expect, test } from "bun:test";
import {
  describeDbTarget,
  minskyConfigDir,
  resolveRetriggerToken,
  validateWebhookUrl,
} from "./local-start-lib";

describe("resolveRetriggerToken", () => {
  const CONFIGURED = "configured-token";

  test("hands mcp.auth.token to the reviewer under the retrigger name only", () => {
    // MINSKY_MCP_AUTH_TOKEN would also switch on the adoption sweeper and other MCP features.
    expect(resolveRetriggerToken({}, CONFIGURED).set).toEqual({
      REVIEWER_RETRIGGER_TOKEN: CONFIGURED,
    });
  });

  test("keeps a token that the environment already sets", () => {
    const env = { REVIEWER_RETRIGGER_TOKEN: "from-env" };
    expect(resolveRetriggerToken(env, CONFIGURED).set).toEqual({});
  });

  test("sets nothing when no token is configured", () => {
    expect(resolveRetriggerToken({ REVIEWER_RETRIGGER_TOKEN: "" }, undefined).set).toEqual({});
  });

  test("the printed source never contains the token", () => {
    const sources = [
      resolveRetriggerToken({}, CONFIGURED),
      resolveRetriggerToken({ REVIEWER_RETRIGGER_TOKEN: CONFIGURED }, CONFIGURED),
    ].map((r) => r.source);
    expect(sources.filter((source) => source.includes(CONFIGURED))).toEqual([]);
  });
});

describe("describeDbTarget", () => {
  test("renders host:port/db and never the credentials", () => {
    const label = describeDbTarget("postgresql://postgres:hunter2@127.0.0.1:55432/minsky");
    expect(label).toBe("127.0.0.1:55432/minsky");
    expect(label).not.toContain("hunter2");
    expect(label).not.toContain("postgres:");
  });

  test("port defaults to 5432", () => {
    expect(describeDbTarget("postgres://db.example.com/x")).toBe("db.example.com:5432/x");
  });

  test("non-postgres and garbage input are labelled, not echoed", () => {
    expect(describeDbTarget("mysql://u:pw@localhost/x")).toBe("non-postgres URL");
    expect(describeDbTarget("not a url")).toBe("unparseable URL");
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
