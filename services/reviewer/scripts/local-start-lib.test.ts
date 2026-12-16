import { describe, expect, test } from "bun:test";
import { describeDbTarget, minskyConfigDir, validateWebhookUrl } from "./local-start-lib";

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
