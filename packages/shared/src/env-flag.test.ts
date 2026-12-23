import { describe, expect, test } from "bun:test";
import { isTruthyEnvValue } from "./env-flag";

describe("isTruthyEnvValue", () => {
  test.each(["1", "true", "TRUE", "True", "yes", "YES", "Yes"])("accepts %s", (v) => {
    expect(isTruthyEnvValue(v)).toBe(true);
  });

  test.each(["", "0", "false", "no", "on", " 1", "true ", "2"])("rejects %j", (v) => {
    expect(isTruthyEnvValue(v)).toBe(false);
  });

  test("rejects undefined", () => {
    expect(isTruthyEnvValue(undefined)).toBe(false);
  });
});
