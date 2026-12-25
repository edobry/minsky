import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { loadAdoptionSweeperConfig, startAdoptionSweeper } from "./adoption-sweeper";
import { loadAlertSinkConfig } from "./alert-sink";
import { loadAsksReconcileSchedulerConfig } from "./asks-reconcile-scheduler";
import { loadBootRecoveryConfig } from "./boot-recovery";
import {
  DEFAULT_CHUNK_CONCURRENCY,
  loadConfig,
  parseChunkConcurrency,
  parsePositiveIntEnv,
  RETRIGGER_TOKEN_ENV_VAR,
} from "./config";
import { loadFindingsAggregationConfig } from "./findings-aggregation";
import { loadMergeStateSweeperConfig } from "./merge-state-sweeper";
import { loadPrWatchSchedulerConfig } from "./pr-watch-scheduler";
import { loadSweeperConfig } from "./sweeper";
import { loadTimeoutRegimeWatchConfig } from "./timeout-regime-watch";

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

describe("parseChunkConcurrency (mt#6309)", () => {
  function parse(raw: string | undefined) {
    const warnings: unknown[] = [];
    const value = parseChunkConcurrency(raw, {
      warn: (_message, context) => {
        warnings.push(context);
      },
    });
    return { value, warnings };
  }

  test("the default is 3", () => {
    expect(DEFAULT_CHUNK_CONCURRENCY).toBe(3);
  });

  test.each([[undefined], [""]])("%p is unset: the default, without a warning", (raw) => {
    expect(parse(raw)).toEqual({ value: DEFAULT_CHUNK_CONCURRENCY, warnings: [] });
  });

  test.each([
    ["1", 1],
    ["5", 5],
  ])("%p is used as it is", (raw, value) => {
    expect(parse(raw)).toEqual({ value, warnings: [] });
  });

  test.each([["0"], ["-1"], ["abc"], ["2.5"], [" 2 "]])(
    "%p is invalid: the default, with one warning that names the setting and the value",
    (raw) => {
      const { value, warnings } = parse(raw);
      expect(value).toBe(DEFAULT_CHUNK_CONCURRENCY);
      expect(warnings).toEqual([
        expect.objectContaining({ name: "REVIEWER_CHUNK_CONCURRENCY", value: raw }),
      ]);
    }
  );
});

describe("loadConfig Anthropic auth mode", () => {
  const AUTH = "REVIEWER_ANTHROPIC_AUTH";
  const API_KEY = "ANTHROPIC_API_KEY";
  const SUBSCRIPTION = "subscription";
  const EFFORT = "REVIEWER_CLAUDE_EFFORT";
  const CHUNK_CONCURRENCY = "REVIEWER_CHUNK_CONCURRENCY";
  const base: Record<string, string> = {
    REVIEWER_PROVIDER: "anthropic",
    MINSKY_REVIEWER_APP_ID: "1",
    MINSKY_REVIEWER_PRIVATE_KEY: "test-key",
    MINSKY_REVIEWER_INSTALLATION_ID: "2",
    MINSKY_REVIEWER_WEBHOOK_SECRET: "test-secret",
  };
  const touched = [
    ...Object.keys(base),
    AUTH,
    API_KEY,
    EFFORT,
    CHUNK_CONCURRENCY,
    "REVIEWER_OPENAI_AUTH",
  ];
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

  test("REVIEWER_CHUNK_CONCURRENCY reaches the config", () => {
    process.env[AUTH] = SUBSCRIPTION;
    expect(loadConfig().chunkConcurrency).toBe(DEFAULT_CHUNK_CONCURRENCY);
    process.env[CHUNK_CONCURRENCY] = "1";
    expect(loadConfig().chunkConcurrency).toBe(1);
  });

  test("an unknown mode is rejected by name", () => {
    process.env[AUTH] = "oauth";
    expect(() => loadConfig()).toThrow(
      /REVIEWER_ANTHROPIC_AUTH must be one of api-key\|subscription/
    );
  });
});

describe("the retrigger token (mt#5786)", () => {
  const TOKEN = "test-retrigger-token";
  const MCP_TOKEN_VAR = "MINSKY_MCP_AUTH_TOKEN";
  // The worst case: with these set, the MCP token is all the adoption sweeper still needs.
  const base: Record<string, string> = {
    REVIEWER_PROVIDER: "anthropic",
    REVIEWER_ANTHROPIC_AUTH: "subscription",
    MINSKY_REVIEWER_APP_ID: "1",
    MINSKY_REVIEWER_PRIVATE_KEY: "test-key",
    MINSKY_REVIEWER_INSTALLATION_ID: "2",
    MINSKY_REVIEWER_WEBHOOK_SECRET: "test-secret",
    MINSKY_MCP_URL: "http://127.0.0.1:9/mcp",
    ADOPTION_SWEEPER_ENABLED: "true",
  };
  const touched = [...Object.keys(base), RETRIGGER_TOKEN_ENV_VAR, MCP_TOKEN_VAR];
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

  /** What every sweeper, scheduler and alert path is started with. */
  function everySetting() {
    return {
      reviewer: loadConfig(),
      adoption: loadAdoptionSweeperConfig(),
      sweeper: loadSweeperConfig(),
      mergeState: loadMergeStateSweeperConfig(),
      prWatch: loadPrWatchSchedulerConfig(),
      asks: loadAsksReconcileSchedulerConfig(),
      findings: loadFindingsAggregationConfig(),
      timeouts: loadTimeoutRegimeWatchConfig(),
      bootRecovery: loadBootRecoveryConfig(),
      alerts: loadAlertSinkConfig(),
    };
  }

  test("changes no other setting", () => {
    const before = everySetting();
    process.env[RETRIGGER_TOKEN_ENV_VAR] = TOKEN;

    expect(everySetting()).toEqual({
      ...before,
      reviewer: { ...before.reviewer, retriggerToken: TOKEN },
    });
    expect(loadConfig().mcpToken).toBeUndefined();
  });

  test("does not start the adoption sweeper, which the MCP token would start", () => {
    process.env[RETRIGGER_TOKEN_ENV_VAR] = TOKEN;
    expect(startAdoptionSweeper(loadConfig(), loadAdoptionSweeperConfig())).toBeNull();

    process.env[MCP_TOKEN_VAR] = TOKEN;
    const started = startAdoptionSweeper(loadConfig(), loadAdoptionSweeperConfig());
    started?.stop();
    expect(started).not.toBeNull();
  });

  test("an empty value counts as unset", () => {
    process.env[RETRIGGER_TOKEN_ENV_VAR] = "";
    expect(loadConfig().retriggerToken).toBeUndefined();
  });
});
