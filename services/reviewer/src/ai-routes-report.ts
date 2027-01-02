/**
 * Say which plans and keys this reviewer uses (mt#5904).
 *
 * At start the reviewer writes, to a private file in Minsky's state folder and to the log, one
 * entry per route it can run a review on. Minsky's `capacity plans` command (mt#5961) reads the
 * file, so that "which plan does the reviewer use" is answered by the running program and not
 * from the code. The format is agreed in the mt#5961 spec. It is not in `/health`, which is
 * reachable from the internet.
 *
 * The file and the log line hold names chosen here and nothing read from a credential: no
 * token, email, account id or key for one, path, or environment value.
 */
import { chmodSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { getMinskyStateDir } from "@minsky/shared/paths";
import { buildClaudeChildEnv } from "./claude-cli-provider";
import type { ReviewerConfig, ReviewerProvider } from "./config";
import { log } from "./logger";
import { subscriptionTokenFilePath } from "./openai-subscription-auth";
import { isRoutingEnabled, planRoute } from "./reviewer-routing";

export interface AiRoute {
  provider: ReviewerProvider;
  paidBy: "plan" | "key";
  signIn:
    | "reviewer-chatgpt"
    | "claude-code"
    | "claude-token"
    | "claude-other-config"
    | "agy-cli"
    | "grok-cli"
    | "api-key";
}

type Env = Record<string, string | undefined>;

export interface AiRoutesReportDeps {
  env: Env;
  home: string;
  stateDir: string;
  /** When this process started, and its id: a reader checks that the writer is still running. */
  startedAt: Date;
  pid: number;
  fileExists: (path: string) => boolean;
  publish: (path: string, data: string) => void;
  info: (event: string, fields: Record<string, unknown>) => void;
  warn: (event: string, fields: Record<string, unknown>) => void;
}

/** Null when the route has no usable sign-in. */
function routeFor(config: ReviewerConfig, deps: AiRoutesReportDeps): AiRoute | null {
  const { provider } = config;
  if (provider === "google" && config.googleAuth === "subscription")
    return { provider, paidBy: "plan", signIn: "agy-cli" };
  if (provider === "grok") return { provider, paidBy: "plan", signIn: "grok-cli" };

  const onPlan =
    (provider === "openai" && config.openaiAuth === "subscription") ||
    (provider === "anthropic" && config.anthropicAuth === "subscription");
  if (!onPlan) return { provider, paidBy: "key", signIn: "api-key" };

  if (provider === "openai") {
    const file = subscriptionTokenFilePath(deps.env, deps.home);
    return deps.fileExists(file) ? { provider, paidBy: "plan", signIn: "reviewer-chatgpt" } : null;
  }

  // What the `claude` child process receives decides which sign-in it uses.
  const child = buildClaudeChildEnv(deps.env);
  const signIn = child["CLAUDE_CODE_OAUTH_TOKEN"]
    ? "claude-token"
    : child["CLAUDE_CONFIG_DIR"]
      ? "claude-other-config"
      : "claude-code";
  return { provider, paidBy: "plan", signIn };
}

/**
 * The routes a review can run on, in the order they are tried for a pull request whose
 * author's model family is unknown.
 */
export function describeAiRoutes(config: ReviewerConfig, deps: AiRoutesReportDeps): AiRoute[] {
  const configs = isRoutingEnabled(deps.env) ? planRoute(config, "unknown", deps.env) : [config];
  return configs
    .map((candidate) => routeFor(candidate, deps))
    .filter((route): route is AiRoute => route !== null);
}

/** Write to a temporary file and rename it, so a reader never sees half a report. */
function publishPrivately(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, data, { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, path);
}

const defaultDeps = (): AiRoutesReportDeps => ({
  env: process.env,
  home: homedir(),
  stateDir: getMinskyStateDir(),
  fileExists: existsSync,
  startedAt: new Date(Date.now() - process.uptime() * 1000),
  pid: process.pid,
  publish: publishPrivately,
  info: (event, fields) => log.info(event, fields),
  warn: (event, fields) => log.warn(event, fields),
});

/** Log and write the report. Never throws: a report that fails must not stop the reviewer. */
export function reportAiRoutes(
  config: ReviewerConfig,
  deps: AiRoutesReportDeps = defaultDeps()
): void {
  try {
    const aiRoutes = describeAiRoutes(config, deps);
    deps.info("reviewer.ai_routes", { event: "reviewer.ai_routes", aiRoutes });
    const report = { startedAt: deps.startedAt.toISOString(), pid: deps.pid, aiRoutes };
    deps.publish(
      join(deps.stateDir, "reviewer-ai-routes.json"),
      `${JSON.stringify(report, null, 2)}\n`
    );
  } catch (err: unknown) {
    // Only the error's code: its message can carry a path or other text from the machine.
    const code = (err as { code?: unknown } | null)?.code;
    deps.warn("reviewer.ai_routes_report_failed", {
      event: "reviewer.ai_routes_report_failed",
      code: typeof code === "string" ? code : "unknown",
    });
  }
}
