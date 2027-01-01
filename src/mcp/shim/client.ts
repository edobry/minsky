/**
 * HTTP forwarding client for `minsky mcp shim` (mt#3812).
 *
 * Owns three protocol edges the mt#3884 Rust spike deliberately left
 * unfinished (per this task's spec BLOCKING section):
 *
 *  1. **Cold-start retry-with-backoff.** mt#3811 measured that a tool call
 *     landing while the daemon is down (nothing listening) surfaces a hard
 *     failure into the model's turn with no client-side retry — cold start
 *     is ~5.1s median, and that window is real on every daemon restart.
 *     `send()` retries a refused connection during a bounded window. A reset
 *     before the first response header still leaves delivery uncertain.
 *  2. **Transparent session re-establishment.** A daemon restart mints a
 *     fresh `Mcp-Session-Id`; the shim's cached id then gets a 404
 *     "Session not found" from the new process. `send()` replays the
 *     client's own cached `initialize` (and `notifications/initialized`)
 *     against the daemon to mint a new session, then resends the original
 *     message — all inside the same bounded window, invisible to the
 *     client.
 *  3. **No silent drops on HTTP failure.** A failure that survives the
 *     retry window throws `DaemonRequestError` instead of vanishing; the
 *     caller (main.ts) turns that into a JSON-RPC error response frame.
 *
 * @see docs/architecture/adr-038-local-shared-mcp-daemon-architecture.md §Question 1, §Question 4
 * @see https://app.notion.com/p/439937f03cb4813ba2e1f2e644310b80 §N-scale (mt#3811)
 */

import { SseEventReader } from "./sse";
import { safeTruncate } from "@minsky/shared/safe-truncate";
import { deploymentWaitMs, type JsonRpcMessage } from "./protocol";

/**
 * Total wall-clock budget for one logical send() call, including any
 * session re-establishment round trip. mt#3811 measured cold start at
 * ~5.1s median; this gives roughly 3x margin so a slow restart doesn't
 * surface a client-visible failure.
 */
export const RETRY_WINDOW_MS = 15_000;

/** Delay between connection-refused retries. */
export const RETRY_INTERVAL_MS = 250;

/**
 * The largest `timeoutSeconds` any MCP tool's schema accepts (mt#4455).
 *
 * `session_pr_wait-for-review` and `session_pr_drive` both declare
 * `z.number().int().min(1).max(1800)` in
 * `src/adapters/shared/commands/session/session-parameters.ts`. That ceiling —
 * not any observed typical — is what `REQUEST_TIMEOUT_MS` below must clear,
 * because it is the longest a CALLER is permitted to ask the daemon to work.
 *
 * `client.test.ts` probes the real schema behaviorally rather than trusting
 * this copy, so raising the schema's `.max()` without raising the bound below
 * fails loudly instead of silently clipping legitimate waits.
 */
export const MAX_TOOL_WAIT_SECONDS = 1800;

/**
 * Margin between the longest legitimate server-side wait and the transport
 * bound: enough for the request/response round trip, the daemon's own final
 * authoritative re-check (`FINAL_CHECK_DEADLINE_MS`, 10s), and scheduling
 * slack, without being so wide that the bound stops meaning anything.
 */
export const REQUEST_TIMEOUT_MARGIN_SECONDS = 120;

/**
 * The longest a single in-flight POST may go without a message from the daemon
 * (mt#4450, resized mt#4455, made a limit on silence in mt#5880).
 *
 * Distinct from `RETRY_WINDOW_MS` above, which bounds how long `send()` keeps
 * RETRYING a refused connection and does nothing about a request that has
 * already been accepted and never answers. Before mt#4450 such a request rode
 * whatever default the runtime happened to apply — a value we neither chose,
 * documented, nor could reason about, and which surfaced to the agent as the
 * bare string "The operation timed out."
 *
 * ## Why it is derived rather than picked
 *
 * mt#4450 set this to a flat 600_000 (ten minutes), sized against mem#1120's
 * measured 150-315s band for `session_commit`. That number was real and the
 * reference class was wrong: `session_commit` is a long-RUNNING call, and what
 * this bound must not clip is a long-WAITING call whose budget the CALLER
 * chooses. `session_pr_wait-for-review` accepts up to 1800s, so a 600s bound
 * killed a legitimate 30-minute review wait at ten minutes — and reported it as
 * a transport failure, which reads exactly like reviewer silence and is the
 * documented lead-in to the bypass-merge ladder.
 *
 * So the value is a stated function of the inner budget's declared ceiling
 * rather than an independent guess. This is `decision-defaults §Thresholds`'s
 * ceiling case: when a threshold bounds work whose own budget is
 * caller-specified, the binding constraint is that budget's declared MAXIMUM.
 *
 * ## Why it limits silence and not the whole call
 *
 * `session_pr_drive` may wait 1800s for the review and then, by default, 600s
 * for the checks. An absolute bound would cut that healthy call at 1920s while
 * it reports progress. So every message from the daemon starts the time again.
 *
 * Messages count, bytes do not: the daemon's MCP library writes a `: keepalive`
 * comment every 15s on every open stream, also while the tool behind it is
 * stuck. A bound on bytes would never fire.
 *
 * The bound on the whole call belongs to the client that made it. Claude Code
 * has one (`MCP_TOOL_TIMEOUT`, about 28 hours unless it is set).
 *
 * ## Known residue
 * A sequential post-merge watch gets one window per resolved service, even with no
 * caller token. Only a matching service start resets it. Each window allows at least
 * 1800s plus 120s for transport, versus 60s on the daemon. Longer declared per-service
 * waits use chunks of at most 2^31-1 ms. Independent client timeouts (including Codex)
 * can still end the call earlier. Other calls without progress remain limited to 1920s.
 * This is a backstop, NOT the fix for the mt#4450 deadlock — that is the
 * capability narrowing in `capabilities.ts`. A backstop that fires is still a
 * defect worth chasing; it just fails in a way that names itself.
 */
export const REQUEST_TIMEOUT_MS = (MAX_TOOL_WAIT_SECONDS + REQUEST_TIMEOUT_MARGIN_SECONDS) * 1000;

export class ConnectionRefusedError extends Error {}
export class SessionNotFoundError extends Error {
  constructor(
    message: string,
    readonly retryAt = 0
  ) {
    super(message);
  }
}
/**
 * What went wrong, as a value rather than a prose message (mt#4466).
 *
 * Every failure below already carried a distinguishing MESSAGE; what it lacked
 * was anything a caller could branch on, so `main.ts` prefixed all of them with
 * the same `daemon request failed:` and the top-level string an agent reads was
 * identical for opposite conditions. During mem#1120 R2 that made a pool wedge
 * read as a broken transport, and two `/mcp` reconnects were spent on the wrong
 * process before the topology was understood.
 *
 * - `unreachable` — nothing answered, through the whole retry window. The daemon
 *   is down, was never started, or is restarting more slowly than the window.
 * - `connection-lost` — it ACCEPTED the request and the connection died before
 *   the response was complete. See below; this is the common one locally.
 * - `timeout` — the local silence timer fired. Without response headers,
 *   delivery is still unconfirmed even after the whole interval.
 * - `http-error` — it answered, with a failure status.
 * - `session-lost` — its session went away and re-initialization failed.
 * - `unknown` — anything else, including a shim-internal fault.
 *
 * `connection-lost` exists because the ONE thing an agent most often hits was
 * the one thing this taxonomy could not express (mt#4828). The daemon exits by
 * design whenever the repo's HEAD moves (`staleness_exit`, mt#1315), and under
 * active merging it does so every few minutes. A call that is open at that
 * moment has its socket torn down mid-response — and until mt#4828 that landed
 * on `unknown`, whose rendering is the bare `daemon request failed`, because
 * the body read in `postOnce` sat outside every `catch` (so it was never
 * wrapped in a `DaemonRequestError` at all). The caller saw a message naming
 * no cause for what is the single most predictable failure in the system.
 *
 * It is deliberately NOT called `restarted`. From the shim, a by-design
 * staleness exit, a crash, an OOM kill and a `SIGTERM` are indistinguishable —
 * all four sever an accepted request the same way, and the shim holds no
 * evidence separating them. The name states what was OBSERVED (the connection
 * died mid-response), and the rendering names the by-design restart as the
 * LIKELY cause without asserting it. Bounding the claim to the channel actually
 * checked is `claim-confidence.mdc`; the daemon-side cause is the disconnect
 * log's job, not the shim's.
 */
export type DaemonFailureKind =
  | "unreachable"
  | "connection-lost"
  | "timeout"
  | "http-error"
  | "session-lost"
  | "unknown";

export class DaemonRequestError extends Error {
  readonly kind: DaemonFailureKind;
  constructor(message: string, kind: DaemonFailureKind = "unknown") {
    super(message);
    this.kind = kind;
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Render a shim failure so its TOP-LEVEL text names the condition (mt#4466).
 *
 * `main.ts` used to prefix every failure with `daemon request failed:`, so the
 * first line an agent read was identical whether nothing was listening or the
 * daemon had accepted the request and gone quiet — two conditions whose remedies
 * are opposites. The detail already differed; nothing surfaced it, and a reader
 * scanning a tool error sees the prefix.
 *
 * Each kind also carries the NEXT ACTION, because the reader is an agent mid-task
 * whose other MCP calls are probably failing too — and because "there is no
 * command for this" was true until this same task added one.
 */
export function daemonFailureKindOf(err: unknown): DaemonFailureKind {
  return err instanceof DaemonRequestError ? err.kind : "unknown";
}

export function describeDaemonFailure(err: unknown): { summary: string; detail: string } {
  const detail = errorMessage(err);
  if (err instanceof UnconfirmedDeliveryError) {
    return {
      summary:
        "daemon delivery unconfirmed. The request may have taken effect. VERIFY STATE before re-issuing",
      detail,
    };
  }
  const kind: DaemonFailureKind = daemonFailureKindOf(err);
  switch (kind) {
    case "unreachable":
      return {
        summary:
          "daemon unreachable (nothing answered through the retry window) — it is down, was " +
          "never started, or restarted more slowly than the window; run `minsky mcp status` " +
          "via the CLI, which does not go through this transport. To start one, use a " +
          "harness-backgrounded `exec minsky mcp start --local-daemon` — a detached " +
          "`nohup ... &` self-exits within seconds once its parent shell dies (mt#3764)",
        detail,
      };
    case "connection-lost":
      return {
        summary:
          "daemon connection lost mid-response — the request WAS accepted and may have taken " +
          "effect, so VERIFY STATE before re-issuing (re-running a write could apply it " +
          "twice). Most often the by-design staleness restart, which fires whenever the " +
          "repo's HEAD moves; the daemon is usually already back, so the retry normally " +
          "succeeds. `minsky mcp status` via the CLI confirms it is serving again",
        detail,
      };
    case "timeout":
      return {
        summary:
          "daemon reachable but did not answer (the request was accepted, then went quiet) — " +
          "this is NOT a transport failure; the daemon is stuck or its connection pool is " +
          "exhausted. The call may still take effect, so VERIFY STATE before re-issuing. Run " +
          "`minsky mcp status` via the CLI to see live pool reachability",
        detail,
      };
    case "http-error":
      return { summary: "daemon answered with an error response", detail };
    case "session-lost":
      return {
        summary:
          "daemon session lost and could not be re-established (the daemon likely restarted)",
        detail,
      };
    default:
      return { summary: "daemon request failed", detail };
  }
}

/**
 * The runtime can report an abort independently of this request's timer.
 * Only our own aborted signal establishes that the silence interval expired.
 */
function isRequestTimeout(err: unknown, signal: AbortSignal): boolean {
  const name = (err as { name?: unknown } | null)?.name;
  return signal.aborted && (name === "TimeoutError" || name === "AbortError");
}

/** A signal that aborts once `ms` pass without a `restart()`. */
function startSilenceLimit(ms: number) {
  const controller = new AbortController();
  const maxDelayMs = 2_147_483_647;
  let timer: ReturnType<typeof setTimeout>;
  function arm(remaining: number) {
    const delay = Math.min(maxDelayMs, remaining);
    timer = setTimeout(() => {
      if (remaining > delay) arm(remaining - delay);
      else
        controller.abort(new DOMException("The daemon sent no message in time.", "TimeoutError"));
    }, delay);
  }
  arm(ms);
  return {
    signal: controller.signal,
    get durationMs() {
      return ms;
    },
    restart: (duration = ms) => {
      clearTimeout(timer);
      ms = duration;
      arm(ms);
    },
    stop: () => clearTimeout(timer),
  };
}
type SilenceLimit = ReturnType<typeof startSilenceLimit>;
type Connection = { id: string | null };

export interface DaemonClientOptions {
  /** Daemon MCP endpoint, e.g. http://127.0.0.1:48765/mcp. */
  url: string;
  /** Static bearer token, or null when running against an unauthenticated dev daemon. */
  authToken: string | null;
  /** Injected for tests. Defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  /** Injected for tests. Defaults to a real setTimeout-based sleep. */
  sleep?: (ms: number) => Promise<void>;
  /** Injected for tests. Defaults to writing to stderr. */
  onLog?: (line: string) => void;
  /** Injected for tests. Defaults to RETRY_WINDOW_MS. */
  retryWindowMs?: number;
  /** Injected for tests. Defaults to RETRY_INTERVAL_MS. */
  retryIntervalMs?: number;
  /** Injected for tests. Defaults to REQUEST_TIMEOUT_MS. */
  requestTimeoutMs?: number;
  /** Optional extra restriction on retrying a refused connection. */
  isConnectionRefused?: (err: unknown) => boolean;
}

class UnconfirmedDeliveryError extends DaemonRequestError {}

/** Only a refusal proves that the server could not have processed the request. */
export function DEFAULT_IS_CONNECTION_REFUSED(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const cause = "cause" in err ? err.cause : undefined;
  const causeCode = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
  const code = "code" in err ? err.code : causeCode;
  if (code !== undefined) return code === "ECONNREFUSED" || code === "ConnectionRefused";
  // Some fetch implementations surface only the connect error as a TypeError.
  return err instanceof TypeError && /^(?:fetch failed: )?connect ECONNREFUSED$/.test(err.message);
}

/** Only the daemon's explicit rejection before dispatch permits re-initialization. */
function rejectedSession(body: string): boolean {
  try {
    const reply: JsonRpcMessage | null = JSON.parse(body);
    return (
      reply?.jsonrpc === "2.0" &&
      (reply.id === null || reply.id === undefined) &&
      reply.result === undefined &&
      reply.method === undefined &&
      reply.error?.code === -32001 &&
      reply.error.message === "Session not found"
    );
  } catch {
    // intentional-swallow: an unrecognized response is an ordinary HTTP failure.
    return false;
  }
}

/**
 * Per-conversation client to the shared MCP HTTP daemon. One instance per
 * shim process — the `Mcp-Session-Id` and negotiated protocol version it
 * tracks are conversation-scoped state.
 */
export class DaemonClient {
  // A fresh connection can make its initial protocol request. Null means a
  // previously established connection failed and needs a new handshake.
  private connection: Connection | null = { id: null };
  private recovery?: Promise<boolean>;
  private recoveryInFlight = false;
  /** Latest caller deadline participating in the in-flight recovery attempt. */
  private recoveryDeadline = 0;
  /** When true, the last recovery attempt failed for a reason that must not be retried. */
  private recoveryDefinitiveFailure = false;
  /** In-flight handshake POST silence (never extended when later waiters join). */
  private handshakeSilence: SilenceLimit | null = null;
  private nextHandshakeAt = 0;
  private closed = false;
  private protocolVersion: string | null = null;
  private lastInitializeRequest: JsonRpcMessage | null = null;
  private lastInitializedNotification: JsonRpcMessage | null = null;

  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (line: string) => void;
  private readonly retryWindowMs: number;
  private readonly retryIntervalMs: number;
  private readonly requestTimeoutMs: number;

  constructor(private readonly opts: DaemonClientOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.log = opts.onLog ?? ((line) => process.stderr.write(`${line}\n`));
    this.retryWindowMs = opts.retryWindowMs ?? RETRY_WINDOW_MS;
    this.retryIntervalMs = opts.retryIntervalMs ?? RETRY_INTERVAL_MS;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  /** Currently-tracked Mcp-Session-Id, or null before the first initialize. */
  get sessionId(): string | null {
    return this.connection?.id ?? null;
  }

  /**
   * Record a frame the shim may need to REPLAY against the daemon after a
   * session loss. It never mutates the message.
   *
   * **Pass the frame exactly as it will be SENT, not as it arrived** (mt#4450).
   * Whatever is stored here is what `reinitialize()` re-sends verbatim, so this
   * is not a diagnostic record of client input — it is the recovery copy, and
   * it has to be byte-identical to what the daemon negotiated the first time.
   * `handleLine` transforms `initialize` before sending (`capabilities.ts`
   * removes capabilities this transport cannot service), so observing the raw
   * inbound frame instead would re-advertise a capability the connection cannot
   * honor on the first reconnect, silently undoing that fix at the moment
   * nobody is watching.
   *
   * This docstring previously said "call this for EVERY inbound frame before
   * forwarding it." That was accurate while the shim forwarded everything
   * untouched; it is the sentence a reader would have followed straight into
   * the bug, which is why it is corrected here rather than merely amended at
   * the call site.
   */
  observeInbound(msg: JsonRpcMessage): void {
    if (msg.method === "initialize") {
      this.lastInitializeRequest = msg;
      const params = msg.params as Record<string, unknown> | undefined;
      if (params && typeof params["protocolVersion"] === "string") {
        this.protocolVersion = params["protocolVersion"] as string;
      }
    } else if (msg.method === "notifications/initialized") {
      this.lastInitializedNotification = msg;
    }
  }

  /**
   * Send one JSON-RPC message to the daemon and yield every JSON-RPC message
   * its response carries, each as soon as it arrives (mt#5880): progress first,
   * the reply last. The request goes out when the caller starts reading.
   *
   * Throws `DaemonRequestError` if the retry/re-init window is exhausted
   * without a successful response, or if the response ends without a reply —
   * the caller is responsible for turning that into a client-visible error
   * frame rather than dropping the message. Never throws once it has yielded
   * the reply, so one request cannot get two answers.
   */
  async *send(msg: JsonRpcMessage): AsyncGenerator<JsonRpcMessage> {
    const deadline = Date.now() + this.retryWindowMs;
    yield* this.sendWithRetry(msg, deadline);
  }

  /** Best-effort DELETE of the current session, for graceful shim shutdown. */
  async closeSession(): Promise<void> {
    this.closed = true;
    const id = this.sessionId;
    this.connection = null;
    if (!id) return;
    const headers: Record<string, string> = { "mcp-session-id": id };
    if (this.opts.authToken) headers["authorization"] = `Bearer ${this.opts.authToken}`;
    try {
      await this.fetchImpl(this.opts.url, { method: "DELETE", headers });
    } catch (err) {
      // Best-effort only — the daemon's idle reaper is the backstop per the
      // mt#3812 spec's Scope section. Never let a failed DELETE block shutdown.
      this.log(`[shim] session close request failed (non-fatal): ${errorMessage(err)}`);
    }
  }

  /** Retry only a request the daemon rejected before accepting it. */
  private async *sendWithRetry(
    msg: JsonRpcMessage,
    deadline: number,
    handshake?: Connection
  ): AsyncGenerator<JsonRpcMessage> {
    const useRecoveryDeadline = handshake !== undefined;
    let retried = false;
    for (;;) {
      if (this.closed) throw new DaemonRequestError("shim is closing", "session-lost");
      const connection = handshake ?? this.connection;
      if (!connection) {
        // A failed handshake leaves the client disconnected. The next caller
        // starts a fresh attempt. Concurrent callers wait for the same result.
        if (!(await this.waitForRecovery(deadline)) || Date.now() >= deadline) {
          throw new DaemonRequestError(
            "daemon session lost and re-initialize failed",
            "session-lost"
          );
        }
        continue;
      }
      try {
        yield* this.postOnce(msg, connection, useRecoveryDeadline);
        return;
      } catch (err) {
        if (err instanceof ConnectionRefusedError) {
          const budget = useRecoveryDeadline ? this.recoveryDeadline : deadline;
          const remaining = budget - Date.now();
          if (remaining > 0) {
            this.log(`[shim] daemon unreachable, retrying: ${err.message}`);
            await this.sleep(Math.min(this.retryIntervalMs, remaining));
            // Keep the final attempt at the deadline, but a delayed timer can wake later.
            if (Date.now() <= budget) continue;
          }
          throw new DaemonRequestError(
            `daemon unreachable after ${this.retryWindowMs}ms retry window: ${err.message}`,
            "unreachable"
          );
        }

        if (err instanceof SessionNotFoundError && !handshake && msg.method !== "initialize") {
          // Only the connection used on this POST can have been lost. Another
          // caller may already have finished (or failed) its replacement.
          const stale = this.connection !== connection;
          if (!stale) {
            this.connection = null;
            this.nextHandshakeAt = err.retryAt;
          }
          if (retried || Date.now() >= deadline || (stale && !this.connection && !this.recovery)) {
            throw new DaemonRequestError("daemon session lost during recovery", "session-lost");
          }
          retried = true;
          continue;
        }
        throw err;
      }
    }
  }

  private async waitForRecovery(deadline: number): Promise<boolean> {
    this.recoveryDeadline = Math.max(this.recoveryDeadline, deadline);
    try {
      for (;;) {
        if (Date.now() >= deadline) return false;
        if (!this.recovery) {
          this.recoveryInFlight = true;
          this.recovery = this.reinitialize().finally(() => {
            this.recovery = undefined;
            this.recoveryInFlight = false;
            this.handshakeSilence = null;
          });
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) return false;
        const limit = startSilenceLimit(remaining);
        try {
          const expired = new Promise<boolean>((resolve) => {
            limit.signal.addEventListener("abort", () => resolve(false), { once: true });
          });
          const ok = await Promise.race([this.recovery, expired]);
          if (ok) return true;
          if (this.recoveryInFlight) {
            if (Date.now() < deadline) continue;
            return false;
          }
          if (this.recoveryDefinitiveFailure) return false;
          if (Date.now() < deadline && Date.now() < this.recoveryDeadline) continue;
          return false;
        } finally {
          limit.stop();
        }
      }
    } finally {
      if (Date.now() >= this.recoveryDeadline) this.recoveryDeadline = 0;
    }
  }

  /** Publish a replacement only after its own matching reply and notification. */
  private async reinitialize(): Promise<boolean> {
    this.recoveryDefinitiveFailure = false;
    if (!this.lastInitializeRequest || Date.now() >= this.recoveryDeadline) {
      this.recoveryDefinitiveFailure = true;
      return false;
    }
    // A retiring daemon is still listening while it flushes the final replies.
    // All waiters share this delay, and it consumes the original retry budget.
    if (this.nextHandshakeAt >= this.recoveryDeadline) {
      this.recoveryDefinitiveFailure = true;
      return false;
    }
    const delay = this.nextHandshakeAt - Date.now();
    if (delay > 0) {
      await this.sleep(delay);
      if (this.closed || Date.now() < this.nextHandshakeAt || Date.now() >= this.recoveryDeadline) {
        this.recoveryDefinitiveFailure = true;
        return false;
      }
    }
    this.log("[shim] daemon session lost (likely restart); re-initializing");
    const candidate: Connection = { id: null };
    const replay = { ...this.lastInitializeRequest, id: `__shim_reinit_${Date.now()}` };
    try {
      let accepted = false;
      for await (const reply of this.sendWithRetry(replay, this.recoveryDeadline, candidate)) {
        if (!isReply(reply)) continue;
        if (accepted || reply.id !== replay.id || reply.error) {
          this.recoveryDefinitiveFailure = true;
          return false;
        }
        if (!reply.result || typeof reply.result !== "object" || Array.isArray(reply.result)) {
          this.recoveryDefinitiveFailure = true;
          return false;
        }
        accepted = true;
      }
      if (!accepted || !candidate.id || this.closed) {
        this.recoveryDefinitiveFailure = true;
        return false;
      }
      if (this.lastInitializedNotification) {
        const messages = this.postOnce(this.lastInitializedNotification, candidate, true);
        for await (const message of messages) {
          if (message.error) {
            this.recoveryDefinitiveFailure = true;
            return false;
          }
        }
      }
      if (this.closed || Date.now() >= this.recoveryDeadline) {
        this.recoveryDefinitiveFailure = true;
        return false;
      }
      this.connection = candidate;
      this.log("[shim] re-initialize succeeded; retrying original request");
      return true;
    } catch (err) {
      if (!(err instanceof UnconfirmedDeliveryError && err.kind === "timeout")) {
        this.recoveryDefinitiveFailure = true;
      }
      return false;
    }
  }

  private async *postOnce(
    msg: JsonRpcMessage,
    connection: Connection,
    recoveryHandshake = false
  ): AsyncGenerator<JsonRpcMessage> {
    const remaining = recoveryHandshake
      ? this.recoveryDeadline - Date.now()
      : this.requestTimeoutMs;
    if (remaining <= 0) throw new DaemonRequestError("recovery expired", "session-lost");
    const silence = startSilenceLimit(Math.min(this.requestTimeoutMs, remaining));
    if (recoveryHandshake) this.handshakeSilence = silence;
    try {
      yield* this.exchange(msg, silence, connection, recoveryHandshake);
    } finally {
      if (this.handshakeSilence === silence) this.handshakeSilence = null;
      silence.stop();
    }
  }

  private async *exchange(
    msg: JsonRpcMessage,
    silence: SilenceLimit,
    connection: Connection,
    handshake: boolean
  ): AsyncGenerator<JsonRpcMessage> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (this.opts.authToken) headers["authorization"] = `Bearer ${this.opts.authToken}`;
    if (connection.id) headers["mcp-session-id"] = connection.id;
    if (this.protocolVersion) headers["mcp-protocol-version"] = this.protocolVersion;

    // Request a boundary signal on this POST only. Keep the original frame for
    // retries and never expose a shim-owned token to the caller.
    const params = msg.params;
    const waitMs =
      msg.method === "tools/call" ? deploymentWaitMs(params?.name, params?.arguments) : undefined;
    const meta = params?._meta as Record<string, unknown> | undefined;
    const privateToken =
      waitMs !== undefined && meta?.progressToken === undefined ? crypto.randomUUID() : undefined;
    const token = privateToken ?? meta?.progressToken;
    const wire =
      privateToken === undefined
        ? msg
        : {
            ...msg,
            params: { ...params, _meta: { ...meta, progressToken: privateToken } },
          };

    let response: Response;
    try {
      response = await this.fetchImpl(this.opts.url, {
        method: "POST",
        headers,
        body: JSON.stringify(wire),
        signal: silence.signal,
      });
    } catch (err) {
      // A reset can follow delivery even when the response never started.
      if (isRequestTimeout(err, silence.signal)) {
        throw new UnconfirmedDeliveryError(
          `daemon never answered within ${silence.durationMs}ms. Delivery is unconfirmed`,
          "timeout"
        );
      }
      if (!DEFAULT_IS_CONNECTION_REFUSED(err) || this.opts.isConnectionRefused?.(err) === false) {
        throw new UnconfirmedDeliveryError(errorMessage(err));
      }
      throw new ConnectionRefusedError(errorMessage(err));
    }

    const sid = response.headers.get("mcp-session-id");
    if (response.ok && sid && msg.method === "initialize") connection.id = sid;

    if (response.status === 404) {
      const bodyText = await response.text().catch(() => "");
      // Disambiguate "session not found" (retryable via re-init) from a
      // genuinely wrong URL (not retryable — would loop forever) by body
      // shape: the server's JSON-RPC -32001 error code, per src/mcp/server.ts.
      if (rejectedSession(bodyText)) {
        const seconds = response.headers.get("retry-after") ?? "0";
        const retryAt = Date.now() + Number(seconds) * 1000;
        if (!/^\d+$/.test(seconds) || !Number.isSafeInteger(retryAt)) {
          throw new DaemonRequestError("invalid Retry-After on an expired transport", "http-error");
        }
        throw new SessionNotFoundError(bodyText, retryAt);
      }
      throw new DaemonRequestError(
        `daemon returned 404: ${safeTruncate(bodyText, 200, "head")}`,
        "http-error"
      );
    }

    if (!response.ok) {
      const bodyText = await response.text().catch(() => "");
      throw new DaemonRequestError(
        `daemon returned HTTP ${response.status}: ${safeTruncate(bodyText, 200, "head")}`,
        "http-error"
      );
    }

    // mt#4828: the body read is a SECOND severance point. `fetch()` resolves as
    // soon as the response HEADERS arrive, so a daemon that dies while streaming
    // the body throws HERE, not at the `fetch()` above.
    //
    // Headers confirm receipt. A reset before headers leaves it unknown.
    // Either way, the request may have taken effect.
    let replied = false;
    try {
      for await (const message of readMessages(response)) {
        // A POST carries one caller's request. A stray reply must neither reach
        // a different caller nor keep this one's silence timer alive. Recovery
        // checks its full handshake separately, including duplicate replies.
        if (!handshake && expectsReply(msg) && message.method === undefined) {
          if (replied || !answersRequest(message, msg)) continue;
        }
        if (waitMs === undefined) {
          if (!handshake) silence.restart();
        } else if (
          message.method === "notifications/progress" &&
          message.params?.progressToken === token &&
          message.id === undefined
        ) {
          silence.restart(
            this.opts.requestTimeoutMs ??
              Math.max(REQUEST_TIMEOUT_MS, waitMs + REQUEST_TIMEOUT_MARGIN_SECONDS * 1000)
          );
          if (privateToken !== undefined) continue;
        }
        replied ||= isReply(message);
        yield message;
      }
    } catch (err) {
      if (replied) {
        this.log(`[shim] response stream failed after the reply (ignored): ${errorMessage(err)}`);
        return;
      }
      if (isRequestTimeout(err, silence.signal)) throw this.silenceError(silence.durationMs);
      if (err instanceof SyntaxError) throw err;
      // Losing the response does not undo the operation.
      // The shim cannot narrow this by asking whether THIS tool is idempotent:
      // that requires reading tool names and arguments, which is exactly the
      // coupling to application schema that ADR-038's thin-shim posture rules
      // out. So the honest move is to surface the ambiguity to the caller, who
      // does know what it asked for, rather than resolve it here by guessing.
      // The rendering in `describeDaemonFailure` tells them to verify state
      // before re-issuing.
      throw new DaemonRequestError(
        `daemon connection lost while reading the response (the request was ` +
          `accepted and may have taken effect): ${errorMessage(err)}`,
        "connection-lost"
      );
    }

    // mt#5879: a stream the daemon closes cleanly ends like a complete one, only with no reply in
    // it. Returning that as success writes nothing to the client, which then waits for its own
    // limit (30 minutes under Claude Code). Not retried, for the same reason as above.
    if (expectsReply(msg) && !replied) {
      throw new DaemonRequestError(
        "daemon closed the response stream without replying (the request was accepted " +
          "and may have taken effect)",
        "connection-lost"
      );
    }
  }

  private silenceError(durationMs: number): DaemonRequestError {
    return new DaemonRequestError(
      `daemon sent no message for ${durationMs}ms (request was accepted, then never ` +
        `answered — not a connection failure; it may have taken effect)`,
      "timeout"
    );
  }
}

/** The messages of one response body, each as soon as it is complete. */
async function* readMessages(response: Response): AsyncGenerator<JsonRpcMessage> {
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream")) {
    const bodyText = await response.text();
    if (!bodyText.trim()) return;
    const parsed = JSON.parse(bodyText) as JsonRpcMessage | JsonRpcMessage[];
    yield* Array.isArray(parsed) ? parsed : [parsed];
    return;
  }

  const decoder = new TextDecoder();
  const events = new SseEventReader();
  for await (const chunk of response.body ?? []) {
    for (const data of events.push(decoder.decode(chunk, { stream: true }))) {
      yield JSON.parse(data) as JsonRpcMessage;
    }
  }
}

/** A request has a method and an id; a notification or a client's own reply does not. */
function expectsReply(msg: JsonRpcMessage): boolean {
  return typeof msg.method === "string" && msg.id !== undefined && msg.id !== null;
}

function answersRequest(message: JsonRpcMessage, request: JsonRpcMessage): boolean {
  if (message.id !== request.id) return false;
  if (message.error === undefined) return message.result !== undefined;
  return (
    message.result === undefined &&
    Number.isInteger(message.error?.code) &&
    typeof message.error?.message === "string"
  );
}

/** A possible response, including one the handshake must reject. */
function isReply(message: JsonRpcMessage): boolean {
  return message.method === undefined && message.id !== undefined;
}
