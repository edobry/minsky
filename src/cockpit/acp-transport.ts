/**
 * `AcpTransport` (mt#4936, ADR-047) — the second `DriverTransport`
 * implementation: an Agent Client Protocol (ACP) client speaking JSON-RPC 2.0
 * over stdio to a spawned ACP agent subprocess. Proven first on a non-Claude
 * harness (Codex CLI's `@agentclientprotocol/codex-acp`) and exercised on
 * Claude Code only through its own official ACP adapter
 * (`@agentclientprotocol/claude-agent-acp`) under `auth_mode: "api-key"`.
 *
 * ## The seam this transport enforces
 *
 * mt#2237/mt#2750's load-bearing constraint (restated in ADR-047): drive the
 * genuine Claude binary with the user's OWN credentials, never the Agent SDK
 * with a claude.ai login. `claude-agent-acp` is built on the Agent SDK, so
 * that adapter remains API-only. Codex uses its own local sign-in. Its live
 * authentication status gates both setup and each subsequent prompt.
 *
 * ## Wire protocol
 *
 * Uses `@agentclientprotocol/sdk`'s `ClientSideConnection` (the low-level,
 * still-exported, imperative connection class — NOT the newer
 * `client()`/`connectWith()` builder, whose single-enclosing-callback shape
 * does not fit `DriverTransport`'s multi-call imperative contract: `spawn`,
 * `attach`, `sendUserTurn` and `stop` are four SEPARATE public method calls
 * over a session's life, not one continuation). `ndJsonStream` bridges the
 * spawned child's stdio (Node streams, converted to WHATWG streams via
 * `Writable.toWeb`/`Readable.toWeb`) into the SDK's `Stream` abstraction.
 *
 * ## Session-update classification (mt#4936, SC1)
 *
 * The first producer to classify into `DriverTransportEvent`'s
 * `assistantDelta` / `toolUseStarted` / `toolUseFinished` /
 * `permissionRequested` kinds (`../driver-transport.ts`'s docblock notes
 * `ClaudeStreamJsonTransport` never needed to). ACP's `tool_call_update` can
 * be either a progress update OR a completion; this transport maps EVERY
 * `tool_call_update` to `toolUseFinished` — imprecise for an in-progress
 * update, but the interface exposes no third "tool use progress" kind, and
 * getting the coarse start/finish signal onto the WS stream is what SC1
 * asks for. `plan` / `user_message_chunk` / `agent_thought_chunk` have no
 * matching kind and are forwarded as `raw`, exactly as
 * `ClaudeStreamJsonTransport` forwards everything it does not classify.
 *
 * ## Permission requests become asks (mt#4936, SC2)
 *
 * `session/request_permission` is a genuine JSON-RPC REQUEST the agent
 * blocks on — so the whole create-ask/poll/respond cycle happens INSIDE
 * this transport's `Client.requestPermission` handler, entirely hidden from
 * the supervisor (`../driven-session-host.ts`). See
 * `../../packages/domain/src/ask/acp-permission-request.ts` for the pure
 * draft/classify pair this method drives.
 *
 * @see mt#4936 — this transport
 * @see docs/architecture/adr-047-driver-transport-interface.md
 * @see ./driver-transport.ts — the interface this implements
 * @see ./claude-transport.ts — the sibling this parallels structurally
 */

import { spawn as nodeSpawn } from "child_process";
import { Readable, Writable } from "stream";
import {
  ClientSideConnection,
  ndJsonStream,
  PROTOCOL_VERSION,
  type Client,
  type ContentBlock,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from "@agentclientprotocol/sdk";
import { log } from "@minsky/shared/logger";
import { raceAgainstTimeout } from "@minsky/shared/timeout";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { missingCwdReason, probeSpawnCwd } from "./claude-cwd-preflight";
import { readConfiguredAnthropicApiKey } from "@minsky/domain/credentials/anthropic-api-key";
import { readConfiguredOpenAiApiKey } from "@minsky/domain/credentials/openai-api-key";
import {
  TRANSPORT_ID_ACP,
  HARNESS_KIND_CODEX,
  HARNESS_KIND_CLAUDE_CODE_ACP,
} from "@minsky/domain/storage/schemas/driven-session-defaults";
import { DrizzleAskRepository, type AskRepository } from "@minsky/domain/ask/repository";
import { createCachedSqlDbGetter } from "./db-providers";
import {
  buildAcpPermissionRequestAsk,
  classifyAcpPermissionResponse,
  type AcpPermissionOptionInput,
} from "@minsky/domain/ask/acp-permission-request";
import {
  API_PROVIDER,
  codexAdapterArgs,
  CodexLauncherError,
  codexRuntime,
  MISSING_CODEX_RUNTIME,
  createCodexLauncher,
  resolveInstalledAdapter,
  type PreparedCodexAdapter,
} from "./codex-drive-launch";
import { driveEnvironment } from "./drive-auth";
import { bindCodexHome, codexAuthCheck, type ReadCodexAccount } from "./codex-drive-auth";
import { DriverTransportFailure } from "./driver-transport";
import type {
  DriverTransport,
  DriverTransportEvent,
  DriverTransportResumeOptions,
  DriverTransportSpawnResult,
  DriverTransportStartOptions,
  DrivenInputImage,
  DrivenSessionCostSummary,
  ProcessLike,
  SpawnFn,
} from "./driver-transport";

// ---------------------------------------------------------------------------
// Agent command resolution — which ACP agent binary a harnessKind spawns.
// ---------------------------------------------------------------------------

// Codex setup and each sign-in check are local requests. A reply itself has no limit.
const CODEX_REQUEST_TIMEOUT_MS = 30_000;
/** JSON-RPC codes from the ACP SDK's RequestError. */
const ACP_AUTH_REQUIRED = -32000;
const ACP_REQUEST_CANCELLED = -32800;
const CODEX_START_FAILED = "Cannot start Codex. Check the Cockpit service and retry.";

interface AcpAgentCommand {
  readonly cli?: string;
  readonly command: string;
  readonly args: readonly string[];
  /** Which credential this harness's child process needs, and the env var
   * name(s) it reads it from. */
  readonly credential: "openai" | "anthropic";
}

/**
 * Resolve Codex relative to the installed Minsky package, never from the drive's cwd.
 * Resolve lazily so missing ACP dependencies cannot affect Claude launches.
 */
const DEFAULT_ACP_AGENT_COMMANDS: Readonly<Record<string, AcpAgentCommand>> = {
  get [HARNESS_KIND_CODEX](): AcpAgentCommand {
    const command = codexRuntime();
    const installed = resolveInstalledAdapter();
    return {
      command,
      args: codexAdapterArgs(() => installed?.entry ?? null),
      cli: installed?.cli,
      credential: "openai",
    };
  },
  [HARNESS_KIND_CLAUDE_CODE_ACP]: {
    command: "npx",
    args: ["-y", "@agentclientprotocol/claude-agent-acp"],
    credential: "anthropic",
  },
};

export class UnknownAcpHarnessError extends Error {
  constructor(harnessKind: string) {
    super(
      `AcpTransport: no ACP agent command configured for harnessKind "${harnessKind}". ` +
        `Known: ${Object.keys(DEFAULT_ACP_AGENT_COMMANDS).join(", ")}`
    );
    this.name = "UnknownAcpHarnessError";
  }
}

/** ADR-047 prohibits driving the Claude adapter under a claude.ai subscription. */
export class AcpSubscriptionAuthRefusedError extends Error {
  constructor(harnessKind: string) {
    super(
      `Subscriptions are unsupported for ${harnessKind}. Use the genuine claude-code harness for Claude (ADR-047).`
    );
    this.name = "AcpSubscriptionAuthRefusedError";
  }
}

export class MissingAcpCredentialError extends Error {
  constructor(context: string, provider: "openai" | "anthropic", configKey: string) {
    super(
      `${context}: auth_mode "api-key" requires ${configKey} to be configured — ` +
        `no ${provider} credential found`
    );
    this.name = "MissingAcpCredentialError";
  }
}

// ---------------------------------------------------------------------------
// Per-process connection state
// ---------------------------------------------------------------------------

interface DeferredSessionId {
  readonly promise: Promise<string>;
  resolve(id: string): void;
  reject(err: unknown): void;
}

function deferSessionId(): DeferredSessionId {
  let resolve!: (id: string) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<string>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // mt#4943 SC1 — `sendUserTurn` is the only place that ever installs a REAL
  // handler on this promise, and it only runs on the FIRST turn. A failure
  // before that (a proc error/exit, or a session-setup error) must never
  // surface as a process-level `unhandledRejection` just because nothing had
  // subscribed yet. A promise may carry any number of independent reaction
  // handlers, so attaching this no-op here does not consume the rejection —
  // `sendUserTurn`'s own later `.then`/`.catch` chain still observes it
  // (or, post mt#4943, is skipped entirely once `setupFailure` is recorded —
  // see `failSetup`).
  promise.catch(() => {});
  return { promise, resolve, reject };
}

/** The mutable dispatch cell {@link AcpTransport.buildConnection} installs
 * and {@link AcpTransport.bindEventHandlers} rebinds — see that method's
 * doc comment for why a cell, not a closure swap. */
interface HandlerCell {
  requestPermission: Client["requestPermission"];
  sessionUpdate: Client["sessionUpdate"];
}

interface AcpProcState {
  readonly connection: ClientSideConnection;
  readonly verifyAuth?: (connection: ClientSideConnection) => Promise<void>;
  readonly harnessKind: string;
  readonly cwd: string;
  readonly taskId: string | null;
  /** `null` on a fresh spawn until `session/new` resolves; pre-populated on
   * a resume. */
  sessionId: string | null;
  readonly sessionIdDeferred: DeferredSessionId;
  /** `true` for `spawnResume` — tells the init routine to call
   * `resumeSession` instead of `newSession`. */
  readonly isResume: boolean;
  turnIndex: number;
  attached: boolean;
  /** Set once by `stop()` (mt#4936 PR #3596 R1) — makes `stop()` idempotent
   * (a second call is a no-op) and refuses any `sendUserTurn` after close
   * rather than sending `session/prompt` on a session the agent has already
   * been told to release. */
  closed: boolean;
  /**
   * Set once by whichever of {@link AcpTransport.failSetup}'s call sites
   * fires first (mt#4943 SC1) — the RECORDED transport-constructed failure
   * for this process. `sendUserTurn` consults this to refuse a turn without
   * ever touching the (already-rejected) `sessionIdDeferred` promise again,
   * and `attach`'s `connection.closed` watcher consults it to avoid
   * reporting a SECOND `processError` for a failure already reported
   * through `processError`/`processExited`.
   */
  setupFailure: DriverTransportFailure | null;
  /**
   * The pending grace-window timer armed by the `connection.closed` watcher
   * (mt#4943 PR #3612 R1) — non-null only while waiting to see whether
   * `exit`/`error` arrives before `closedGraceMs` elapses. Cleared (and
   * nulled) by the `exit`/`error` handlers and by `stop()`/teardown so a
   * stray timer can never fire after the process is already accounted for.
   */
  closedGraceTimer: ReturnType<typeof setTimeout> | null;
  exited?: boolean;
  terminationTimer?: ReturnType<typeof setTimeout>;
}

// ---------------------------------------------------------------------------
// Production defaults for the two seams a real spawn needs beyond SpawnFn
// ---------------------------------------------------------------------------

type SpawnAgent = (...args: [...Parameters<SpawnFn>, cli?: string]) => ProcessLike;
export const spawnAcpAgent: SpawnAgent = (command, args, opts, cli) => {
  const api = Boolean(opts.env?.OPENAI_API_KEY);
  if (api && !cli) throw new Error("Missing verified Codex CLI");
  const launcher = cli ? createCodexLauncher(command, args, cli, api) : null;
  try {
    const child = nodeSpawn(command, args, {
      cwd: opts.cwd,
      env: launcher ? { ...opts.env, ...launcher.env } : opts.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    // The adapter can restart the app server. Retain its executable until the adapter closes.
    if (launcher) {
      child.once("close", launcher.close);
      child.once("error", launcher.close);
    }
    // eslint-disable-next-line custom/no-excessive-as-unknown -- ChildProcess -> ProcessLike structural narrowing, mirrors claude-transport.ts.
    return child as unknown as ProcessLike;
  } catch (error) {
    launcher?.close();
    throw error;
  }
};

export interface AcpTransportOptions {
  codexAdapter?: PreparedCodexAdapter;
  readCodexAccount?: ReadCodexAccount;
  /** Override the spawn function (test seam — REQUIRED for tests, mirrors
   * ClaudeStreamJsonTransport's identical constraint: spawning the real
   * command could start a real provider process). */
  spawnFn?: SpawnFn;
  /** Override the per-harness agent command table (test seam — points at a
   * fake script instead of the provider adapter). */
  agentCommands?: Readonly<Record<string, AcpAgentCommand>>;
  /** Override how the configured OpenAI key is read (test seam). */
  getOpenAiApiKey?: () => string | null;
  /** Override how the configured Anthropic key is read (test seam). */
  getAnthropicApiKey?: () => string | null;
  /**
   * Construct the `AskRepository` a permission request creates its ask
   * through. Lazy (called once per permission request, not per transport
   * instance) so DB-handle resolution is deferred until genuinely needed.
   * Defaults to {@link defaultCreateAskRepository} (a real, DB-backed
   * repository) — test seam: `acp-transport.test.ts` always injects a fake
   * here rather than exercising the default. A `null` return (store
   * unreachable) refuses the permission request with `{ outcome: "cancelled"
   * }` and a logged error — fail closed, never silently approve.
   */
  createAskRepository?: () => Promise<AskRepository | null>;
  /** Stable per-process identity for the `requestor` field on a created ask
   * (ADR-006 AgentId format). Defaults to a fixed cockpit-daemon identity. */
  requestorAgentId?: string;
  /**
   * How long, after the ACP `connection.closed` promise resolves, to wait
   * for the child's OWN `exit`/`error` event before concluding the
   * connection died with no such event ever coming (mt#4943 PR #3612 R1,
   * test seam). A dying child closes its stdout — ending the SDK's receive
   * loop and resolving `closed` — before Node fires the `ChildProcess`
   * `exit` event, so without this grace window the `closed` watcher would
   * routinely win the race and report a `processError` moments before the
   * more specific, exit-code-carrying `processExited` arrives: two terminal
   * events for one process death. Defaults to 500ms.
   */
  closedGraceMs?: number;
}

const DEFAULT_REQUESTOR_AGENT_ID = "minsky.cockpit:proc:acp-transport";

/** Default {@link AcpTransportOptions.closedGraceMs} — see that option's doc comment. */
const DEFAULT_CLOSED_GRACE_MS = 500;

/**
 * Lazy, cached SQL handle for the production `createAskRepository` default —
 * module-scoped (not per-instance) so every `AcpTransport` the daemon
 * constructs shares one connection-resolution cache, matching
 * `conversation-presence.ts`'s `getPresenceDb` pattern exactly.
 * `cacheNegative: false`: a failed probe is retried on the next permission
 * request rather than latched, since a permission request is rare enough
 * that "wait for the DB to come back" beats "permanently refuse every ask
 * for this daemon's lifetime because it happened to poll during an outage."
 *
 * SAFETY: `createCachedSqlDbGetter` with no `getProvider` override is the
 * PRODUCTION resolution path, which THROWS `TestEnvironmentDbAccessError`
 * under `NODE_ENV=test` with no explicit opt-in (`db-providers.ts`) — so a
 * test that accidentally exercises this default (rather than injecting its
 * own `createAskRepository`, as `acp-transport.test.ts` always does) fails
 * loudly instead of silently reaching a real Postgres connection.
 */
const getAcpAskDb = createCachedSqlDbGetter({ cacheNegative: false });

async function defaultCreateAskRepository(): Promise<AskRepository | null> {
  const db = await getAcpAskDb();
  return db ? new DrizzleAskRepository(db) : null;
}

export class AcpTransport implements DriverTransport {
  readonly id = TRANSPORT_ID_ACP;
  private readonly readCodexAccount?: ReadCodexAccount;
  private readonly spawnFn: SpawnAgent;
  private readonly codexAdapter?: PreparedCodexAdapter;
  private readonly agentCommands: Readonly<Record<string, AcpAgentCommand>>;
  private readonly getOpenAiApiKey: () => string | null;
  private readonly getAnthropicApiKey: () => string | null;
  private readonly createAskRepository: () => Promise<AskRepository | null>;
  private readonly requestorAgentId: string;
  private readonly closedGraceMs: number;
  private readonly procState = new WeakMap<ProcessLike, AcpProcState>();

  constructor(opts: AcpTransportOptions = {}) {
    this.readCodexAccount = opts.readCodexAccount;
    this.spawnFn = opts.spawnFn ?? spawnAcpAgent;
    this.codexAdapter = opts.codexAdapter;
    this.agentCommands = opts.agentCommands ?? DEFAULT_ACP_AGENT_COMMANDS;
    this.getOpenAiApiKey = opts.getOpenAiApiKey ?? readConfiguredOpenAiApiKey;
    this.getAnthropicApiKey = opts.getAnthropicApiKey ?? readConfiguredAnthropicApiKey;
    this.createAskRepository = opts.createAskRepository ?? defaultCreateAskRepository;
    this.requestorAgentId = opts.requestorAgentId ?? DEFAULT_REQUESTOR_AGENT_ID;
    this.closedGraceMs = opts.closedGraceMs ?? DEFAULT_CLOSED_GRACE_MS;
  }

  // -------------------------------------------------------------------------
  // spawn / spawnResume
  // -------------------------------------------------------------------------

  private resolveAgentCommand(harnessKindRaw: string | undefined): AcpAgentCommand {
    const harnessKind = harnessKindRaw ?? HARNESS_KIND_CODEX;
    const entry = this.agentCommands[harnessKind];
    if (!Object.hasOwn(this.agentCommands, harnessKind) || !entry)
      throw new UnknownAcpHarnessError(harnessKind);
    return entry;
  }

  private resolveEnvForCredential(
    credential: "openai" | "anthropic",
    baseEnv: NodeJS.ProcessEnv | undefined,
    context: string
  ): NodeJS.ProcessEnv {
    if (credential === "openai") {
      const key = this.getOpenAiApiKey();
      if (!key) {
        throw new MissingAcpCredentialError(context, "openai", "ai.providers.openai.apiKey");
      }
      // Only the process-local OpenAI provider consumes this key. No account/login call.
      return { ...(baseEnv ?? process.env), OPENAI_API_KEY: key };
    }
    const key = this.getAnthropicApiKey();
    if (!key) {
      throw new MissingAcpCredentialError(context, "anthropic", "ai.providers.anthropic.apiKey");
    }
    return { ...(baseEnv ?? process.env), ANTHROPIC_API_KEY: key };
  }

  spawn(opts: DriverTransportStartOptions): DriverTransportSpawnResult {
    return this.doSpawn(opts, { isResume: false, sessionId: null, taskId: opts.taskId ?? null });
  }

  spawnResume(opts: DriverTransportResumeOptions): DriverTransportSpawnResult {
    return this.doSpawn(opts, {
      isResume: true,
      sessionId: opts.harnessSessionId,
      taskId: opts.taskId ?? null,
    });
  }

  private doSpawn(
    opts: DriverTransportStartOptions,
    resume: { isResume: boolean; sessionId: string | null; taskId: string | null }
  ): DriverTransportSpawnResult {
    const harnessKind = opts.harnessKind ?? HARNESS_KIND_CODEX;

    // The seam (mt#2237/mt#2750, ADR-047): refused BEFORE any spawn attempt,
    // same "refuse before announcing anything" discipline as
    // ClaudeStreamJsonTransport's api-key resolution.
    const mode = opts.authMode ?? "subscription";
    if (mode !== "api-key" && (harnessKind !== HARNESS_KIND_CODEX || mode !== "subscription")) {
      throw new AcpSubscriptionAuthRefusedError(harnessKind);
    }

    if (probeSpawnCwd(opts.cwd) === "missing") {
      const reason = missingCwdReason(opts.cwd);
      log.error(`[acp-transport] not spawning ${harnessKind} — ${reason}`);
      return { ok: false, reason };
    }

    const prepared = harnessKind === HARNESS_KIND_CODEX ? this.codexAdapter : undefined;
    if (prepared && "reason" in prepared) return { ok: false, reason: prepared.reason };
    let agentCommand: AcpAgentCommand;
    try {
      agentCommand = prepared
        ? {
            command: prepared.runtime,
            args: codexAdapterArgs(() => prepared.entry),
            cli: prepared.cli,
            credential: "openai",
          }
        : { ...this.resolveAgentCommand(harnessKind) };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      log.error(`[acp-transport] ${reason}`);
      return { ok: false, reason };
    }

    // Resolve (and, on a missing credential, THROW) before spawning anything
    // — mirrors ClaudeStreamJsonTransport's identical ordering and rationale
    // (a credential-posture failure must not be preceded by a spawn attempt).
    const context = resume.isResume ? `resume ${resume.sessionId}` : "start";
    const base = driveEnvironment(opts.env);
    delete base.CLAUDE_CODE_OAUTH_TOKEN;
    if (harnessKind === HARNESS_KIND_CODEX && !bindCodexHome(base))
      return {
        ok: false,
        reason:
          "Check the Cockpit service CODEX_HOME. Use an absolute directory without parent traversal or a symlink at the root, then retry.",
      };
    let env: NodeJS.ProcessEnv;
    try {
      env =
        mode === "api-key"
          ? this.resolveEnvForCredential(agentCommand.credential, base, context)
          : base;
    } catch (err) {
      // A start checks the key before it allocates a workspace. A resume has no earlier check.
      if (
        harnessKind === HARNESS_KIND_CODEX &&
        resume.isResume &&
        err instanceof MissingAcpCredentialError
      )
        return { ok: false, reason: err.message };
      throw err;
    }
    if (harnessKind === HARNESS_KIND_CODEX) {
      delete env.BUN_OPTIONS;
      delete env.NODE_OPTIONS;
      env.CODEX_CONFIG = JSON.stringify(
        mode === "subscription"
          ? { model_provider: "openai", forced_login_method: "chatgpt" }
          : { model_provider: API_PROVIDER }
      );
    }

    log.info(
      `[acp-transport] spawning ${agentCommand.command} ${agentCommand.args.join(" ")} ` +
        `(harnessKind=${harnessKind}, cwd=${opts.cwd}, resume=${resume.isResume})`
    );

    const verifyAuth =
      harnessKind === HARNESS_KIND_CODEX
        ? codexAuthCheck(mode, resume.sessionId, env, this.readCodexAccount)
        : undefined;
    let proc: ProcessLike;
    try {
      proc = this.spawnFn(
        agentCommand.command,
        [...agentCommand.args],
        { cwd: opts.cwd, env },
        agentCommand.cli
      );
    } catch (err) {
      if (harnessKind !== HARNESS_KIND_CODEX) throw err;
      if (err instanceof CodexLauncherError) return { ok: false, reason: err.message };
      const missing = err instanceof Error && "code" in err && err.code === "ENOENT";
      // Other spawn errors can carry private paths. Return only the fixed text.
      return { ok: false, reason: missing ? MISSING_CODEX_RUNTIME : CODEX_START_FAILED };
    }

    // Keep the verified package tree alive for app-server restarts. A failed
    // launch before this point is cleaned up by the preparing caller.
    const release = prepared?.retain?.();
    if (release) {
      proc.on("exit", release);
      proc.on("error", release);
    }
    const sessionIdDeferred = deferSessionId();
    // A persisted id alone does not authorize sending a turn before resume completes.

    this.procState.set(proc, {
      connection: this.buildConnection(proc),
      verifyAuth,
      harnessKind,
      cwd: opts.cwd,
      taskId: resume.taskId,
      sessionId: resume.isResume ? resume.sessionId : null,
      sessionIdDeferred,
      isResume: resume.isResume,
      turnIndex: 0,
      attached: false,
      closed: false,
      setupFailure: null,
      closedGraceTimer: null,
    });

    return { ok: true, proc, argv: [agentCommand.command, ...agentCommand.args] };
  }

  /**
   * Build the `ClientSideConnection`. The `Client` implementation handed to
   * it indirects through a mutable "handler cell" stored in
   * {@link handlerCells} rather than closing over fixed functions: the SDK
   * resolves `toClient(agent)` exactly ONCE, at construction, and dispatches
   * to the returned object's methods by reference thereafter — so a cell
   * whose OWN methods are reassigned in place (by `attach()`, once the real
   * `onEvent` + ask machinery exist) is what lets `attach()` rebind behavior
   * on a connection that already exists. Replacing the `client` object
   * itself would not work; the connection only ever calls the ORIGINAL
   * object's methods.
   */
  private buildConnection(proc: ProcessLike): ClientSideConnection {
    const stream = ndJsonStream(
      // eslint-disable-next-line custom/no-excessive-as-unknown -- NodeJS.WritableStream/ReadableStream -> real stream.Writable/Readable for Writable.toWeb/Readable.toWeb; both a real ChildProcess pipe and a test PassThrough double satisfy this at runtime (mirrors claude-transport.ts's ProcessLike casts)
      Writable.toWeb(proc.stdin as unknown as Writable) as WritableStream<Uint8Array>,
      // eslint-disable-next-line custom/no-excessive-as-unknown -- see above
      Readable.toWeb(proc.stdout as unknown as Readable) as ReadableStream<Uint8Array>
    );
    const cell: HandlerCell = {
      requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
      sessionUpdate: async () => {
        /* rebound by attach() */
      },
    };
    this.handlerCells.set(proc, cell);
    const client: Client = {
      requestPermission: (params) => cell.requestPermission(params),
      sessionUpdate: (params) => cell.sessionUpdate(params),
    };
    return new ClientSideConnection(() => client, stream);
  }

  // -------------------------------------------------------------------------
  // attach — wire the connection: run initialize + new/resume session, pump
  // session/update notifications into onEvent, handle permission requests.
  // -------------------------------------------------------------------------

  async readyForReplay(proc: ProcessLike): Promise<boolean> {
    const state = this.procState.get(proc);
    if (!state) return false;
    try {
      await state.sessionIdDeferred.promise;
      return !state.closed && !state.setupFailure;
    } catch {
      // intentional-swallow: the setup failure already reaches the socket through processError.
      return false;
    }
  }

  attach(proc: ProcessLike, _cwd: string, onEvent: (event: DriverTransportEvent) => void): void {
    const state = this.procState.get(proc);
    if (!state) {
      log.error("[acp-transport] attach() called on an unknown process — dropping");
      return;
    }
    state.attached = true;

    // `sendUserTurn`'s eventual `turnResult` (once its fire-and-forget
    // `prompt()` promise resolves, well after this call returns) reaches
    // `onEvent` through this sink rather than a captured closure — see
    // `emitFromProc`'s doc comment.
    this.eventSinks.set(proc, onEvent);

    // Rebind the connection's Client handlers (installed as placeholders by
    // `buildConnection`, during `spawn`/`spawnResume`) to the real
    // onEvent-backed implementations — see `bindEventHandlers`'s doc
    // comment for why this is a cell mutation, not a client replacement.
    this.bindEventHandlers(state, proc, onEvent);

    proc.on("error", (err: Error) => {
      this.clearClosedGraceTimer(state);
      const isEnoent = (err as NodeJS.ErrnoException).code === "ENOENT";
      const crashError =
        state.harnessKind === HARNESS_KIND_CODEX
          ? isEnoent
            ? MISSING_CODEX_RUNTIME
            : CODEX_START_FAILED
          : isEnoent
            ? `Failed to start ACP agent (${state.harnessKind}): not found — is it on PATH? (${err.message})`
            : `Failed to start ACP agent (${state.harnessKind}): ${err.message}`;
      onEvent({ kind: "processError", crashError });
      this.failSetup(state, proc, crashError, err);
    });

    proc.on("exit", (code, signal) => {
      state.exited = true;
      if (state.terminationTimer !== undefined) clearTimeout(state.terminationTimer);
      this.clearClosedGraceTimer(state);
      const crashErrorBase = `ACP agent (${state.harnessKind}) exited with code=${
        code ?? "null"
      } signal=${signal ?? "null"}`;
      onEvent({ kind: "processExited", code, signal, crashErrorBase });
      this.failSetup(state, proc, crashErrorBase);
    });

    // mt#4943 SC1/PR #3612 R1 — a connection can close (its underlying
    // stream ending) without EITHER of the two process-level listeners
    // above ever firing (see this module's `## Does NOT cover` sibling in
    // the mt#4943 spec for the one theoretical `ndJsonStream` race this
    // guards against). `closed` is documented by the SDK as a promise that
    // only ever RESOLVES, never rejects (see the module docblock's `## Wire
    // protocol` section) — the `.catch` below is defensive only, in case a
    // future SDK version disagrees with its own current contract.
    //
    // A dying child closes its stdout (ending the SDK's receive loop and
    // resolving `closed`) BEFORE Node fires the `exit` event — so reporting
    // immediately on `closed` would routinely race ahead of the more
    // specific, exit-code-carrying `processExited` and produce TWO terminal
    // events for one process death (PR #3612 R1). Arm a `closedGraceMs`
    // timer instead: if `exit`/`error`/`stop()` arrives first, it clears the
    // timer and this watcher never fires at all; only if the window elapses
    // with neither having arrived do we conclude the connection died with no
    // process-level signal and report it ourselves.
    state.connection.closed
      .then(() => {
        if (state.setupFailure || state.closed) return;
        const timer = setTimeout(() => {
          state.closedGraceTimer = null;
          if (state.setupFailure || state.closed) return;
          const crashError = `ACP connection closed unexpectedly (${state.harnessKind})`;
          onEvent({ kind: "processError", crashError });
          this.failSetup(state, proc, crashError);
        }, this.closedGraceMs);
        timer.unref?.();
        state.closedGraceTimer = timer;
      })
      .catch(() => {
        // Defensive only — see comment above.
      });

    void this.runSetup(state, proc, onEvent);
  }

  /** Codex must answer its setup requests in time. A resume holds the cross-process lock. */
  private async runSetup(
    state: AcpProcState,
    proc: ProcessLike,
    onEvent: (event: DriverTransportEvent) => void
  ): Promise<void> {
    const setup = this.runInitAndSession(state, proc, onEvent);
    if (state.harnessKind !== HARNESS_KIND_CODEX) return setup;
    const { timedOut } = await raceAgainstTimeout(setup, CODEX_REQUEST_TIMEOUT_MS);
    if (!timedOut) return;
    this.abortSetup(
      state,
      proc,
      `Codex ${state.isResume ? "resume" : "setup"} timed out. Check the service and sign-in, then retry.`
    );
  }

  /** Whether the connection closed and we are still waiting for an exit or error. */
  isCloseGracePending(proc: ProcessLike): boolean {
    return this.procState.get(proc)?.closedGraceTimer != null;
  }

  /** Clears (and nulls) {@link AcpProcState.closedGraceTimer} — see that
   * field's doc comment. Idempotent: a no-op when no timer is armed. */
  private clearClosedGraceTimer(state: AcpProcState): void {
    if (state.closedGraceTimer === null) return;
    clearTimeout(state.closedGraceTimer);
    state.closedGraceTimer = null;
  }

  /**
   * Record (idempotently) the first transport-constructed failure for this
   * process and reject {@link AcpProcState.sessionIdDeferred} with it — a
   * no-op if the deferred already settled (mt#4943 SC1). The deferred's own
   * `.catch(() => {})`, attached at creation by {@link deferSessionId}, is
   * what actually keeps this rejection from ever reaching the process as an
   * `unhandledRejection`; this method's job is only to CONSTRUCT the typed
   * failure once and make it observable to `sendUserTurn` and the `closed`
   * watcher above, so a failure recorded from one site (say, `proc.on("exit")`)
   * is not overwritten by a later, less-specific one (say, `closed`).
   */
  private failSetup(
    state: AcpProcState,
    proc: ProcessLike,
    message: string,
    cause?: unknown
  ): DriverTransportFailure {
    const failure =
      state.setupFailure ??
      new DriverTransportFailure(message, { harnessKind: state.harnessKind, pid: proc.pid, cause });
    state.setupFailure = failure;
    state.sessionIdDeferred.reject(failure);
    return failure;
  }

  /** Populated by {@link buildConnection} (during `spawn`/`spawnResume`,
   * always before `attach`); rebound in place by {@link bindEventHandlers}. */
  private handlerCells = new WeakMap<ProcessLike, HandlerCell>();

  private bindEventHandlers(
    state: AcpProcState,
    proc: ProcessLike,
    onEvent: (event: DriverTransportEvent) => void
  ): void {
    const cell = this.handlerCells.get(proc);
    if (!cell) {
      // Would mean attach() ran without a prior spawn()/spawnResume() for
      // this proc — not reachable via the supervisor's own call ordering
      // (spawn/spawnResume always installs the cell before attach can run),
      // but failing loudly here is cheap insurance against a future
      // refactor silently reordering the two, which would otherwise present
      // as "permission requests go nowhere" with no error anywhere.
      log.error(
        `[acp-transport] attach() found no handler cell for ${state.harnessKind} — ` +
          "spawn()/spawnResume() must run first; permission requests will be refused"
      );
      return;
    }
    cell.requestPermission = (params) => this.handlePermissionRequest(state, params, onEvent);
    cell.sessionUpdate = async (params) => {
      onEvent(classifySessionUpdate(params));
    };
  }

  private async handlePermissionRequest(
    state: AcpProcState,
    params: RequestPermissionRequest,
    onEvent: (event: DriverTransportEvent) => void
  ): Promise<RequestPermissionResponse> {
    const options: AcpPermissionOptionInput[] = params.options.map((o) => ({
      optionId: o.optionId,
      name: o.name,
      kind: o.kind,
    }));
    const toolTitle = params.toolCall.title ?? params.toolCall.toolCallId;

    // SC1 — the first producer to classify into `permissionRequested`.
    // Emitted BEFORE ask creation/polling so an observer sees the request
    // arrive even if ask creation itself fails or is refused below (the
    // WS/persistence pipeline forwards `raw` regardless of what happens
    // next, mirroring every other event kind's "always append" contract —
    // see `handleTransportEvent`'s doc comment in ../driven-session-host.ts).
    onEvent({
      kind: "permissionRequested",
      raw: {
        type: "minsky_acp_permission_requested",
        toolCallId: params.toolCall.toolCallId,
        toolTitle,
        options,
      },
    });

    let repo: AskRepository | null;
    try {
      repo = await this.createAskRepository();
    } catch (err) {
      log.error("[acp-transport] failed to resolve ask repository", {
        error: getLoggableErrorSummary(err),
      });
      return { outcome: { outcome: "cancelled" } };
    }
    if (!repo) {
      log.error("[acp-transport] ask store unavailable — refusing permission request closed");
      return { outcome: { outcome: "cancelled" } };
    }

    const draft = buildAcpPermissionRequestAsk({
      harnessKind: state.harnessKind,
      toolCallId: params.toolCall.toolCallId,
      toolTitle,
      options,
      ...(state.taskId ? { parentTaskId: state.taskId } : {}),
    });

    const ask = await repo.create({
      kind: draft.kind,
      classifierVersion: "v1",
      requestor: this.requestorAgentId,
      title: draft.title,
      question: draft.question,
      options: draft.options,
      metadata: draft.metadata,
      ...(draft.parentTaskId ? { parentTaskId: draft.parentTaskId } : {}),
    });

    log.info(
      `[acp-transport] permission ask created for "${toolTitle}" — askId=${ask.id} ` +
        `harnessKind=${state.harnessKind}`
    );

    const resolved = await this.pollAskUntilResolved(repo, ask.id);
    if (resolved.status === "selected") {
      return { outcome: { outcome: "selected", optionId: resolved.optionId } };
    }
    return { outcome: { outcome: "cancelled" } };
  }

  /** Poll cadence for a suspended ask — deliberately short: a permission
   * request blocks the agent's whole turn, so the operator-visible latency
   * this adds on top of their own response time should be small. */
  private static readonly ASK_POLL_INTERVAL_MS = 2000;
  private static readonly ASK_POLL_TIMEOUT_MS = 30 * 60 * 1000;

  private async pollAskUntilResolved(
    repo: AskRepository,
    askId: string
  ): Promise<ReturnType<typeof classifyAcpPermissionResponse>> {
    const deadline = Date.now() + AcpTransport.ASK_POLL_TIMEOUT_MS;
    for (;;) {
      const ask = await repo.getById(askId);
      if (!ask) {
        log.error(`[acp-transport] permission ask ${askId} vanished while polling`);
        return { status: "cancelled" };
      }
      const classified = classifyAcpPermissionResponse(ask);
      if (classified.status !== "pending") return classified;
      if (Date.now() > deadline) {
        log.warn(`[acp-transport] permission ask ${askId} timed out after 30 minutes`);
        return { status: "cancelled" };
      }
      await new Promise((r) => setTimeout(r, AcpTransport.ASK_POLL_INTERVAL_MS));
    }
  }

  private abortSetup(state: AcpProcState, proc: ProcessLike, crashError: string): void {
    if (state.closed || state.setupFailure) return;
    this.clearClosedGraceTimer(state);
    this.failSetup(state, proc, crashError);
    this.emitFromProc(proc, { kind: "processError", crashError });
    // Never send protocol messages for an id which may belong to another account.
    state.closed = true;
    proc.stdin.end();
    proc.kill("SIGTERM");
  }

  private async checkAuth(
    state: AcpProcState,
    proc: ProcessLike,
    onRefused?: (reason: string) => void
  ): Promise<boolean> {
    if (state.closed || state.setupFailure) return false;
    try {
      if (state.verifyAuth) {
        const checked = await raceAgainstTimeout(
          state.verifyAuth(state.connection),
          CODEX_REQUEST_TIMEOUT_MS
        );
        if (checked.timedOut)
          throw new Error("Codex did not answer the sign-in check. Check the service, then retry.");
      }
      return !state.closed && !state.setupFailure;
    } catch (error) {
      if (state.closed || state.setupFailure) return false;
      const crashError = error instanceof Error ? error.message : "Drive authentication failed";
      onRefused?.(crashError);
      this.abortSetup(state, proc, crashError);
      return false;
    }
  }

  private async runInitAndSession(
    state: AcpProcState,
    proc: ProcessLike,
    onEvent: (event: DriverTransportEvent) => void
  ): Promise<void> {
    let resuming = false;
    try {
      await state.connection.initialize({
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
      });

      if (!(await this.checkAuth(state, proc))) return;
      if (state.isResume && state.sessionId) {
        resuming = true;
        await state.connection.resumeSession({
          sessionId: state.sessionId,
          cwd: state.cwd,
          mcpServers: [],
        });
        if (state.closed || state.setupFailure) return;
        // The view needs the conversation's id on a resume as much as on a start.
        onEvent({
          kind: "raw",
          raw: { type: "minsky_acp_session_resumed", sessionId: state.sessionId },
        });
        state.sessionIdDeferred.resolve(state.sessionId);
      } else {
        const result = await state.connection.newSession({ cwd: state.cwd, mcpServers: [] });
        // A late answer must not open a drive that was already ended.
        if (state.closed || state.setupFailure) return;
        state.sessionId = result.sessionId;
        state.sessionIdDeferred.resolve(result.sessionId);
        onEvent({
          kind: "harnessSessionDiscovered",
          harnessSessionId: result.sessionId,
          raw: { type: "minsky_acp_session_new", sessionId: result.sessionId },
        });
      }
    } catch (err) {
      if (state.harnessKind === HARNESS_KIND_CODEX) {
        // A provider diagnostic can include paths and credentials.
        this.abortSetup(
          state,
          proc,
          state.connection.signal.aborted
            ? "Codex connection closed during setup. Check the Cockpit service and retry."
            : resuming
              ? "Codex could not resume the saved conversation. Check the original account and local history, then retry."
              : "Codex setup failed. Check that codex-acp is available, verify the selected account and retry."
        );
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      log.error(`[acp-transport] initialize/session setup failed: ${message}`);
      const crashError = `ACP session setup failed: ${message}`;
      onEvent({ kind: "processError", crashError });
      this.failSetup(state, proc, crashError, err);
    }
  }

  // -------------------------------------------------------------------------
  // sendUserTurn / stop / isAlive
  // -------------------------------------------------------------------------

  sendUserTurn(proc: ProcessLike, text: string, images: readonly DrivenInputImage[] = []): boolean {
    const state = this.procState.get(proc);
    if (!state) return false;
    // mt#4936 PR #3596 R1 — never send session/prompt on a session already
    // told to close; the agent may have freed its resources.
    if (state.closed) return false;
    // mt#4943 SC1 — a failure recorded before this turn (proc error/exit, or
    // a session-setup error) means `sessionIdDeferred` is already rejected;
    // report it here, through the normal onEvent/log path, rather than
    // touching that promise again.
    if (state.setupFailure) {
      log.error(
        `[acp-transport] sendUserTurn refused — transport already failed: ${getLoggableErrorSummary(
          state.setupFailure
        )}`
      );
      return false;
    }

    const prompt: ContentBlock[] = [];
    if (text.length > 0) prompt.push({ type: "text", text });
    for (const image of images) {
      prompt.push({ type: "image", data: image.base64, mimeType: image.mediaType });
    }
    if (prompt.length === 0) return false;

    // Fire-and-forget: `prompt()` resolves only once the WHOLE turn
    // completes (per the SDK's own doc comment on `ClientSideConnection
    // .prompt`), so awaiting it here would block `sendUserTurn`'s
    // synchronous contract for the entire turn. The eventual resolution is
    // reported as a `turnResult` event instead — see below. This is a
    // deliberate, documented divergence from `ClaudeStreamJsonTransport
    // .sendUserTurn`, whose synchronous `proc.stdin.write` has no such
    // multi-second round trip to hide.
    void state.sessionIdDeferred.promise
      .then(async (sessionId) => {
        // A refused check ends the process. End this unsent turn first, so the record does not
        // count it as work that the crash interrupted.
        const refused = (reason: string) => this.endTurn(state, proc, "error", reason);
        if (!(await this.checkAuth(state, proc, refused))) return;
        const response = await state.connection.prompt({ sessionId, prompt });
        this.endTurn(state, proc, response.stopReason);
      })
      .catch((err) => this.failTurn(state, proc, err));
    return true;
  }

  /** Every prompt ends with exactly one of these, unless its process ends first. */
  private endTurn(state: AcpProcState, proc: ProcessLike, stopReason: string, error?: string) {
    const summary: DrivenSessionCostSummary = {
      turnIndex: state.turnIndex,
      subtype: stopReason,
      isError: stopReason === "refusal" || stopReason === "error",
      totalCostUsd: null,
      durationMs: null,
      durationApiMs: null,
      numTurns: null,
      usage: null,
      modelUsage: null,
      observedAt: new Date().toISOString(),
    };
    state.turnIndex += 1;
    this.emitFromProc(proc, {
      kind: "turnResult",
      summary,
      raw: { type: "minsky_acp_prompt_result", stopReason, ...(error ? { error } : {}) },
    });
  }

  private failTurn(state: AcpProcState, proc: ProcessLike, err: unknown): void {
    // The process or setup failure has its own event, which ends every open turn.
    if (state.setupFailure || state.closed || state.connection.signal.aborted) return;
    const code = err instanceof Error && "code" in err ? err.code : undefined;
    if (code === ACP_REQUEST_CANCELLED) {
      this.endTurn(state, proc, "cancelled");
      return;
    }
    const codex = state.harnessKind === HARNESS_KIND_CODEX;
    // Codex puts provider text in the error, which can include paths and account details.
    log.error(
      `[acp-transport] prompt failed (${state.harnessKind}): ${
        codex ? `code ${String(code)}` : getLoggableErrorSummary(err)
      }`
    );
    const agent = codex ? "Codex" : "The agent";
    this.endTurn(
      state,
      proc,
      "error",
      code === ACP_AUTH_REQUIRED
        ? `${agent} asks for a new sign-in. Check its login status, then send the message again.`
        : `${agent} could not finish this reply. Check the sign-in and the remaining usage, then send the message again.`
    );
  }

  /** `turnResult` (and any other post-attach event) is emitted from inside a
   * promise chain, well after `attach()`'s own `onEvent` closure went out of
   * this method's local scope — so it is captured on the state cell instead
   * (mirrors storing `onEvent` on `attach()`'s closure by keeping a
   * reference on `AcpProcState` rather than threading it through every
   * later call). */
  private eventSinks = new WeakMap<ProcessLike, (event: DriverTransportEvent) => void>();

  private emitFromProc(proc: ProcessLike, event: DriverTransportEvent): void {
    const sink = this.eventSinks.get(proc);
    if (sink) sink(event);
  }

  /**
   * Graceful stop (mt#4936 PR #3596 R1): `session/cancel` for any in-flight
   * turn, THEN `session/close` to release the agent's session resources,
   * THEN end stdin and fall back to SIGTERM after `graceMs` — same shape and
   * deadline as `ClaudeStreamJsonTransport.stop`, with the two ACP-specific
   * RPCs inserted ahead of it. Idempotent: a second call on an already-closed
   * state is a no-op, matching `ClaudeStreamJsonTransport.stop`'s own
   * best-effort posture (a stop on an already-exited record is a documented
   * no-op there too — see that method's doc comment).
   *
   * Both RPCs are best-effort, sequenced, and — this is load-bearing, not
   * cosmetic — `proc.stdin.end()` runs only AFTER the chain SETTLES
   * (`.finally`), never concurrently with it. `stdin.end()` closes the
   * WHATWG `WritableStream` the connection's `Stream` wraps
   * (`Writable.toWeb(proc.stdin)`); ending it while `cancel`'s notification
   * write or `closeSession`'s request write is still in flight races the
   * teardown against the write and can silently drop or corrupt it. Neither
   * RPC's OUTCOME gates teardown — an agent that doesn't advertise the
   * `session.close` capability, or a pipe that's already gone, must not
   * block termination. Neither must an agent that never answers: the SDK sets
   * no limit on a request, so the wait for both ends after `graceMs`.
   */
  stop(proc: ProcessLike, opts: { graceMs?: number } = {}): void {
    const state = this.procState.get(proc);
    if (!state || state.closed) return;
    state.closed = true;
    const graceMs = opts.graceMs ?? 3000;
    // mt#4943 PR #3612 R1 — a graceful stop is not a connection death worth
    // reporting; cancel any pending `closed`-watcher grace timer so it can
    // never fire (and emit a spurious `processError`) after this point.
    this.clearClosedGraceTimer(state);

    const teardown = (): void => {
      try {
        proc.stdin.end();
      } catch {
        // Best-effort.
      }
      // A child may exit while cancel/close settles or synchronously on stdin.end().
      if (state.exited) return;
      const timer = setTimeout(() => {
        try {
          proc.kill("SIGTERM");
        } catch {
          // Best-effort.
        }
      }, graceMs);
      state.terminationTimer = timer;
      // eslint-disable-next-line custom/no-excessive-as-unknown -- Timeout#unref side-channel, no alternative typing (mirrors claude-transport.ts's identical cast)
      (timer as unknown as { unref?: () => void }).unref?.();
    };

    if (!state.sessionId) {
      teardown();
      return;
    }
    const sessionId = state.sessionId;
    const goodbye = state.connection
      .cancel({ sessionId })
      .catch(() => {
        // Best-effort — mirrors ClaudeStreamJsonTransport.stop's try/catch
        // posture around a pipe/process that may already be gone.
      })
      .then(() => state.connection.closeSession({ sessionId }).catch(() => {}));
    void raceAgainstTimeout(goodbye, graceMs).then(teardown);
  }

  isAlive(proc: ProcessLike): boolean {
    return proc.pid !== undefined;
  }
}

// ---------------------------------------------------------------------------
// session/update classification (SC1)
// ---------------------------------------------------------------------------

function classifySessionUpdate(params: SessionNotification): DriverTransportEvent {
  const update = params.update;
  const raw = update as Record<string, unknown>;
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
      return { kind: "assistantDelta", raw };
    case "tool_call":
      return { kind: "toolUseStarted", raw };
    case "tool_call_update":
      // Imprecise (progress vs. completion) — see module docblock.
      return { kind: "toolUseFinished", raw };
    default:
      return { kind: "raw", raw };
  }
}
