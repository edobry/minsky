/**
 * What every transport that starts the genuine `claude` binary needs before it does: the MCP
 * servers and the environment. Moved out of ./claude-transport.ts unchanged when a second one,
 * ./claude-reply-transport.ts, came to need them (mt#7117).
 */
import { log } from "@minsky/shared/logger";
import { driveEnvironment } from "./drive-auth";
import type { DriverAuthMode } from "./driver-transport";
import { resolveDrivenSessionMcpConfig } from "./driven-session-mcp-config";

/**
 * Resolve the `--mcp-config` payload for a spawn, reporting what was refused.
 *
 * The resolver deliberately returns its rejections rather than logging them
 * (see its module docblock's invariant); this is the one place that turns them
 * into operator-visible output. Both the start and the resume path go through
 * here so a resume cannot silently provision a different server set than the
 * start did — the mt#3377 defect class, one level up.
 *
 * Every failure here is a WARNING, never a throw. A driven session with fewer
 * tools than intended is degraded; a driven session that will not spawn is
 * broken, and the second is much worse on a surface the principal drives from a
 * phone.
 */
export function resolveMcpConfigForSpawn(
  repoPath: string,
  names: readonly string[] | undefined,
  context: string
): string {
  const resolution = resolveDrivenSessionMcpConfig(repoPath, names === undefined ? {} : { names });

  if (resolution.sourceError !== null) {
    log.warn(
      `[driven-session] ${context}: could not read the operator's MCP servers — ` +
        `provisioning only \`minsky\`. ${resolution.sourceError}`
    );
  }
  for (const { name, reason } of resolution.rejected) {
    log.warn(`[driven-session] ${context}: not provisioning MCP server \`${name}\` — ${reason}`);
  }

  return resolution.config;
}

// ---------------------------------------------------------------------------
// auth_mode: "api-key" env resolution (mt#4935, PR #3595 R1 finding 4)
// ---------------------------------------------------------------------------

/**
 * Thrown by {@link resolveEnvForAuthMode} when `authMode: "api-key"` has no
 * configured credential. A security-sensitive posture (running under the
 * WRONG auth silently) must fail closed, so this is a throw, not a log —
 * caught by `startDrivenSession`/`resumeDrivenSession`'s callers exactly the
 * way any other spawn-time error already is (the route's existing try/catch
 * in `routes/driven-sessions.ts` maps an uncaught error to a response; this
 * adds no new mapping). The route's OWN pre-spawn check
 * (`routes/driven-sessions.ts`) is the fast path for the common case; this is
 * the second, independent line of defense for a caller that reaches the
 * transport directly (e.g. a resume of a persisted `api-key` row whose
 * credential was later removed) — and now it refuses instead of degrading.
 */
export class MissingAnthropicApiKeyError extends Error {
  constructor(context: string) {
    super(
      `${context}: auth_mode "api-key" requires ai.providers.anthropic.apiKey to be configured — ` +
        "no credential found"
    );
    this.name = "MissingAnthropicApiKeyError";
  }
}

/**
 * Resolve the env object to spawn with, honouring `authMode` (mt#4935).
 *
 * Subscription uses the local Claude login with environment billing overrides removed.
 *
 * `"api-key"` sets `ANTHROPIC_API_KEY` in the CHILD's env only, from the
 * configured `ai.providers.anthropic.apiKey` credential — never the parent
 * process's env, never printed, never logged. Preserves the rest of
 * `baseEnv` (or `process.env`, matching `prodSpawnFn`'s own default when
 * `baseEnv` is `undefined`) rather than replacing it outright: an env
 * object carrying ONLY `ANTHROPIC_API_KEY` would spawn a child with no
 * `PATH`, unable to find the binary that is about to run it.
 *
 * A missing credential THROWS {@link MissingAnthropicApiKeyError} — never
 * silently spawns under the operator's own subscription login instead of the
 * requested API key, which is exactly the wrong-auth-silently class a
 * credential-posture bug belongs to.
 */
export function resolveEnvForAuthMode(
  authMode: DriverAuthMode | undefined,
  baseEnv: NodeJS.ProcessEnv | undefined,
  getAnthropicApiKey: () => string | null,
  context: string
): NodeJS.ProcessEnv | undefined {
  const env = driveEnvironment(baseEnv);
  if (authMode !== "api-key") return env;
  delete env.CLAUDE_CODE_OAUTH_TOKEN;

  const apiKey = getAnthropicApiKey();
  if (!apiKey) {
    throw new MissingAnthropicApiKeyError(context);
  }

  return { ...env, ANTHROPIC_API_KEY: apiKey };
}
