#!/usr/bin/env bun
/**
 * Minsky stdio respawn proxy — core supervisor.
 *
 * Sits between Claude Code and `minsky mcp start`, transparently absorbs the
 * inner server's `process.exit(0)` from mt#1322's staleness mechanism, and
 * respawns the child without Claude Code observing a disconnect.
 *
 * Architecture: raw stdio pipe (NOT MCP SDK transport re-encoding).
 * - `process.stdin` → `child.stdin` (with intercept for `__proxy_restart_server`)
 * - `child.stdout` → `process.stdout` (with intercept for `tools/list` augmentation)
 *
 * The proxy only parses JSON in two narrow cases:
 *   1. Inbound `tools/call` for `__proxy_restart_server` — handled locally.
 *   2. Outbound `tools/list` response — augmented with `__proxy_restart_server`.
 * All other frames are passed through as raw bytes.
 *
 * Note on process type casts: Bun's built-in `process` type definitions are
 * minimal (missing `.once()`, `.on()`, `.stdin.pipe()`, `.stdin.unpipe()`,
 * `.stdout.pipe()`). We use `(process as any)` casts in the narrow places
 * where the runtime methods exist but types don't. The same pattern is used
 * in src/commands/mcp/start-command.ts.
 *
 * @see docs/architecture/stdio-proxy.md
 * @see mt#1714 — task spec
 * @see mt#1322 — inner-server staleness-exit mechanism
 */

import { spawn, type ChildProcess } from "child_process";
import { Transform, type Readable, type Writable } from "stream";
import { BYTES_PER_MB } from "@minsky/shared/constants";
import { log } from "@minsky/shared/logger";
import { DisconnectTracker, type McpDisconnectCause } from "../disconnect-tracker";
import { resolveMinskyServerSpawn } from "../resolve-server-command";
import {
  PROXY_RESTART_TOOL_NAME,
  PROXY_RESTART_NUDGE_TEXT,
  PROXY_READY_PROBE_ID_PREFIX,
  augmentToolsListResponse,
  toolsListCount,
  buildReadyProbeRequest,
  buildToolsListChangedNotification,
  makeToolCallResponse,
  isProxyRestartRequest,
  isReadyProbeResponse,
  type JsonRpcMessage,
} from "./tools";
import {
  resolveConversationAgentId,
  resolveLiveConversationAgentId,
  injectAgentIdMeta,
  redactAgentId,
} from "./conversation-identity";
import { normalizeClientInfoNameToKind, type KnownKind } from "@minsky/domain/agent-identity/kinds";
import { isAgentIdCompatibleWithClientKind } from "@minsky/domain/agent-identity/live-conversation";
import { resolveHarness } from "@minsky/shared/conversation-pid-map";
import { armChildMemoryCeiling, writeChildBreachRecord } from "./child-memory-ceiling";
import type { MemoryCeilingBreach, StoppableWatcher } from "../orphan-exit";

// The default child COMMAND is no longer a constant (mt#4475): it is derived
// from the running process by `resolveMinskyServerSpawn`, so the supervisor
// respawns this build rather than whatever `minsky` is on $PATH. Only the args
// stay constant, and only for the branch where a caller names its own executable.
/** Default args for the inner MCP server. */
const DEFAULT_CHILD_ARGS = ["mcp", "start"];

/** Grace period after SIGTERM before sending SIGKILL to child. */
const CHILD_SIGTERM_GRACE_MS = 3000;
/** Delay before respawning a child that exited. */
const RESPAWN_DELAY_MS = 200;
/** Maximum consecutive crash failures to allow before giving up. */
const MAX_CONSECUTIVE_FAILURES = 5;
/** Window to count failures (ms). */
const FAILURE_WINDOW_MS = 60_000;
/**
 * Timeout (ms) for the ping-based readiness probe sent after each child
 * respawn (mt#2011). On timeout the proxy emits
 * `notifications/tools/list_changed` upstream anyway as a best-effort
 * fallback; better to race with the inner's startup than to silently leave
 * Claude Code's tools cache stale.
 */
const READY_PROBE_TIMEOUT_MS = 2000;

/**
 * Max chars retained in the child stderr ring buffer (mt#2830). Bounded so a
 * noisy or crash-looping child cannot grow this without limit; large enough
 * to usually capture a full stack trace's last few frames.
 */
const STDERR_TAIL_MAX_CHARS = 4000;

/**
 * Max chars retained for the last-observed outbound transport line (mt#2830).
 * Individual JSON-RPC responses (e.g. large tool results) can be huge; this
 * is a diagnostic breadcrumb ("what was the server doing when it died"), not
 * a full payload capture, so it is truncated aggressively.
 */
const LAST_TRANSPORT_EVENT_MAX_CHARS = 500;

/**
 * `serverName` used for disconnect-tracker events recorded BY THE PROXY
 * (mt#2830), distinct from the inner server's own `"Minsky MCP Server"` /
 * `"minsky-hosted"` names. The proxy runs in a separate OS process with its
 * own `DisconnectTracker` singleton; using a distinct name keeps its
 * cause-distribution stats separate from the inner's in
 * `debug.systemInfo`/`getSummary()` byServer breakdowns rather than silently
 * merging into (and skewing) the inner server's historical counts.
 */
export const PROXY_DISCONNECT_SERVER_NAME = "minsky-proxy";

export interface ProxyOptions {
  /**
   * Command to spawn as the inner MCP server.
   *
   * Default: derived from the running process (mt#4475) — `argv[0]` plus the
   * entry script, so the supervisor respawns THIS build. Supplying it opts out
   * of that derivation entirely and takes `childArgs` verbatim.
   */
  childCommand?: string;
  /** Arguments for the inner MCP server command. Default: ["mcp", "start"] */
  childArgs?: string[];
  /**
   * Conversation-scoped agentId override (mt#3285). When omitted (undefined),
   * the proxy resolves it from `CLAUDE_CODE_SESSION_ID`; pass an explicit
   * string or null to bypass env resolution (tests, embedding callers).
   */
  conversationAgentId?: string | null;
  /**
   * Harness pid override (mt#3900). When omitted, the proxy walks its own
   * ancestry to the nearest `claude` process. Pass an explicit number or null
   * to bypass the walk (tests, embedding callers) — null disables the
   * mapping lookup and keeps the spawn-time env value as the only source.
   */
  harnessPid?: number | null;
  /** Start the replacement child and await readiness after a restart tool call. */
  spawnForRestart?: () => Promise<void>;
}

/**
 * Cause classification for child process exits.
 * Mirrors the inner server's disconnect-tracker cause classes for human readability.
 */
type ExitCause = "clean_exit" | "signal" | "crash";

function classifyExit(code: number | null, signal: NodeJS.Signals | null): ExitCause {
  if (signal !== null) return "signal";
  if (code === 0) return "clean_exit";
  return "crash";
}

/**
 * Map a child-process exit (code, signal) to the disconnect-tracker's richer
 * `McpDisconnectCause` taxonomy (mt#2830). Distinct from `classifyExit`
 * above, which drives the proxy's OWN respawn/crash-loop-protection decision
 * with a coarser 3-way bucket — this function feeds the persistent
 * disconnect log so an operator reading `mcp-disconnect-log.json` sees e.g.
 * `"signal_sigkill"` instead of a generic "signal" bucket, closing the
 * unknown-cause gap for exits the inner server cannot self-classify
 * (SIGKILL is uncatchable; the inner gets zero chance to run any code).
 *
 * `null`/clean exits (code 0, no signal — the overwhelmingly common
 * staleness_exit case) are handled by the caller BEFORE this is invoked:
 * see the "only record signal/crash exits" comment at the `onChildClose`
 * call site — recording every routine clean exit here too would just
 * duplicate the inner server's own `staleness_exit`/`server_close` events
 * under a second serverName bucket, adding log volume without new signal.
 */
export function classifyExitForDisconnectLog(
  code: number | null,
  signal: NodeJS.Signals | null
): McpDisconnectCause {
  switch (signal) {
    case "SIGKILL":
      return "signal_sigkill";
    case "SIGTERM":
      return "signal_sigterm";
    case "SIGINT":
      return "signal_sigint";
    case "SIGHUP":
      return "signal_sighup";
    case null:
      break;
    default:
      // Any other signal (SIGSEGV, SIGABRT, SIGBUS, ...) — no dedicated
      // taxonomy entry; the legacy generic "signal" bucket plus the raw
      // `event.signal` field (always recorded alongside) still identifies it
      // precisely instead of collapsing to "unknown".
      return "signal";
  }
  return code === 0 ? "server_close" : "proxy_observed_crash";
}

/**
 * Type-cast wrapper so we can call Node.js stream methods that Bun's
 * process type definitions don't expose. Identical to the pattern used in
 * src/commands/mcp/start-command.ts for process.on("SIGTERM", ...).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const proc: any = process;

/**
 * MinskyStdioProxy — the respawn supervisor.
 *
 * Lifecycle:
 *   1. `start()` spawns the inner server and wires up stdio pipes.
 *   2. On child exit (clean or crash) when `isShuttingDown=false`, the proxy
 *      respawns the child after a short delay.
 *   3. On SIGTERM/SIGINT, `isShuttingDown=true`, child is signaled, and the
 *      proxy exits cleanly after the child terminates.
 */
export class MinskyStdioProxy {
  private childCommand: string;
  private childArgs: string[];
  private child: ChildProcess | null = null;
  private isShuttingDown = false;
  private recentFailures: number[] = [];
  /**
   * Number of times `spawnChild()` has been invoked successfully across the
   * proxy's lifetime. Used to (a) decide whether to emit
   * `notifications/tools/list_changed` upstream (only on respawns, not the
   * initial spawn — Claude Code's session-start initialize has not yet
   * completed on the first spawn and a notification then would be premature),
   * and (b) generate unique ids for the ping readiness probe so stale
   * responses from prior respawns cannot accidentally resolve the current
   * probe.
   */
  private spawnCount = 0;
  /**
   * Currently outstanding readiness probe. Cleared when the matching response
   * arrives (or the timeout fires). The id is the same value carried on the
   * `ping` request id; the outbound transform compares against this to
   * recognise the probe response and trigger upstream notification emission.
   */
  private pendingProbe: {
    id: string;
    timeoutHandle: ReturnType<typeof setTimeout>;
    /**
     * Completes the probe — clears `this.pendingProbe`, conditionally writes
     * `notifications/tools/list_changed` upstream, then resolves the
     * `spawnChild()` promise. Idempotent: safe to call from either the probe
     * response path or the timeout path.
     */
    complete: (reason: "response" | "timeout") => void;
    /**
     * Cancel the probe without emitting `notifications/tools/list_changed`.
     * Used when a new `spawnChild()` invocation supersedes the prior child
     * before its probe completed (crash-then-respawn). Resolves the prior
     * `spawnChild()` promise without notification side-effects.
     */
    cancel: () => void;
  } | null = null;

  /**
   * Transform stream that sits on the inbound path (stdin → child.stdin).
   * Inspects each newline-delimited JSON-RPC line. On detecting a
   * `tools/call __proxy_restart_server` request, swallows the frame and
   * handles it locally. All other lines are passed through as-is.
   */
  private inboundTransform: Transform | null = null;

  /**
   * Transform stream that sits on the outbound path (child.stdout → stdout).
   * Inspects each newline-delimited JSON-RPC line. On detecting a `tools/list`
   * response, augments it with `__proxy_restart_server`. All other lines are
   * passed through as-is.
   */
  private outboundTransform: Transform | null = null;

  /**
   * Conversation-scoped agentId (mt#3285, ADR-006 Phase 2) resolved once from
   * `CLAUDE_CODE_SESSION_ID` at construction — the env is fixed for the
   * proxy's lifetime, so there is nothing to re-read per request. Null when
   * the env var is absent or not a UUID (hookless environments, non-Claude-
   * Code parents); the inbound transform then forwards all traffic untouched
   * and the inner server falls through to Layer-1 ascription exactly as
   * before.
   */
  private readonly conversationAgentId: string | null;

  /**
   * Harness (claude) pid this proxy is a descendant of, or null when no
   * harness ancestor was found (mt#3900). Resolved once at construction — the
   * ancestry cannot change for this process — and used to look up the
   * SessionStart-written conversation mapping per frame.
   */
  private readonly harnessPid: number | null;

  /**
   * Normalized client kind observed from the client's `initialize` handshake
   * (`params.clientInfo.name`), or null before handshake (mt#7161). Used to
   * suppress an inherited `com.anthropic.claude-code` stamp when a different
   * recognized client (such as `antigravity-client`) connects through a proxy
   * whose spawn-time `ps` walk returned null.
   */
  private observedClientKind: KnownKind | null = null;

  /**
   * Bounded tail of the current child's stderr output (mt#2830). Reset on
   * each new spawn (`spawnChild()`); appended to as stderr chunks arrive;
   * truncated to `STDERR_TAIL_MAX_CHARS`. Read by `onChildClose` to attach
   * diagnostic context to a proxy-observed disconnect event.
   *
   * This buffer is RAW / unredacted — stderr can carry credential-shaped
   * content (an API key in a stack trace, a DB URL with embedded
   * credentials), so this value must never be logged, printed, or persisted
   * directly. Two consumers, two different treatments (R1 review finding 2):
   * the LIVE mirror below (`process.stderr.write`) reproduces the pre-mt#2830
   * `stdio: "inherit"` pass-through exactly — no new surface, same bytes an
   * operator would have seen before this change. The value passed to
   * `recordDisconnect` (`onChildClose`) is a SEPARATE, NEW, persisted surface
   * (the JSONL disconnect log) — `DisconnectTracker.recordDisconnect` /
   * `sanitizeDiagnosticFields` in `disconnect-tracker.ts` is where the actual
   * hard-truncation and credential-scrubbing (reusing the existing
   * `credential-scrubber.ts`) happen, specifically BECAUSE it is a new
   * durable surface this field's raw content must not leak into unredacted.
   */
  private stderrTail = "";

  /**
   * The last JSON-RPC line observed on the outbound path (child stdout →
   * client stdout) before the current child closed (mt#2830). Reset on each
   * new spawn; updated by the outbound transform's per-line loop; truncated
   * to `LAST_TRANSPORT_EVENT_MAX_CHARS`.
   */
  private lastTransportEvent = "";

  /**
   * Out-of-process memory bound over the CURRENT child (mt#4112). One watcher
   * for the proxy's whole lifetime — it resolves `this.child.pid` per tick, so
   * a respawn needs no re-arming. Null until `start()` arms it, and after the
   * signal handler stops it.
   */
  private childMemoryWatcher: StoppableWatcher | null = null;

  /**
   * Re-entrancy guard for the breach handler (mt#4112). The watcher repeats, and
   * killing plus respawning is async, so without this a slow kill would be
   * followed by a second breach handler racing the first over the same child
   * handle. Cleared in a `finally` so a throw cannot wedge the guard on.
   */
  private isRestartingForMemory = false;

  /**
   * Wall-clock ms when the current child was spawned (mt#4112). The child's own
   * uptime is what belongs on its breach record; the proxy's uptime is a
   * different and much longer number, and recording that one would misattribute
   * how fast the runaway grew.
   */
  private childSpawnedAtMs = 0;

  /**
   * Lazily-resolved disconnect tracker for events THIS PROXY observes
   * (mt#2830) — see `PROXY_DISCONNECT_SERVER_NAME`. Lazy so tests that never
   * spawn a real child never touch the tracker's file-I/O side effects.
   */
  private disconnectTracker: DisconnectTracker | null = null;
  private getDisconnectTracker(): DisconnectTracker {
    if (!this.disconnectTracker) {
      this.disconnectTracker = DisconnectTracker.getInstance(PROXY_DISCONNECT_SERVER_NAME);
    }
    return this.disconnectTracker;
  }

  private readonly spawnForRestart: () => Promise<void>;

  constructor(options: ProxyOptions = {}) {
    this.spawnForRestart = options.spawnForRestart ?? (() => this.spawnChild());
    // mt#4475. `childCommand` and `childArgs` cannot be defaulted independently
    // any more: when we derive the executable from this process, the entry
    // script has to travel WITH it as the first argument, so a caller that
    // names its own executable must get its own args untouched.
    if (options.childCommand !== undefined) {
      // Caller named the executable — honor it exactly. This is the path the
      // proxy tests take (`childCommand: "bun"`), and the operator escape hatch.
      this.childCommand = options.childCommand;
      this.childArgs = options.childArgs ?? DEFAULT_CHILD_ARGS;
    } else {
      // Derive both, so the supervisor respawns THIS build rather than whatever
      // `minsky` happens to be on the child's $PATH — which on a machine with no
      // global install was nothing at all.
      const resolved = resolveMinskyServerSpawn(options.childArgs ?? DEFAULT_CHILD_ARGS);
      this.childCommand = resolved.command;
      this.childArgs = resolved.args;
    }
    // mt#3900 + mt#7161: the ancestor walk shells out to `ps`, and the answer
    // cannot change for this process's lifetime — so resolve it once here, never
    // per frame. Knowing the nearest harness lets us both key the Claude PID map
    // and suppress inherited `CLAUDE_CODE_SESSION_ID` when a non-Claude client
    // (such as `agy`) was launched from a Claude shell.
    //
    // A caller that supplied `conversationAgentId` explicitly is CONTROLLING
    // identity — including `null` for "identity inactive" — so the mapping must
    // not override it. Only the default path (env-resolved identity) consults
    // the mapping. Without this, a test asking for an inactive identity would
    // still get one from whatever mapping happens to exist on the machine
    // running the suite, which is exactly what surfaced here.
    const detectedHarness =
      options.harnessPid !== undefined || options.conversationAgentId !== undefined
        ? null
        : resolveHarness();

    this.conversationAgentId =
      options.conversationAgentId !== undefined
        ? options.conversationAgentId
        : resolveConversationAgentId(process.env, detectedHarness?.harness);

    this.harnessPid =
      options.harnessPid !== undefined
        ? options.harnessPid
        : options.conversationAgentId !== undefined
          ? null
          : detectedHarness?.harness === "claude-code"
            ? detectedHarness.pid
            : null;
  }

  /**
   * The conversation agentId to stamp on the NEXT frame (mt#3900).
   *
   * `conversationAgentId` is the spawn-time env value and goes stale on an
   * in-process conversation switch; this prefers the SessionStart-written
   * mapping and falls back to it. Cached internally, so calling it per frame is
   * cheap.
   */
  private currentConversationAgentId(): string | null {
    return resolveLiveConversationAgentId(this.harnessPid, this.conversationAgentId);
  }

  /** Record the client's normalized kind from an `initialize` request. */
  private observeInitializeClient(msg: JsonRpcMessage): void {
    if (msg.method !== "initialize") return;
    const params = msg.params;
    if (!params || typeof params !== "object" || Array.isArray(params)) return;
    const clientInfo = params["clientInfo"];
    if (!clientInfo || typeof clientInfo !== "object" || Array.isArray(clientInfo)) return;
    const name = (clientInfo as Record<string, unknown>)["name"];
    if (typeof name !== "string" || name.length === 0) return;
    this.observedClientKind = normalizeClientInfoNameToKind(name);
  }

  /**
   * Start the proxy: install signal handlers, spawn the initial inner
   * child, wire the stdio transforms, and await the readiness probe.
   *
   * Resolves once the initial spawn has completed and the inner has
   * confirmed readiness via the ping probe (or the 2s timeout has fired
   * as fallback). Initial-spawn failures (spawn ENOENT, pipe wiring
   * errors, probe-write failures) reject `start()` so the CLI can
   * surface them to the operator with a non-zero exit code.
   *
   * `start()` does NOT block until process exit (PR #1216 R2 fix); for
   * that long-running lifetime, call `waitForExit()` after `start()`
   * resolves. Splitting the two methods lets callers perform additional
   * setup between "proxy is ready" and "block until shutdown" — and lets
   * tests await `start()` without hanging.
   */
  async start(): Promise<void> {
    if (this.conversationAgentId) {
      // Redacted on purpose: the conversation UUID is an attribution key;
      // logging it verbatim would link transcripts to infra log sinks
      // (PR #2390 R1 blocking finding 1).
      log.debug("[proxy] Conversation identity injection active", {
        agentId: redactAgentId(this.conversationAgentId),
      });
    } else {
      log.debug(
        "[proxy] Conversation identity injection inactive (no CLAUDE_CODE_SESSION_ID); " +
          "inner server will resolve Layer-1 ascribed identity"
      );
    }
    this.setupSignalHandlers();
    // Before the first spawn pipes stdin: the listener must be in place before
    // any byte — or EOF — is read off the upstream (mt#5096).
    this.watchUpstreamStdin();
    this.armChildMemoryCeiling();
    await this.spawnChild();
  }

  /**
   * Arm the mt#4112 out-of-process memory bound over the inner server.
   *
   * Armed once, here, rather than per spawn: the reader resolves the current
   * child's pid on each tick, so one watcher covers every child the proxy will
   * ever have. Arming per spawn would leak a timer per respawn and would fire N
   * kills for one breach.
   *
   * Armed BEFORE the first spawn, not after. `spawnChild()` does not resolve
   * until the readiness probe answers or times out, and a child that wedges its
   * event loop on startup answers nothing — so arming afterwards would add the
   * full probe timeout to the response bound for exactly the child most likely
   * to need it. A tick with no child reads null and is skipped.
   */
  private armChildMemoryCeiling(): void {
    this.childMemoryWatcher = armChildMemoryCeiling({
      getChildPid: () => this.child?.pid,
      onBreach: (breach) => {
        // Short-circuit before doing anything while a restart is already in
        // flight. `restartChildForMemoryBreach` re-checks the same guards — it
        // has to, since it is also reachable directly — but the kill can take
        // the full SIGTERM grace period, which is several poll ticks, and this
        // keeps those ticks from entering the restart path at all (PR #2975 R1).
        if (this.isRestartingForMemory || this.isShuttingDown) return;
        void this.restartChildForMemoryBreach(breach);
      },
    });
  }

  /**
   * Block until the proxy process exits. The CLI entrypoint calls this
   * after `start()` resolves; the proxy stays alive as a daemon until
   * SIGTERM/SIGINT (handled in `setupSignalHandlers`) or an unrecoverable
   * crash (handled in `onChildClose`).
   *
   * Split from `start()` in PR #1216 R2: prior to the split, `start()`
   * itself awaited this lifetime promise, which made it impossible for
   * callers to do anything after the proxy was up. See R2 reviewer
   * BLOCKING 3 for the original concern.
   */
  async waitForExit(): Promise<void> {
    await new Promise<void>((resolve) => {
      proc.once("exit", resolve);
    });
  }

  /**
   * Spawn the inner server child process and wire stdio pipes.
   * Called on initial start and on each respawn.
   *
   * Returns a Promise that resolves when the post-spawn readiness probe
   * (mt#2011) completes — either because the inner responded to the
   * synthesized `ping` request (semantic readiness signal: the inner's
   * protocol layer is operational), or because the
   * `READY_PROBE_TIMEOUT_MS` fallback elapsed. On respawns (spawnCount > 1)
   * the probe completion also writes `notifications/tools/list_changed`
   * upstream so Claude Code refreshes its `tools/list` cache without
   * needing `/mcp` reconnect.
   *
   * The async return shape lets `handleProxyRestart()` `await spawnChild()`
   * and send its tool-call success response only after the notification has
   * been emitted (ensuring Claude Code sees notification-then-response, not
   * response-then-notification with a race window in between). `start()`
   * and `onChildClose()` ignore the returned promise (fire-and-forget) since
   * they do not need to sequence anything after probe completion.
   */
  async spawnChild(): Promise<void> {
    if (this.isShuttingDown) return;

    // Cancel any probe outstanding from a prior child (mt#2011). The prior
    // child's stdio is being replaced; that probe will never receive a
    // response. Cancelling clears its timeout, resolves the prior
    // spawnChild() promise, and DOES NOT emit a stale notification — the
    // new probe will emit one if appropriate.
    if (this.pendingProbe !== null) {
      log.debug("[proxy] Cancelling pending probe from prior child", {
        probeId: this.pendingProbe.id,
      });
      this.pendingProbe.cancel();
    }

    log.debug("[proxy] Spawning inner MCP server", {
      command: this.childCommand,
      args: this.childArgs,
    });

    // mt#2830: reset the diagnostic buffers for the new child. Stale data
    // from a prior child must never be attributed to this one.
    this.stderrTail = "";
    this.lastTransportEvent = "";

    const child = spawn(this.childCommand, this.childArgs, {
      // stdin: pipe so we can write to it
      // stdout: pipe so we can read and intercept
      // stderr: pipe (mt#2830, was "inherit") so we can capture a bounded
      // tail for unknown-cause disconnect diagnostics WHILE STILL forwarding
      // every byte to the proxy's own stderr below — operators lose no
      // visibility, we just also keep a ring buffer.
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.child = child;
    // mt#4112: the child's own uptime, for its breach record if it runs away.
    this.childSpawnedAtMs = Date.now();

    // Wire the inbound path: stdin → inbound-transform → child.stdin
    this.inboundTransform = this.createInboundTransform();
    (proc.stdin as Readable).pipe(this.inboundTransform).pipe(child.stdin as Writable);

    // A child that exits before the proxy finishes writing to it — a crash on
    // boot, or the `true` stand-in the tests spawn — closes the pipe under us,
    // and the next write (the ready probe below is the usual one) surfaces as
    // EPIPE. That arrives ASYNCHRONOUSLY as an `error` event on the stream, so
    // the try/catch around the write never sees it, and an `error` with no
    // listener is an uncaught exception. Bun ≤ 1.3 dropped this silently;
    // 1.4 emits it the way Node always has (mt#3835). The `close` handler
    // owns what happens next — classify the exit and respawn — so this only
    // has to keep the proxy alive long enough for that to run.
    (child.stdin as Writable).on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EPIPE") {
        // Expected: the child exited before we finished writing. The `close`
        // handler is about to run and will classify + respawn.
        log.debug("[proxy] child.stdin EPIPE (child exited first)", { error: err.message });
        return;
      }
      // Anything else on this stream is not a known-benign shape — keep the
      // proxy alive (the alternative is an uncaught exception), but say so at
      // a level that reaches the operator's diagnostics (PR #3721 R2).
      log.warn("[proxy] Unexpected child.stdin error", { code: err.code, error: err.message });
    });

    // Wire the outbound path: child.stdout → outbound-transform → stdout
    this.outboundTransform = this.createOutboundTransform();
    (child.stdout as Readable).pipe(this.outboundTransform).pipe(proc.stdout as Writable);

    // mt#2830: capture stderr into the bounded tail AND forward it verbatim
    // to the proxy's own stderr (equivalent to the old `"inherit"` behavior
    // for operator-visible logs).
    if (child.stderr) {
      (child.stderr as Readable).on("data", (chunk: Buffer | string) => {
        const chunkStr = String(chunk);
        this.stderrTail = (this.stderrTail + chunkStr).slice(-STDERR_TAIL_MAX_CHARS);
        try {
          process.stderr.write(chunkStr);
        } catch {
          // Best-effort forwarding only — never let a write failure here
          // affect child lifecycle handling.
        }
      });
    }

    child.on("error", (err) => {
      log.error("[proxy] Child process error", { error: err.message });
    });

    // Store close handler reference so handleProxyRestart can remove it before
    // killing the child. Without removal, killing fires close → onChildClose →
    // schedules a respawn PLUS handleProxyRestart calls spawnChild directly =
    // double-spawn. See BLOCKING 1 in PR #1039 R1 reviewer findings.
    const closeHandler = (code: number | null, signal: NodeJS.Signals | null) => {
      this.onChildClose(code, signal);
    };
    child.on("close", closeHandler);
    // Attach the handler reference so handleProxyRestart can detach it before
    // killing the child (preventing the double-spawn race). ChildProcess has no
    // _proxyCloseHandler field in its type definition; the as-unknown cast is the
    // only way to attach this side-channel without modifying the ChildProcess type.
    // eslint-disable-next-line custom/no-excessive-as-unknown -- side-channel property on ChildProcess, no alternative
    (child as unknown as { _proxyCloseHandler: typeof closeHandler })._proxyCloseHandler =
      closeHandler;

    this.spawnCount += 1;
    log.debug("[proxy] Inner MCP server spawned", {
      pid: child.pid,
      spawnCount: this.spawnCount,
    });

    // Send the ping readiness probe and await its completion (response or
    // timeout). On respawns (spawnCount > 1), completion also writes
    // `notifications/tools/list_changed` upstream.
    const emitToolsListChanged = this.spawnCount > 1;
    await this.runReadyProbe(child, emitToolsListChanged);
  }

  /**
   * Send a `ping` request to the freshly-spawned child and resolve when the
   * matching response arrives (the outbound transform intercepts it and calls
   * `pendingProbe.complete("response")`) or when `READY_PROBE_TIMEOUT_MS`
   * elapses. When `emitNotification` is true, completion writes
   * `notifications/tools/list_changed` to `process.stdout` so Claude Code
   * refreshes its tools cache (mt#2011).
   *
   * The probe id carries the reserved `__proxy_ready_probe_<spawnCount>`
   * prefix; the outbound transform recognises it by prefix and discards
   * the response (it is never forwarded upstream).
   */
  private runReadyProbe(child: ChildProcess, emitNotification: boolean): Promise<void> {
    return new Promise<void>((resolve) => {
      if (this.isShuttingDown) {
        resolve();
        return;
      }

      const probeId = `${PROXY_READY_PROBE_ID_PREFIX}${this.spawnCount}`;
      let completed = false;

      const complete = (reason: "response" | "timeout"): void => {
        if (completed) return;
        completed = true;

        // Clear pendingProbe iff it still refers to this probe (defensive:
        // a subsequent respawn may have already overwritten it).
        if (this.pendingProbe?.id === probeId) {
          clearTimeout(this.pendingProbe.timeoutHandle);
          this.pendingProbe = null;
        }

        // Defensive guard (PR #1216 R1 NON-BLOCKING 2): if the timeout fires
        // for a child that has already exited (rare race where the close
        // handler hasn't yet scheduled the respawn-side cancel), skip the
        // notification — the subsequent respawn's probe will emit one with
        // a live child. Race detection: `this.child` is set to the most-
        // recent spawned child; we cancelled-or-completed any prior probe
        // at the top of spawnChild(), so if `this.child !== child` here, a
        // newer spawn has already taken over and is responsible for its
        // own notification.
        const childStillCurrent =
          reason === "response" || (this.child === child && child.exitCode === null);

        if (emitNotification && childStillCurrent) {
          log.debug("[proxy] Emitting tools/list_changed notification", {
            probeId,
            reason,
          });
          try {
            (proc.stdout as Writable).write(
              `${JSON.stringify(buildToolsListChangedNotification())}\n`
            );
          } catch (err) {
            log.error("[proxy] Failed to write tools/list_changed", {
              error: (err as Error).message,
            });
          }
        } else if (emitNotification && !childStillCurrent) {
          log.debug("[proxy] Skipping tools/list_changed — child no longer current", {
            probeId,
            reason,
            childExitCode: child.exitCode,
          });
        } else {
          log.debug("[proxy] Initial spawn — skipping tools/list_changed", {
            probeId,
            reason,
          });
        }

        resolve();
      };

      const cancel = (): void => {
        if (completed) return;
        completed = true;
        if (this.pendingProbe?.id === probeId) {
          clearTimeout(this.pendingProbe.timeoutHandle);
          this.pendingProbe = null;
        }
        // Resolve the spawnChild() promise WITHOUT emitting the notification
        // — the new spawn will emit if appropriate.
        resolve();
      };

      const timeoutHandle = setTimeout(() => complete("timeout"), READY_PROBE_TIMEOUT_MS);
      this.pendingProbe = {
        id: probeId,
        timeoutHandle,
        complete,
        cancel,
      };

      try {
        const probeRequest = buildReadyProbeRequest(probeId);
        (child.stdin as Writable).write(`${JSON.stringify(probeRequest)}\n`);
        log.debug("[proxy] Ready probe sent", { probeId });
      } catch (err) {
        log.error("[proxy] Failed to send ready probe", {
          probeId,
          error: (err as Error).message,
        });
        complete("timeout");
      }
    });
  }

  /**
   * Handle child close event. Classifies the exit cause and respawns if
   * we are not in a shutdown state.
   */
  private onChildClose(code: number | null, signal: NodeJS.Signals | null): void {
    const cause = classifyExit(code, signal);
    log.debug("[proxy] Inner MCP server exited", { cause, code, signal });

    // mt#2830: record a disconnect event FOR EVERY NON-CLEAN exit, under the
    // proxy's own DisconnectTracker instance (see PROXY_DISCONNECT_SERVER_NAME).
    // The proxy is a separate OS process and is the only reliable observer of
    // exits the inner server cannot self-report — most importantly SIGKILL,
    // which is uncatchable and gives the inner zero opportunity to run any
    // recording code before it dies. Routine clean exits (code 0, no signal —
    // overwhelmingly `staleness_exit`) are skipped here: the inner server
    // already records those itself with a more specific cause, and mirroring
    // every one under a second serverName bucket would add log volume without
    // new signal (see classifyExitForDisconnectLog's docstring).
    if (cause !== "clean_exit") {
      try {
        this.getDisconnectTracker().recordDisconnect(classifyExitForDisconnectLog(code, signal), {
          exitCode: code,
          signal,
          stderrTail: this.stderrTail || undefined,
          lastTransportEvent: this.lastTransportEvent || undefined,
          // The proxy has no tool-call-count visibility (that counter
          // lives in the INNER server's own tracker instance, a separate
          // process) — the default helper/main_session heuristic would
          // always misclassify these as "helper" and exclude them from
          // escalation. "main_session" is the conservative choice: a
          // signal kill or crash is exactly the class of event escalation
          // exists to surface.
          processRoleOverride: "main_session",
        });
      } catch (err) {
        // Diagnostic instrumentation must never affect respawn behavior.
        log.debug("[proxy] Failed to record proxy-observed disconnect (non-blocking)", {
          error: (err as Error).message,
        });
      }
    }

    // Capture and clear this.child before tearDownPipes so the child streams
    // are still accessible for unpipe even though this.child is now null.
    const closedChild = this.child;
    this.child = null;

    // Tear down the old pipe connections so we can create new ones on respawn.
    this.tearDownPipes(closedChild ?? undefined);

    if (this.isShuttingDown) {
      log.debug("[proxy] Shutdown complete; proxy exiting");
      process.exit(0);
    }

    // Track failure cadence to avoid infinite restart loops for crashes.
    const now = Date.now();
    this.recentFailures = this.recentFailures.filter((t) => now - t < FAILURE_WINDOW_MS);
    if (cause === "crash") {
      this.recentFailures.push(now);
    }

    if (this.recentFailures.length >= MAX_CONSECUTIVE_FAILURES) {
      log.error("[proxy] Too many consecutive crash failures; giving up", {
        failureCount: this.recentFailures.length,
        windowMs: FAILURE_WINDOW_MS,
      });
      process.exit(1);
    }

    // Schedule respawn.
    log.debug("[proxy] Scheduling respawn", { delayMs: RESPAWN_DELAY_MS, cause });
    setTimeout(() => {
      // Fire-and-forget: spawnChild() is now async (mt#2011) because it
      // awaits the readiness probe; onChildClose does not need to sequence
      // anything after probe completion. The probe handles its own logging
      // on failure, and notification emission is internal to the probe's
      // completion path.
      void this.spawnChild().catch((err: Error) => {
        log.error("[proxy] Respawn after close failed", { error: err.message });
      });
    }, RESPAWN_DELAY_MS);
  }

  /**
   * Unpipe and destroy the current Transform streams so they don't
   * hold references to the dead child process.
   *
   * @param child - The child process being torn down. When provided, also
   *   unpipes the child-side connections:
   *   - `inboundTransform.unpipe(child.stdin)` — detaches the inbound
   *     transform from the old child's stdin.
   *   - `child.stdout.unpipe(outboundTransform)` — detaches the old child's
   *     stdout from the outbound transform.
   *   Without these, the transform streams hold stale references to the dead
   *   child's streams (BLOCKING 2 in PR #1039 R1 reviewer findings).
   */
  private tearDownPipes(child?: ChildProcess): void {
    if (this.inboundTransform) {
      (proc.stdin as Readable).unpipe(this.inboundTransform);
      // Also detach the inbound transform from the child's stdin so it doesn't
      // hold a stale reference to the dead child's stdin stream.
      if (child?.stdin) {
        this.inboundTransform.unpipe(child.stdin as Writable);
      }
      this.inboundTransform = null;
    }
    if (this.outboundTransform) {
      // Detach the old child's stdout from the outbound transform before
      // clearing the transform reference.
      if (child?.stdout) {
        (child.stdout as Readable).unpipe(this.outboundTransform);
      }
      this.outboundTransform.unpipe(proc.stdout as Writable);
      this.outboundTransform = null;
    }
  }

  /**
   * Create the inbound transform stream.
   * Inspects each line for `tools/call __proxy_restart_server`.
   * Matching lines are intercepted and handled locally.
   * All other lines are forwarded verbatim.
   *
   * Framing contract: MCP's stdio transport uses newline-delimited JSON-RPC
   * (one JSON object per line, separated by `\n`). Some environments emit
   * `\r\n` line endings (Windows hosts, certain shell wrappers). We normalize
   * by stripping a trailing `\r` from each line after the `\n` split so that
   * `JSON.parse` succeeds regardless of the upstream line-ending style.
   * Per-frame size protection is out of scope for this transform.
   */
  createInboundTransform(): Transform {
    const proxy = this;
    let inBuffer = "";

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const t = new (Transform as any)() as Transform;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (t as any)._transform = (chunk: unknown, _encoding: string, callback: () => void) => {
      inBuffer += String(chunk);
      const lines = inBuffer.split("\n");
      // Keep the last (possibly incomplete) segment in the buffer.
      inBuffer = lines.pop() ?? "";

      for (const rawLine of lines) {
        // Strip trailing \r to handle \r\n line endings (NON-BLOCKING 2, PR #1039 R1).
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (!line.trim()) {
          // Pass empty lines through (JSON-RPC framing whitespace).
          t.push(`${line}\n`);
          continue;
        }
        try {
          const msg = JSON.parse(line) as JsonRpcMessage;
          proxy.observeInitializeClient(msg);
          if (isProxyRestartRequest(msg)) {
            // Handle locally — do NOT forward to child.
            proxy.handleProxyRestart(msg).catch((err: Error) => {
              log.error("[proxy] Restart handler failed", { error: err.message });
            });
            continue;
          }
          // mt#3285: stamp the conversation-scoped agentId into tools/call
          // requests so the inner server's Layer-2 reader resolves it.
          // Injection returns null for everything it doesn't apply to
          // (non-tools/call frames, already-declared identity), in which
          // case the raw line passes through byte-identical below.
          // mt#3900: resolved per frame (cached) so an in-process conversation
          // switch is picked up without a respawn — NOT the spawn-time field.
          // mt#7161: refuse to stamp a Claude Code agentId when `initialize`
          // identified a different recognized client (e.g. `antigravity-client`),
          // so an inherited env var never shadows native client metadata.
          const liveAgentId = proxy.currentConversationAgentId();
          if (
            liveAgentId &&
            isAgentIdCompatibleWithClientKind(liveAgentId, proxy.observedClientKind)
          ) {
            const injected = injectAgentIdMeta(msg, liveAgentId);
            if (injected) {
              t.push(`${JSON.stringify(injected)}\n`);
              continue;
            }
          }
        } catch {
          // Not valid JSON — pass through as-is (defensive).
        }
        t.push(`${line}\n`);
      }
      callback();
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (t as any)._flush = (callback: () => void) => {
      if (inBuffer) {
        t.push(inBuffer);
      }
      callback();
    };
    return t;
  }

  /**
   * Create the outbound transform stream.
   * Inspects each line for two interception cases:
   *   1. `tools/list` responses — augmented with `__proxy_restart_server`.
   *   2. Readiness-probe responses (mt#2011) — swallowed (not forwarded
   *      upstream); triggers `pendingProbe.complete("response")` which on
   *      respawns also writes `notifications/tools/list_changed` upstream.
   * All other lines are forwarded verbatim.
   *
   * Framing contract: same `\r\n` normalization as the inbound transform —
   * strip trailing `\r` after splitting on `\n` so JSON.parse succeeds
   * regardless of the inner server's line-ending style.
   */
  private createOutboundTransform(): Transform {
    const proxy = this;
    let outBuffer = "";

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const t = new (Transform as any)() as Transform;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (t as any)._transform = (chunk: unknown, _encoding: string, callback: () => void) => {
      outBuffer += String(chunk);
      const lines = outBuffer.split("\n");
      outBuffer = lines.pop() ?? "";

      for (const rawLine of lines) {
        // Strip trailing \r to handle \r\n line endings (NON-BLOCKING 2, PR #1039 R1).
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (!line.trim()) {
          t.push(`${line}\n`);
          continue;
        }
        // mt#2830: record this as the last-observed outbound transport event
        // BEFORE any interception logic below (probe-response swallow,
        // tools/list augmentation) — a diagnostic breadcrumb for "what was
        // the server doing right before it closed", not a forwarding
        // decision, so it must capture every line unconditionally.
        proxy.lastTransportEvent = line.slice(0, LAST_TRANSPORT_EVENT_MAX_CHARS);
        let outputLine = line;
        try {
          const msg = JSON.parse(line) as JsonRpcMessage;
          if (isReadyProbeResponse(msg)) {
            // Swallow ANY response carrying the reserved
            // `__proxy_ready_probe_` id prefix — never forward upstream
            // (mt#2011, PR #1216 R1 BLOCKING 1). The id namespace is
            // reserved by the proxy; no compliant client should ever send
            // a request with this prefix, so a response with the prefix is
            // always either:
            //   (a) the response to a currently-outstanding probe — trigger
            //       `pendingProbe.complete("response")` which emits
            //       `notifications/tools/list_changed` upstream on respawns
            //       (spawnCount > 1).
            //   (b) a LATE response arriving after the 2s timeout has
            //       already fired and cleared `pendingProbe` — swallow it
            //       silently (the timeout path already emitted the
            //       notification best-effort; emitting again would be a
            //       duplicate, and forwarding the response upstream would
            //       leak proxy-internal traffic onto the wire).
            //   (c) a STALE response from a prior probe whose child was
            //       superseded by a respawn — swallow silently for the
            //       same reason as (b).
            const probe = proxy.pendingProbe;
            if (probe !== null && probe.id === msg.id) {
              probe.complete("response");
            } else {
              log.debug("[proxy] Swallowed late/stale probe response", {
                id: msg.id,
                pendingProbeId: probe?.id ?? null,
              });
            }
            continue;
          }
          // mt#4128: record the tool list this conversation was actually
          // served, BEFORE augmentation — so the number is the inner server's,
          // not ours plus one.
          //
          // The condition this exists for: a conversation can hold ZERO
          // `mcp__minsky__*` tools for its entire life while every process
          // stays healthy and `claude mcp list` reports the server Connected.
          // The client caches whatever `tools/list` it first receives and does
          // not refresh on `notifications/tools/list_changed` (mt#2030,
          // anthropics/claude-code#4118), so one bad list is permanent for that
          // conversation — and `__proxy_restart_server`, appended just below,
          // never reaches a client that never re-lists. Until this line there
          // was no record anywhere of whether a list was served or how big it
          // was, which is why the 2026-08-13 occurrence could not be diagnosed
          // after the fact.
          //
          // stderr, NOT `log.*`, and that is the point rather than a style
          // choice: `resolveDiagnosticSink` returns the `agent` sink —
          // structured JSON on STDOUT — whenever `MINSKY_LOG_MODE=STRUCTURED`
          // or `ENABLE_AGENT_LOGS=true` is set
          // (packages/shared/src/logger.ts:136). stdout here IS the JSON-RPC
          // channel this proxy pipes, so routing this record through the logger
          // would let a diagnostic for channel corruption become a cause of it.
          // Guarded for the same reason the stdout write in `runReadyProbe` is
          // (PR #3038 R1). This sits inside the JSON-parse `try` below, whose
          // `catch` means "not valid JSON — pass through as-is". Unguarded, an
          // EPIPE on stderr would be swallowed by THAT handler: the line would
          // still be forwarded, but augmentation would be skipped — silently
          // dropping `__proxy_restart_server` from the response — and the
          // failure would be misattributed to a parse error. A diagnostic must
          // not be able to alter the frame it is describing.
          try {
            const servedCount = toolsListCount(msg);
            if (servedCount !== null) {
              proc.stderr.write(`[proxy] tools/list served: ${servedCount} tool(s)\n`);
            }
          } catch {
            // intentional-swallow: the served-count record is diagnostic only,
            // and the only channel available to report its own failure is the
            // stream that just failed.
          }
          const augmented = augmentToolsListResponse(msg);
          if (augmented !== msg) {
            outputLine = JSON.stringify(augmented);
          }
        } catch {
          // Not valid JSON — pass through as-is.
        }
        t.push(`${outputLine}\n`);
      }
      callback();
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (t as any)._flush = (callback: () => void) => {
      if (outBuffer) {
        t.push(outBuffer);
      }
      callback();
    };
    return t;
  }

  /**
   * Handle an agent-initiated `__proxy_restart_server` tool call.
   * 1. Kills the current child (SIGTERM with grace period).
   * 2. Waits for the child to exit.
   * 3. Spawns a fresh child.
   * 4. Sends the tool-call response back on stdout.
   */
  async handleProxyRestart(request: JsonRpcMessage): Promise<void> {
    log.debug("[proxy] Agent-initiated restart requested");

    // Kill the current child gracefully.
    // BLOCKING 1 fix: detach the old child's close listener BEFORE killing it.
    // Without this, killing the child fires the close event → onChildClose runs
    // → schedules a respawn via setTimeout. handleProxyRestart also calls
    // spawnChild() directly below → double-spawn. Removing the listener first
    // ensures only one spawnChild call happens (the direct call below).
    if (this.child && this.child.pid) {
      const oldChild = this.child;
      this.child = null;

      // Detach the close listener so onChildClose does not fire when we kill
      // the child here. The listener reference was stored on the child object
      // by spawnChild() for exactly this purpose. The as-unknown cast is
      // necessary to read the _proxyCloseHandler side-channel property that has
      // no corresponding field in the ChildProcess type definition.
      // eslint-disable-next-line custom/no-excessive-as-unknown -- read side-channel property; same as the write in spawnChild
      const handlerHost = oldChild as unknown as {
        _proxyCloseHandler?: (code: number | null, signal: NodeJS.Signals | null) => void;
      };
      const handler = handlerHost._proxyCloseHandler;
      if (handler) {
        oldChild.removeListener("close", handler);
      }

      // Tear down old pipes before killing so streams are cleanly disconnected.
      this.tearDownPipes(oldChild);

      await this.killChild(oldChild);
    } else {
      // No live child; still tear down any stale pipes.
      this.tearDownPipes();
    }

    // Spawn the fresh child and await its readiness probe (mt#2011). The
    // probe is the semantic ready signal — successful ping response = inner's
    // protocol layer is operational. Completion also emits
    // `notifications/tools/list_changed` upstream so Claude Code refreshes
    // its tools cache before this method writes the tool-call success
    // response below; the client therefore sees notification-then-response,
    // not response-then-notification with a race window in between.
    // Replaces the prior blanket 300ms wait.
    await this.spawnForRestart();

    // Send the tool-call response back to Claude Code.
    // Append the operator nudge (mt#2031): Claude Code's deferred-tools cache
    // currently doesn't refresh on notifications/tools/list_changed, so the
    // operator still needs to /mcp reconnect to see newly-registered tools in
    // ToolSearch. Surface this in the response so the operator sees the cause
    // and the upstream link instead of silent failure. Retire when mt#2030
    // closes (anthropics/claude-code#4118 lands).
    const response = makeToolCallResponse(
      request,
      `${PROXY_RESTART_TOOL_NAME}: inner server restarted at ${new Date().toISOString()}\n\n${PROXY_RESTART_NUDGE_TEXT}`
    );
    (proc.stdout as Writable).write(`${JSON.stringify(response)}\n`);

    log.debug("[proxy] Agent-initiated restart complete");
  }

  /**
   * Kill and respawn the inner server after it crossed the memory ceiling
   * (mt#4112).
   *
   * A RESTART rather than a bare kill, because the proxy can already replace a
   * child without the client observing anything (mt#1322 / mt#2011) — so the
   * out-of-process bound is strictly better than the in-process one it backs
   * up, which drops the server entirely.
   *
   * Two properties worth stating, because both are load-bearing and neither is
   * obvious from the call site:
   *
   * 1. **The kill escalates.** `killChild` is SIGTERM, then SIGKILL after
   *    `CHILD_SIGTERM_GRACE_MS`, and resolves only once the child has actually
   *    exited. A wedged child cannot run its own SIGTERM handler, so SIGKILL is
   *    the path that actually fires here — which is why "we sent a signal" is
   *    not the completion condition.
   * 2. **It is not a crash.** Detaching `_proxyCloseHandler` before the kill
   *    keeps `onChildClose` — the only writer of `recentFailures` — from
   *    running, so an intentional memory restart cannot walk the proxy toward
   *    `MAX_CONSECUTIVE_FAILURES`. That is the same mechanism
   *    `handleProxyRestart` uses for the agent-initiated restart, and the two
   *    are accounted for identically because both are deliberate.
   */
  private async restartChildForMemoryBreach(breach: MemoryCeilingBreach): Promise<void> {
    if (this.isShuttingDown || this.isRestartingForMemory) return;

    const oldChild = this.child;
    if (!oldChild || !oldChild.pid || oldChild.exitCode !== null) return;

    this.isRestartingForMemory = true;
    const pid = oldChild.pid;
    const uptimeSeconds = Math.max(0, Math.round((Date.now() - this.childSpawnedAtMs) / 1000));

    try {
      // Emitted BEFORE the kill. A wedged child records nothing itself, so this
      // line and the artifact below are the only trace the breach leaves — and
      // mt#3885 needs them to narrow which allocation path grows a server to
      // tens of GB.
      log.error("[mt#4112] Inner MCP server exceeded the memory ceiling; restarting it", {
        pid,
        residentMb: Math.round(breach.residentBytes / BYTES_PER_MB),
        ceilingMb: Math.round(breach.ceilingBytes / BYTES_PER_MB),
        residentBytes: breach.residentBytes,
        ceilingBytes: breach.ceilingBytes,
        uptimeSeconds,
      });
      writeChildBreachRecord({
        pid,
        residentBytes: breach.residentBytes,
        ceilingBytes: breach.ceilingBytes,
        uptimeSeconds,
      });

      this.child = null;

      // Detach the close listener so `onChildClose` does not ALSO schedule a
      // respawn — the same double-spawn race `handleProxyRestart` documents
      // (BLOCKING 1, PR #1039 R1).
      // eslint-disable-next-line custom/no-excessive-as-unknown -- read side-channel property; same as the write in spawnChild
      const handlerHost = oldChild as unknown as {
        _proxyCloseHandler?: (code: number | null, signal: NodeJS.Signals | null) => void;
      };
      const handler = handlerHost._proxyCloseHandler;
      if (handler) {
        oldChild.removeListener("close", handler);
      }

      this.tearDownPipes(oldChild);
      await this.killChild(oldChild);

      if (this.isShuttingDown) return;
      await this.spawnChild();
      // The replacement's pid is already logged by `spawnChild` ("Inner MCP
      // server spawned"), so this line carries only what that one cannot: which
      // pid was killed, and that the kill was a memory breach.
      log.debug("[mt#4112] Inner MCP server restarted after memory breach", { killedPid: pid });
    } catch (err) {
      // A failed respawn leaves the fresh child's own close handler in place if
      // one was attached, so the ordinary respawn path still applies; log and
      // let the watcher's next tick re-evaluate rather than exiting the proxy.
      log.error("[mt#4112] Failed to restart inner MCP server after memory breach", {
        killedPid: pid,
        error: (err as Error).message,
      });
    } finally {
      this.isRestartingForMemory = false;
    }
  }

  /**
   * Kill a child process gracefully: SIGTERM → SIGKILL after grace period.
   * Returns when the child has actually exited.
   */
  async killChild(child: ChildProcess): Promise<void> {
    return new Promise<void>((resolve) => {
      if (!child.pid || child.exitCode !== null) {
        resolve();
        return;
      }

      let resolved = false;
      const done = () => {
        if (!resolved) {
          resolved = true;
          resolve();
        }
      };

      const killTimeout = setTimeout(() => {
        if (!resolved) {
          log.debug("[proxy] Child did not exit on SIGTERM; sending SIGKILL");
          try {
            child.kill("SIGKILL");
          } catch {
            // Already dead.
          }
        }
      }, CHILD_SIGTERM_GRACE_MS);

      child.once("close", () => {
        clearTimeout(killTimeout);
        done();
      });

      try {
        child.kill("SIGTERM");
      } catch {
        clearTimeout(killTimeout);
        done();
      }
    });
  }

  /**
   * End the proxy: stop respawning, disarm the memory bound, end the child
   * gracefully, exit 0.
   *
   * One method for every "the proxy's reason to exist is gone" trigger — a
   * SIGTERM/SIGINT, or the upstream closing its end of the pipe (mt#5096) —
   * so the two paths cannot drift apart. Idempotent: `isShuttingDown` is set
   * first, and `onChildClose` reads it to exit rather than respawn when the
   * child's `close` lands before `killChild` resolves.
   *
   * Exit 0 on every trigger, including upstream EOF: a closed reader is a
   * normal way for a pipeline to end (the same reasoning as `installBrokenPipeGuard`
   * in `@minsky/shared/logger`), and the MCP spec's stdio shutdown sequence
   * has the client close stdin first and WAIT for the server to exit.
   */
  private async shutdown(trigger: string): Promise<void> {
    if (this.isShuttingDown) return;
    this.isShuttingDown = true;

    log.debug("[proxy] Shutting down", { trigger });

    // mt#4112: disarm before the kill below, so a tick landing mid-teardown
    // cannot start a restart of the child we are deliberately stopping.
    this.childMemoryWatcher?.stop();
    this.childMemoryWatcher = null;

    // `killChild` short-circuits when the child has already exited — which is
    // the usual case on upstream EOF, since the pipe propagates `end` to the
    // child's stdin and the inner server exits on it — and SIGTERM→SIGKILLs a
    // child that has not.
    if (this.child && this.child.pid) {
      await this.killChild(this.child);
    }

    process.exit(0);
  }

  /**
   * Install SIGTERM and SIGINT handlers — both route to {@link shutdown}.
   */
  private setupSignalHandlers(): void {
    proc.on("SIGTERM", () => void this.shutdown("SIGTERM"));
    proc.on("SIGINT", () => void this.shutdown("SIGINT"));
  }

  /**
   * Treat the upstream closing its end of the pipe as a shutdown (mt#5096).
   *
   * Without this the proxy never learns its client is gone. The pipe
   * propagates `end` to `child.stdin`, the inner server exits clean on
   * `stdin_close`, `onChildClose` classifies that as the staleness-exit shape
   * it exists to absorb, and respawns — into the same already-ended stdin.
   * Measured 2026-09-11 against a client that died without signaling: 38
   * full inner-server boots in ~25 s, each one creating a persistence
   * provider and rewriting the daemon-state file, with nothing to bound it
   * (clean exits are excluded from the crash-loop counter by design).
   *
   * The MCP spec's stdio shutdown is exactly this signal: the client closes
   * the server's stdin FIRST and waits for it to exit, sending SIGTERM only if
   * it does not. A spec-following client therefore paid one wasted respawn per
   * normal exit before this listener; one that dies without signaling paid the
   * loop. The ADR-038 shim already ends on `stdin` `end` (`src/mcp/shim/main.ts`).
   *
   * `once` on both `end` and `close`: `end` is the EOF; `close` follows it, and
   * on a stream destroyed without a clean EOF may be the only one of the two
   * that fires. {@link shutdown} is idempotent, so the second is a no-op.
   */
  private watchUpstreamStdin(): void {
    const stdin = proc.stdin as Readable;
    stdin.once("end", () => void this.shutdown("upstream stdin end"));
    stdin.once("close", () => void this.shutdown("upstream stdin close"));
  }

  /** For testing: expose internal state. */
  get currentChild(): ChildProcess | null {
    return this.child;
  }

  /** For testing: expose shutdown state. */
  get shuttingDown(): boolean {
    return this.isShuttingDown;
  }

  /**
   * For testing: crash-loop failures counted in the current window (mt#4112).
   *
   * Exposed because "a memory restart is not a crash" is a claim about this
   * counter specifically, and there is no other way to observe it. It is the
   * value compared against `MAX_CONSECUTIVE_FAILURES`.
   */
  get recentFailureCount(): number {
    return this.recentFailures.length;
  }
}

/**
 * Main entry point — called from the CLI subcommand.
 *
 * `start()` resolves after the initial spawn + readiness probe; failures
 * during that phase propagate as a rejected promise so the CLI surfaces
 * them with a non-zero exit code. After start succeeds, `waitForExit()`
 * blocks until the proxy process is terminated (SIGTERM, SIGINT, or
 * unrecoverable crash).
 */
export async function runProxy(options: ProxyOptions = {}): Promise<void> {
  const proxy = new MinskyStdioProxy(options);
  await proxy.start();
  await proxy.waitForExit();
}
