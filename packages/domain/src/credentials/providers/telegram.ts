/**
 * Telegram bot-token provider (mt#2419) — reviewer alert sink.
 *
 * Unlike the other providers (which persist to the local config.yaml via
 * ConfigWriter), this provider OWNS its storage: the token's source of truth
 * is the Pulumi stack config (`secrets:minsky-reviewer-telegram-bot-token`,
 * passphrase-encrypted in the gitignored infra/Pulumi.prod.yaml), because the
 * DEPLOYED reviewer consumes it via IaC-managed Railway env vars
 * (infra/index.ts `defineVariables("reviewer", ...)`). Storing it locally
 * would create a second token copy nothing reads (mt#2431 closure rationale).
 *
 * The cockpit credentials widget auto-discovers this provider (mt#2164), so
 * the masked web form is the entry surface — the token never passes through
 * chat, argv, or shell history. `store` pipes the value to
 * `pulumi config set --secret` via STDIN.
 *
 * Validation: Telegram Bot API `getMe`. Post-store test: `getUpdates`
 * reachability + a chat-visibility hint for the discovery step.
 */
import { existsSync } from "fs";
import { join, resolve } from "path";
import { spawnSync as nodeSpawnSync } from "child_process";
import { runBounded, type FinishedRun } from "../bounded-run";
import {
  CHECK_TIMEOUT_MS,
  DISPLAY_NAME,
  accountName,
  unanswered,
  unreadable,
} from "../check-results";
import type { CredentialProvider, CredentialCheckResult } from "../types";

export const TELEGRAM_PULUMI_SECRET_KEY = "secrets:minsky-reviewer-telegram-bot-token";

/** A normal read takes about 1.5 s. */
const READ_LIMITS = { timeoutMs: 5_000, graceMs: 1_000 };

/**
 * Resolve the infra/ directory (Pulumi project home) from the server's cwd.
 * `existsFn` is injectable for hermetic tests (no real fs).
 */
export function resolveInfraDir(
  cwd: string = process.cwd(),
  existsFn: (path: string) => boolean = existsSync
): string | null {
  // Walk up a few levels so a cockpit server started from a subdirectory of
  // the repo still finds infra/. The Pulumi.yaml probe is the ground truth.
  let dir = resolve(cwd);
  // 6 levels (PR #1672 R1 non-blocking): generous for servers started from
  // nested subdirectories while still bounded.
  for (let i = 0; i < 6; i++) {
    const candidate = join(dir, "infra");
    if (existsFn(join(candidate, "Pulumi.yaml"))) return candidate;
    const parent = resolve(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Pulumi env for spawned commands. The stack's passphrase is the empty string
 * (documented in docs/deploy-minsky-railway.md; revisit in mt#2442) — an
 * explicit override in the caller's environment wins.
 */
function pulumiEnv(): Record<string, string | undefined> {
  return {
    ...process.env,
    PULUMI_CONFIG_PASSPHRASE: process.env["PULUMI_CONFIG_PASSPHRASE"] ?? "",
  };
}

/**
 * Telegram takes the token only as part of the address, so nothing that holds an
 * address (an error, a response body, a reason phrase) may reach a result.
 */
function callBotApi(token: string, method: "getMe" | "getUpdates"): Promise<Response> {
  return fetch(`https://api.telegram.org/bot${token}/${method}`, {
    signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
  });
}

async function callGetMe(token: string): Promise<CredentialCheckResult> {
  let response: Response;
  try {
    response = await callBotApi(token, "getMe");
  } catch (error) {
    return unanswered(error);
  }
  if (response.status === 401) {
    return {
      ok: false,
      detail: "401 Unauthorized — bot token invalid or revoked",
      unauthorized: true,
    };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    return unreadable(error, `non-JSON response (HTTP ${response.status})`);
  }
  const data = body as { ok?: boolean; result?: { username?: unknown; first_name?: unknown } };
  if (!response.ok || data?.ok !== true) {
    return { ok: false, detail: `Telegram getMe failed (HTTP ${response.status})` };
  }
  const name =
    accountName(data.result?.username, DISPLAY_NAME, token) ??
    accountName(data.result?.first_name, DISPLAY_NAME, token);
  const line = name ? `telegram:@${name}` : "bot token accepted";
  // Already state-shaped and short — `status` repeats it (mt#5031).
  return { ok: true, detail: line, status: line };
}

async function callGetUpdatesSummary(token: string): Promise<CredentialCheckResult> {
  let response: Response;
  try {
    response = await callBotApi(token, "getUpdates");
  } catch (error) {
    return unanswered(error);
  }
  if (response.status === 401) {
    return {
      ok: false,
      detail: "401 Unauthorized — stored token no longer valid",
      unauthorized: true,
    };
  }
  if (response.status === 409) {
    // A Telegram webhook is registered on the bot; getUpdates is blocked.
    // The token works — flag as a scope-style gap so discovery issues are
    // visible at add-time rather than at discover-chat-id time.
    return {
      ok: true,
      scopeGap: true,
      detail:
        "token valid, but a Telegram webhook is set on this bot — chat-id discovery (getUpdates) is blocked until it is deleted",
      // The detail explains WHAT TO DO about it, which is right when it is
      // shown to someone who just pressed Validate and wrong in a status
      // column. The column takes the condition alone (mt#5031).
      status: "valid; webhook blocks discovery",
    };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    return unreadable(error, `non-JSON response (HTTP ${response.status})`);
  }
  const data = body as { ok?: boolean; result?: Array<{ message?: { chat?: { id?: unknown } } }> };
  if (!response.ok || data?.ok !== true) {
    return { ok: false, detail: `Telegram getUpdates failed (HTTP ${response.status})` };
  }
  const chatCount = new Set(
    (data.result ?? [])
      .map((u) => u.message?.chat?.id)
      .filter((id) => id !== undefined)
      .map(String)
  ).size;
  if (chatCount === 0) {
    // Self-disambiguating hint (2026-06-11 retro): name the exact bot this
    // token belongs to — "your bot" is ambiguous when the operator has
    // several or messaged the wrong one. Best-effort getMe; generic fallback.
    let botHint = "your bot";
    const me = await callGetMe(token);
    if (me.ok && me.detail.startsWith("telegram:@")) {
      botHint = me.detail.slice("telegram:".length);
    }
    return {
      ok: true,
      scopeGap: true,
      detail: `token valid; no chats visible yet — send ${botHint} one message so chat-id discovery can find you`,
      // 95 chars — the longest string in the corpus, and an INSTRUCTION rather
      // than a state. It was the worst offender in the column (~47% truncated)
      // even though the reported one was Claude Code's (mt#5031).
      status: "valid; no chats discovered yet",
    };
  }
  return {
    ok: true,
    detail: `token valid; ${chatCount} chat(s) visible to discovery`,
    status: `valid; ${chatCount} chat(s) visible`,
  };
}

/** Run `pulumi` with `input` on its standard input. */
export type PulumiWrite = (
  args: readonly string[],
  input: Buffer
) => { status: number | null; signal?: string | null; error?: NodeJS.ErrnoException };

/** Why the write failed, from how the process ended and never from what it printed. */
function pulumiFailure({ status, signal, error }: ReturnType<PulumiWrite>): string {
  if (error?.code === "ENOENT") return "pulumi was not found on PATH";
  if (error?.code === "EACCES") return "pulumi is not executable";
  if (error) return `pulumi could not be run (${error.code ?? "unknown error"})`;
  return signal ? `stopped by ${signal}` : `exit ${status}`;
}

const spawnPulumiWrite: PulumiWrite = (args, input) =>
  nodeSpawnSync("pulumi", [...args], {
    input,
    stdio: ["pipe", "pipe", "pipe"],
    env: pulumiEnv(),
  });

/** Store the token into the Pulumi stack config (value via STDIN — never argv). */
export async function storeTokenInPulumi(
  token: string,
  infraDir: string | null,
  write: PulumiWrite = spawnPulumiWrite
): Promise<{ location: string }> {
  if (!infraDir) {
    throw new Error(
      "Could not locate the Pulumi project (infra/Pulumi.yaml) from the server's working " +
        "directory. Start the cockpit from the Minsky repo root."
    );
  }
  // NOTE (mt#2729): this spawnSync call has no `timeout` option, so it shares
  // the same un-timeout-bounded-subprocess gap fixed on isConfiguredInPulumi's
  // spawnSync below (a hung/slow `pulumi` CLI blocks the caller indefinitely).
  // Out of scope here — this call isn't implicated in the observed CI flake
  // (listCredentials only calls isConfigured) — but worth applying the same
  // `timeout:` fix if this pattern recurs.
  //
  // Uses node:child_process.spawnSync (not Bun.spawnSync) because
  // bun-types@1.2.12's Bun.spawnSync overloads hardcode stdin to the literal
  // "ignore" on both signatures (missing the generic `In` parameter `spawn()`
  // correctly declares) — there is no cast-free way to pass a real stdin
  // value to it in this bun-types version, and the custom
  // `no-excessive-as-unknown` ESLint rule (correctly) flags a cast-based
  // workaround as risky. node:child_process.spawnSync's `input` option is
  // properly typed for exactly this (buffer piped to the child's stdin,
  // fully synchronous — identical semantics) and is already used elsewhere
  // in this codebase (see src/mcp/daemon-state.ts's execSync usage). See
  // mt#3088 spec for the full diagnosis.
  const proc = write(
    ["-C", infraDir, "config", "set", "--secret", TELEGRAM_PULUMI_SECRET_KEY],
    Buffer.from(`${token}\n`)
  );
  if (proc.status !== 0) {
    // What `pulumi` printed is not repeated: it was handed the token.
    throw new Error(`pulumi config set failed: ${pulumiFailure(proc)}`);
  }
  return { location: `pulumi stack config (${TELEGRAM_PULUMI_SECRET_KEY})` };
}

export type PulumiConfigRun = (infraDir: string, args: readonly string[]) => Promise<FinishedRun>;

/**
 * `pulumi config ...` for reading, with a deadline. Every read of the principal channel goes through
 * here. It rejects when `pulumi` did not finish in time or could not start.
 */
export const runPulumiConfig: PulumiConfigRun = (infraDir, args) =>
  runBounded(["pulumi", "-C", infraDir, "config", ...args], pulumiEnv(), READ_LIMITS);

/**
 * Read the stored token back from the Pulumi stack config (PR #1672 R1) so
 * recheck/401-invalidation work for this provider-owned credential. The value
 * is captured and returned in-process — never printed.
 *
 * Null = not set. A read that was cut off rejects instead: it says nothing about
 * the value, and the caller must be able to ask again.
 */
export async function readTokenFromPulumi(
  infraDir: string | null,
  run: PulumiConfigRun
): Promise<string | null> {
  if (!infraDir) return null;
  const { exitCode, stdout } = await run(infraDir, ["get", TELEGRAM_PULUMI_SECRET_KEY]);
  return exitCode === 0 ? stdout.trim() || null : null;
}

/** Delete the token from the Pulumi stack config (PR #1672 R1). */
async function removeFromPulumi(): Promise<{ removed: boolean }> {
  const infraDir = resolveInfraDir();
  if (!infraDir) return { removed: false };
  // NOTE (mt#2729): shares the same un-timeout-bounded-subprocess gap as
  // storeTokenInPulumi above — out of scope for this task, follow-up note only.
  const proc = Bun.spawnSync(
    ["pulumi", "-C", infraDir, "config", "rm", TELEGRAM_PULUMI_SECRET_KEY],
    { stdout: "pipe", stderr: "pipe", env: pulumiEnv() }
  );
  return { removed: proc.exitCode === 0 };
}

async function isConfiguredInPulumi(): Promise<boolean> {
  const infraDir = resolveInfraDir();
  if (!infraDir) return false;
  // `pulumi config` LISTS keys without decrypting values (secrets render as
  // [secret]) — presence check only; nothing secret reaches this process.
  //
  // `timeout` (mt#2729): Bun.spawnSync is a genuinely synchronous,
  // thread-blocking call — a caller-side Promise.race/setTimeout wrapper
  // cannot bound it, because the event loop is blocked while it runs. The
  // native `timeout` option (bun-types SpawnOptions.OptionsObject) kills the
  // process after the given ms, which the existing `exitCode !== 0` guard
  // below already treats as "not configured". This is the root-cause fix for
  // the flaky 15s CI timeout in lifecycle.test.ts (this is the only
  // `isConfigured` implementation in the provider registry, and it's the
  // sole real subprocess call `listCredentials` transitively makes).
  //
  // try/catch (PR #2020 R1): Bun.spawnSync can THROW (missing binary,
  // spawn failure, timeout-kill edge) rather than return a non-zero
  // exitCode. `listCredentials`' own `.catch(() => false)` would absorb a
  // rejection from this async function, but a local catch keeps the
  // "unavailable == not configured" contract independent of any caller's
  // error handling (this provider method is also callable directly).
  try {
    const proc = Bun.spawnSync(["pulumi", "-C", infraDir, "config"], {
      stdout: "pipe",
      stderr: "pipe",
      env: pulumiEnv(),
      timeout: 3000, // ms — well under bun test's 15s ceiling; a warm,
      // authenticated local `pulumi config` run takes ~0.5s.
    });
    if (proc.exitCode !== 0) return false;
    return proc.stdout.toString().includes(TELEGRAM_PULUMI_SECRET_KEY.replace(/^secrets:/, ""));
  } catch {
    return false;
  }
}

export const telegramProvider: CredentialProvider = {
  id: "telegram",
  displayName: "Telegram (reviewer alerts)",
  // Display-only: storage is provider-owned (Pulumi), not config.yaml.
  configPath: TELEGRAM_PULUMI_SECRET_KEY,
  acquireUrl: "https://t.me/BotFather",
  scopeGuidance:
    "Create a bot with /newbot in @BotFather and copy its token (no extra scopes needed). " +
    "Then send your new bot one message — chat-id discovery needs it.",
  validate: callGetMe,
  test: callGetUpdatesSummary,
  store: (token) => storeTokenInPulumi(token, resolveInfraDir()),
  read: () => readTokenFromPulumi(resolveInfraDir(), runPulumiConfig),
  remove: removeFromPulumi,
  isConfigured: isConfiguredInPulumi,
  // Deployment-specific provider (mt#2419): only surfaced where this
  // deployment's Pulumi project (the storage target) is resolvable. Users
  // without an infra/ stack never see it. Long-term home: mt#2442.
  isAvailable: () => resolveInfraDir() !== null,
};
