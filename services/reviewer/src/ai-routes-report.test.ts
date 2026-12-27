/**
 * Tests for the reviewer's report of which plans and keys it uses (mt#5904).
 *
 * Every credential below is made up. The report and its log line are read by another program
 * and kept in logs, so no value from the config or the environment may reach them.
 */

import { describe, test, expect } from "bun:test";
import { describeAiRoutes, reportAiRoutes, type AiRoutesReportDeps } from "./ai-routes-report";
import { REVIEWER_CALLTIME_ENV_VAR_NAMES, type ReviewerConfig } from "./config";

const PRIVATE_VALUES = {
  oauthToken: "made-up-oauth-token",
  configDir: "/made-up/claude-config-dir",
  openaiKey: "sk-made-up-openai-key",
  anthropicKey: "sk-ant-made-up-key",
  email: "made-up.person@example.com",
  privateKey: "made-up-private-key",
  webhookSecret: "made-up-webhook-secret",
};

const BOTH_PLANS = {
  provider: "openai",
  providerApiKey: "",
  providerModel: "made-up-model",
  openaiAuth: "subscription",
  anthropicAuth: "subscription",
  privateKey: PRIVATE_VALUES.privateKey,
  webhookSecret: PRIVATE_VALUES.webhookSecret,
} as unknown as ReviewerConfig;

const ROUTING = { [REVIEWER_CALLTIME_ENV_VAR_NAMES.ROUTE_BY_AUTHOR]: "true" };
const CHATGPT = { provider: "openai", paidBy: "plan", signIn: "reviewer-chatgpt" } as const;
const CLAUDE = { provider: "anthropic", paidBy: "plan", signIn: "claude-code" } as const;

const signedIn = () => true;

function capture(env: Record<string, string>, overrides: Partial<AiRoutesReportDeps> = {}) {
  const files: { path: string; data: string }[] = [];
  const logged: { event: string; fields: Record<string, unknown> }[] = [];
  const deps: AiRoutesReportDeps = {
    env,
    home: "/made-up/home",
    stateDir: "/made-up/state/minsky",
    fileExists: signedIn,
    startedAt: new Date("2026-12-22T20:00:00.000Z"),
    pid: 12345,
    publish: (path, data) => {
      files.push({ path, data });
    },
    info: (event, fields) => logged.push({ event, fields }),
    warn: (event, fields) => logged.push({ event, fields }),
    ...overrides,
  };
  return { files, logged, deps };
}

const routesFor = (config: ReviewerConfig, env: Record<string, string>) =>
  describeAiRoutes(config, capture(env).deps);

describe("describeAiRoutes", () => {
  test("lists both plan routes when routing can use both providers", () => {
    expect(routesFor(BOTH_PLANS, ROUTING)).toEqual([CHATGPT, CLAUDE]);
  });

  test("lists only the configured provider when routing is off", () => {
    expect(routesFor(BOTH_PLANS, {})).toEqual([CHATGPT]);
  });

  test("says key for a metered route", () => {
    const config = { ...BOTH_PLANS, openaiAuth: "api-key", anthropicAuth: "api-key" } as const;
    const env = {
      ...ROUTING,
      OPENAI_API_KEY: PRIVATE_VALUES.openaiKey,
      ANTHROPIC_API_KEY: PRIVATE_VALUES.anthropicKey,
    };

    expect(routesFor(config, env)).toEqual([
      { provider: "openai", paidBy: "key", signIn: "api-key" },
      { provider: "anthropic", paidBy: "key", signIn: "api-key" },
    ]);
  });

  test("leaves out a provider with neither a plan nor a key", () => {
    const config = { ...BOTH_PLANS, anthropicAuth: "api-key" } as const;

    expect(routesFor(config, ROUTING)).toEqual([CHATGPT]);
  });

  test("leaves out the ChatGPT route when the reviewer's sign-in file is missing", () => {
    const { deps } = capture(ROUTING, { fileExists: () => false });

    expect(describeAiRoutes(BOTH_PLANS, deps)).toEqual([CLAUDE]);
  });

  test.each([
    ["CLAUDE_CODE_OAUTH_TOKEN", PRIVATE_VALUES.oauthToken, "claude-token" as const],
    ["CLAUDE_CONFIG_DIR", PRIVATE_VALUES.configDir, "claude-other-config" as const],
  ])("tells a Claude route that uses %s from this Mac's sign-in", (name, value, signIn) => {
    const routes = routesFor(BOTH_PLANS, { ...ROUTING, [name]: value });

    expect(routes[1]).toEqual({ provider: "anthropic", paidBy: "plan", signIn });
  });
});

describe("reportAiRoutes", () => {
  test("writes the routes to the state folder and logs the same ones", () => {
    const { files, logged, deps } = capture(ROUTING);

    reportAiRoutes(BOTH_PLANS, deps);

    expect(files.map((f) => f.path)).toEqual(["/made-up/state/minsky/reviewer-ai-routes.json"]);
    expect(JSON.parse(files[0]?.data ?? "")).toEqual({
      startedAt: "2026-12-22T20:00:00.000Z",
      pid: 12345,
      aiRoutes: [CHATGPT, CLAUDE],
    });
    expect(logged).toEqual([
      {
        event: "reviewer.ai_routes",
        fields: { event: "reviewer.ai_routes", aiRoutes: [CHATGPT, CLAUDE] },
      },
    ]);
  });

  test("puts no private value in the file or the log", () => {
    const { files, logged, deps } = capture({
      ...ROUTING,
      CLAUDE_CODE_OAUTH_TOKEN: PRIVATE_VALUES.oauthToken,
      CLAUDE_CONFIG_DIR: PRIVATE_VALUES.configDir,
      OPENAI_API_KEY: PRIVATE_VALUES.openaiKey,
      ANTHROPIC_API_KEY: PRIVATE_VALUES.anthropicKey,
      USER: PRIVATE_VALUES.email,
    });

    reportAiRoutes(BOTH_PLANS, deps);

    const output = JSON.stringify({ files, logged });
    for (const value of Object.values(PRIVATE_VALUES)) expect(output).not.toContain(value);
  });

  test("does not stop the start when the write fails, and quotes no error text", () => {
    const { logged, deps } = capture(ROUTING, {
      publish: () => {
        throw Object.assign(new Error(PRIVATE_VALUES.oauthToken), { code: "EACCES" });
      },
    });

    expect(() => reportAiRoutes(BOTH_PLANS, deps)).not.toThrow();

    expect(logged.at(-1)).toEqual({
      event: "reviewer.ai_routes_report_failed",
      fields: { event: "reviewer.ai_routes_report_failed", code: "EACCES" },
    });
    expect(JSON.stringify(logged)).not.toContain(PRIVATE_VALUES.oauthToken);
  });
});
