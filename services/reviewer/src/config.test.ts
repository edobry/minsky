import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { loadConfig, parsePositiveIntEnv } from "./config";

describe("parsePositiveIntEnv (mt#1086)", () => {
  const ENV_NAME = "TEST_TIMEOUT_MS";
  const original = process.env[ENV_NAME];

  beforeEach(() => {
    delete process.env[ENV_NAME];
  });

  afterEach(() => {
    if (original === undefined) {
      delete process.env[ENV_NAME];
    } else {
      process.env[ENV_NAME] = original;
    }
  });

  test("returns the default when the env var is unset", () => {
    expect(parsePositiveIntEnv(ENV_NAME, 30_000)).toBe(30_000);
  });

  test("returns the default when the env var is the empty string", () => {
    process.env[ENV_NAME] = "";
    expect(parsePositiveIntEnv(ENV_NAME, 30_000)).toBe(30_000);
  });

  test("parses a plain positive integer", () => {
    process.env[ENV_NAME] = "5000";
    expect(parsePositiveIntEnv(ENV_NAME, 30_000)).toBe(5_000);
  });

  test("parses a leading-plus positive integer", () => {
    process.env[ENV_NAME] = "+42";
    expect(parsePositiveIntEnv(ENV_NAME, 30_000)).toBe(42);
  });

  test("throws on non-numeric values like 'abc'", () => {
    process.env[ENV_NAME] = "abc";
    expect(() => parsePositiveIntEnv(ENV_NAME, 30_000)).toThrow(/positive integer/);
  });

  test("throws on negative values like '-5'", () => {
    process.env[ENV_NAME] = "-5";
    expect(() => parsePositiveIntEnv(ENV_NAME, 30_000)).toThrow(/positive integer/);
  });

  test("throws on zero — '0' is non-positive even though it parses as a number", () => {
    process.env[ENV_NAME] = "0";
    expect(() => parsePositiveIntEnv(ENV_NAME, 30_000)).toThrow(/positive integer/);
  });

  test("throws on non-integer numerics like '3.14'", () => {
    process.env[ENV_NAME] = "3.14";
    expect(() => parsePositiveIntEnv(ENV_NAME, 30_000)).toThrow(/positive integer/);
  });

  test("throws on whitespace-padded values that wouldn't survive a strict integer parse", () => {
    process.env[ENV_NAME] = " 100 ";
    expect(() => parsePositiveIntEnv(ENV_NAME, 30_000)).toThrow(/positive integer/);
  });

  test("error message names the env var so operators can correlate to config", () => {
    process.env[ENV_NAME] = "abc";
    expect(() => parsePositiveIntEnv(ENV_NAME, 30_000)).toThrow(new RegExp(ENV_NAME));
  });
});

describe("loadConfig Anthropic auth mode", () => {
  const AUTH = "REVIEWER_ANTHROPIC_AUTH";
  const API_KEY = "ANTHROPIC_API_KEY";
  const SUBSCRIPTION = "subscription";
  const EFFORT = "REVIEWER_CLAUDE_EFFORT";
  const base: Record<string, string> = {
    REVIEWER_PROVIDER: "anthropic",
    MINSKY_REVIEWER_APP_ID: "1",
    MINSKY_REVIEWER_PRIVATE_KEY: "test-key",
    MINSKY_REVIEWER_INSTALLATION_ID: "2",
    MINSKY_REVIEWER_WEBHOOK_SECRET: "test-secret",
  };
  const touched = [...Object.keys(base), AUTH, API_KEY, EFFORT, "REVIEWER_OPENAI_AUTH"];
  const saved = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const name of touched) {
      saved.set(name, process.env[name]);
      delete process.env[name];
    }
    Object.assign(process.env, base);
  });

  afterEach(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  test("subscription mode needs no API key", () => {
    process.env[AUTH] = SUBSCRIPTION;
    const config = loadConfig();
    expect(config.anthropicAuth).toBe(SUBSCRIPTION);
    expect(config.providerApiKey).toBe("");
  });

  test("the default is api-key mode, which requires the key", () => {
    expect(() => loadConfig()).toThrow(/ANTHROPIC_API_KEY/);
    process.env[API_KEY] = "test-api-key";
    expect(loadConfig().anthropicAuth).toBe("api-key");
  });

  test("the CLI effort is optional and validated", () => {
    process.env[AUTH] = SUBSCRIPTION;
    expect(loadConfig().claudeEffort).toBeUndefined();
    process.env[EFFORT] = "medium";
    expect(loadConfig().claudeEffort).toBe("medium");
    process.env[EFFORT] = "extreme";
    expect(() => loadConfig()).toThrow(/REVIEWER_CLAUDE_EFFORT must be one of/);
  });

  test("an unknown mode is rejected by name", () => {
    process.env[AUTH] = "oauth";
    expect(() => loadConfig()).toThrow(
      /REVIEWER_ANTHROPIC_AUTH must be one of api-key\|subscription/
    );
  });
});
