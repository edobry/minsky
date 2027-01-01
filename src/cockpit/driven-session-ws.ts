/**
 * Cockpit driven-session WebSocket channel (mt#2750, Rung 2A).
 *
 * Attaches to the daemon's underlying `http.Server` `"upgrade"` event — WS
 * upgrades are plain HTTP GETs carrying `Connection: Upgrade`, handled by a
 * listener on the raw server, NOT by anything mounted on the Express `app`
 * (Express never sees an upgrade request unless something explicitly wires
 * it in). Gated to `/api/driven-session/:id/ws`.
 *
 * Library choice (mt#2750 spec's "pick one, justify" note): uses the `ws`
 * npm package (already a direct dependency — see package.json) rather than
 * Bun's native `Bun.serve({ websocket })` upgrade path. The cockpit daemon is
 * an Express app bound via `app.listen()` / `http.createServer(app).listen()`
 * (see start-command.ts) — Bun's native WS upgrade is a property of
 * `Bun.serve()`'s own fetch handler and does not compose with an
 * already-created `node:http` `Server`/Express app without restructuring the
 * whole daemon bootstrap onto `Bun.serve()`. `ws`'s `{ noServer: true }` +
 * `server.on("upgrade", ...)` + `wss.handleUpgrade(...)` pattern attaches
 * cleanly to the EXISTING `http.Server`, so the rest of the daemon
 * (Express routes, SSE broker, sweepers) is untouched.
 *
 * Auth (mt#2538 — consumed here, not reinvented): validates the SAME bearer
 * token / `minsky_cockpit` cookie the mutation-auth middleware checks, via
 * the shared `isValidCockpitAuth`/`isHostAllowed` predicates exported from
 * ./auth.ts. An unauthenticated or disallowed-Host upgrade is refused before
 * the WS handshake completes — this channel is remote command execution
 * (operator input is forwarded straight to a genuine `claude` process's
 * stdin), so it gets the same posture as every mutation endpoint.
 *
 * Wired from src/commands/cockpit/start-command.ts — the LOCAL cockpit
 * daemon entrypoint only. Never attached for the Railway `isPublicDeployment`
 * entrypoint (services/cockpit/src/server.ts) — see
 * ./routes/driven-sessions.ts's docblock for why spawning a genuine `claude`
 * binary has no meaning there.
 *
 * @see mt#2750 — this module
 * @see ./driven-session-host.ts — the registry + spawn/parse/input logic this attaches to
 * @see ./auth.ts — mt#2538 auth primitives consumed here
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { HARNESS_KIND_CODEX } from "@minsky/domain/storage/schemas/driven-session-defaults";
import { DEFAULT_DEADLINE_MS, nodeLocalFs } from "@minsky/domain/capacity/live";
import { findCodexRollout } from "@minsky/domain/capacity/local-sources";
import type { IncomingMessage, Server } from "http";
import type { Duplex } from "stream";
import { WebSocketServer, type WebSocket } from "ws";
import { log } from "@minsky/shared/logger";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { isHostAllowed, isRequestOriginAllowed, isValidCockpitAuth } from "./auth";
import {
  drivenSessionRegistry,
  sendDrivenSessionInput,
  stopDrivenSession,
  buildReconnectingDrivenSessionRecord,
  type DrivenSessionRecord,
  type DrivenSessionRegistry,
  type DrivenSessionSubscriber,
} from "./driven-session-host";
import { isResumableCrash, orchestrateDrivenSessionResume } from "./driven-session-launch";

/** Matches `/api/driven-session/<id>/ws` (id is a path segment — no further slashes). */
const WS_PATH_PATTERN = /^\/api\/driven-session\/([^/]+)\/ws$/;

/** WebSocket subprotocol a client offers to opt in to targeted drafts. */
const DRAFT_PROTOCOL = "minsky.drafts.v1";
/** Reserved for draft control frames: a client frame typed with it is never operator text. */
const DRAFT_FRAME_PREFIX = "minsky_draft_";
const DRAFT_TARGET_TYPE = `${DRAFT_FRAME_PREFIX}target`;
const DRAFT_INPUT_TYPE = `${DRAFT_FRAME_PREFIX}input`;
const DRAFT_LAUNCH_TYPE = `${DRAFT_FRAME_PREFIX}launch`;
const DRAFT_RECEIPT_TYPE = `${DRAFT_FRAME_PREFIX}receipt`;

/**
 * Choose the subprotocol to confirm. Without the drafts protocol this returns
 * the first one offered, which is what `ws` does when no chooser is given.
 */
function selectSubprotocol(offered: Set<string>): string | false {
  if (offered.has(DRAFT_PROTOCOL)) return DRAFT_PROTOCOL;
  return offered.values().next().value ?? false;
}

export interface AttachDrivenSessionWebSocketOptions {
  /** The cockpit daemon's bearer token (mt#2538 — same value `getOrCreateCockpitToken()` returns). */
  token: string;
  /** The Host-header allowlist (mt#2538 — same set `buildAllowedHosts(host)` returns). */
  allowedHosts: Set<string>;
  /** Operator-trusted HTTPS origins (mt#5617) — same resolved set the HTTP mutation guard uses. */
  trustedHttpsOrigins?: ReadonlySet<string>;
  /** Override the registry (tests use a hermetic instance; production uses the shared singleton). */
  registry?: DrivenSessionRegistry;
  /** Isolate fixture rollouts from the service account's Codex home. */
  codexSessionsRoot?: string;
  /** Override the restart-recovery orchestration (tests avoid a real Postgres round-trip). */
  orchestrateResume?: typeof orchestrateDrivenSessionResume;
}

/**
 * Attach the driven-session WS upgrade handler to `server`. Call ONCE per
 * `http.Server` — production calls this once from start-command.ts right
 * after the bind succeeds; each test constructs its own `http.Server` and
 * calls this once against it.
 *
 * A request whose path does NOT match `/api/driven-session/:id/ws` is left
 * untouched (the listener returns without writing to or destroying the
 * socket) so any OTHER upgrade handler attached to the same server — present
 * or future — still gets a chance to handle it.
 */
export function attachDrivenSessionWebSocket(
  server: Server,
  opts: AttachDrivenSessionWebSocketOptions
): WebSocketServer {
  const registry = opts.registry ?? drivenSessionRegistry;
  const orchestrateResume = opts.orchestrateResume ?? orchestrateDrivenSessionResume;
  const wss = new WebSocketServer({ noServer: true, handleProtocols: selectSubprotocol });
  // Opening Codex takes seconds. A second view that met the resume lock would run out of retries
  // before that, so views of one drive wait for the same attempt. The lock is for other processes.
  const attempts = new Map<string, Promise<UpgradeResolution>>();
  const resolveShared = (sessionId: string): Promise<UpgradeResolution> => {
    const running = attempts.get(sessionId);
    if (running) return running;
    const attempt = resolveDrivenSessionForUpgrade(sessionId, registry, orchestrateResume)
      .catch((err): UpgradeResolution => {
        log.error(`[driven-session] resume failed: ${getLoggableErrorSummary(err)}`);
        // A drive that crashed in this process can still be read.
        const crashed = isResumableCrash(registry.get(sessionId));
        return crashed ? { kind: "attach", record: crashed } : { kind: "locked" };
      })
      .finally(() => attempts.delete(sessionId));
    attempts.set(sessionId, attempt);
    return attempt;
  };

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const pathname = (req.url ?? "").split("?")[0] ?? "";
    const match = WS_PATH_PATTERN.exec(pathname);
    if (!match) return;

    if (!isHostAllowed(req.headers.host, opts.allowedHosts)) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }

    // Cross-origin defense (mt#2750 R1). The SPA authenticates this upgrade with
    // the `SameSite=Strict` cookie (a browser `WebSocket` cannot set an
    // `Authorization` header), and that cookie IS sent to a same-site
    // DIFFERENT-port origin — so without this check a malicious
    // `http://127.0.0.1:<other>` page could open an authenticated
    // command-execution channel. Enforce the SAME origin check the HTTP mutation
    // path uses (shared `isRequestOriginAllowed`); browsers send `Origin` on WS
    // upgrades, so it is enforceable here. Runs BEFORE the token check so a
    // cross-origin attempt is refused regardless of the cookie it carries.
    if (!isRequestOriginAllowed(req, opts.trustedHttpsOrigins)) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }

    if (!isValidCockpitAuth(req, opts.token)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    const sessionId = decodeURIComponent(match[1] ?? "");
    void resolveShared(sessionId).then((resolution) => {
      if (resolution.kind === "gone") {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
        return;
      }
      if (resolution.kind === "locked") {
        // Another process is already resuming this conversation (R1 delta
        // #1's cross-process lock lost the race) — a transient condition,
        // NOT "gone forever". 503 + Retry-After tells the client to retry
        // shortly rather than treating this as a dead session.
        socket.write("HTTP/1.1 503 Service Unavailable\r\nRetry-After: 2\r\n\r\n");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wireDrivenSessionSocket(ws, resolution.record, registry, opts.codexSessionsRoot);
      });
    });
  });

  return wss;
}

type UpgradeResolution =
  | { kind: "attach"; record: DrivenSessionRecord }
  | { kind: "locked" }
  | { kind: "gone" };

/**
 * Resolve what to attach the incoming WS upgrade to (mt#3038 restart
 * recovery — RFC minimal-first-slice step 3). Four cases:
 *
 *   - The in-memory registry already has a LIVE (non-`"reconnecting"`)
 *     record — the common case, attach directly, no persistence lookup.
 *   - The registry has no record, OR a `"reconnecting"` placeholder loaded
 *     at boot (R1 delta #6) — consult persistence via
 *     `orchestrateDrivenSessionResume`, which acquires the cross-process
 *     resume lock (R1 delta #1) before spawning `claude --resume`.
 *   - The registry has a Codex record that crashed with its conversation known.
 *     Reopening it is how the operator retries after repairing the sign-in, so
 *     it resumes too. If that fails, the old record stays for the next try.
 *   - The persisted row is `"unrecoverable"` (R1 delta #2 — deleted cwd,
 *     spawn-died-before-init, policy-blocked respawn) — attach anyway so the
 *     client gets the buffered transcript history, but mark/keep the
 *     in-memory record `"unrecoverable"` with its reason instead of ever
 *     spawning; the client (useDrivenSession) renders this read-only, never
 *     the crash card.
 */
async function resolveDrivenSessionForUpgrade(
  sessionId: string,
  registry: DrivenSessionRegistry,
  orchestrateResume: typeof orchestrateDrivenSessionResume = orchestrateDrivenSessionResume
): Promise<UpgradeResolution> {
  const existing = registry.get(sessionId);
  const crashed = isResumableCrash(existing);
  if (existing && existing.status !== "reconnecting" && !crashed) {
    return { kind: "attach", record: existing };
  }

  const outcome = await orchestrateResume(sessionId, { registry });
  switch (outcome.outcome) {
    case "resumed":
      return { kind: "attach", record: outcome.record };
    case "locked": {
      // Another process is reopening it. Show what is there. The next reload tries again.
      const now = crashed && registry.get(sessionId);
      return now ? { kind: "attach", record: now } : { kind: "locked" };
    }
    case "unrecoverable": {
      if (outcome.retryable) {
        // Only this socket sees the failure, so reopening the drive tries again. A crash, not
        // "unrecoverable", which the view labels as not resumable.
        const base = registry.get(sessionId);
        // The host keeps a resumable drive registered. Without one there is nothing to subscribe to.
        if (!base) return { kind: "locked" };
        const payload = {
          type: "minsky_error",
          message: outcome.reason,
          ...(base.harnessSessionId ? { sessionId: base.harnessSessionId } : {}),
        };
        const failure = {
          seq: base.eventLog.length,
          receivedAt: new Date().toISOString(),
          payload,
        };
        const record: DrivenSessionRecord = {
          ...base,
          status: "crashed",
          crashError: outcome.reason,
          eventLog: [...base.eventLog, failure],
          // Without a verified sign-in the saved history stays on disk.
          needsHistoryReplay: false,
          // The registered record's own subscribers, so a later good resume redials this view too.
          subscribers: base.subscribers,
        };
        return { kind: "attach", record };
      }
      // A persisted row genuinely IS unrecoverable — but there may be no
      // in-memory record at all yet (boot reconciliation never loaded this
      // ROW specifically — e.g. persistence was transiently unreachable at
      // boot and recovered by the time this request arrived). Falling
      // through to "gone"/404 here would be exactly the bug this whole
      // mechanism exists to fix: a session that DOES have a durable, known
      // reason gets the generic "may not exist" crash instead of its reason.
      // Construct the placeholder now rather than requiring it to have
      // already existed. `registry.register()` is called ONLY in the
      // freshly-built branch — re-registering an already-registered record
      // is pointless work on the hot path (reviewer round 2, PR #2179).
      const alreadyRegistered = existing ?? registry.get(sessionId);
      if (alreadyRegistered) {
        alreadyRegistered.status = "unrecoverable";
        alreadyRegistered.unrecoverableReason = outcome.reason;
        return { kind: "attach", record: alreadyRegistered };
      }
      const record = buildReconnectingDrivenSessionRecord({
        localId: sessionId,
        harnessSessionId: null,
        cwd: "",
        permissionMode: "default",
        taskId: null,
        minskySessionId: null,
        status: "unrecoverable",
        unrecoverableReason: outcome.reason,
        driverGeneration: 0,
        startedAt: new Date().toISOString(),
      });
      registry.register(record);
      return { kind: "attach", record };
    }
    case "not-found":
      return existing ? { kind: "attach", record: existing } : { kind: "gone" };
  }
}

/**
 * Normalize a `ws` "message" event's raw payload (`Buffer | ArrayBuffer |
 * Buffer[]`) to a string. Deliberately avoids `Buffer.concat` / an explicit
 * `.toString(encoding)` argument — this project's root `@types/node` vs.
 * bun-types' bundled copy disagree on the `Buffer` static/instance surface
 * (the same ambient-typing ambiguity documented in ./auth.ts's token-encoding
 * comment and ./driven-session-host.ts's `chunkToString`); `String(chunk)`
 * sidesteps it by invoking a real Buffer's zero-arg `.toString()` (default
 * encoding `"utf8"`) instead.
 */
function rawDataToString(data: unknown): string {
  if (typeof data === "string") return data;
  if (Array.isArray(data)) return data.map((item) => rawDataToString(item)).join("");
  return String(data);
}

/**
 * Read a conversation's on-disk history and push it as one `minsky_history`
 * frame (mt#3453).
 *
 * Namespaced like the host's own `minsky_exit` / `minsky_error` /
 * `minsky_unrecoverable` synthetics, so it can never collide with an upstream
 * stream-json `type`.
 *
 * Every failure path degrades to sending nothing: an unlocatable transcript, an
 * unreadable file, or a socket that closed while the read was in flight all
 * leave the pane exactly as it was before this feature existed. The locate
 * failure is logged — "this conversation has no transcript" and "we could not
 * find it" render identically, so they must be distinguishable in the log.
 */
async function sendReplayHistory(
  ws: WebSocket,
  record: DrivenSessionRecord,
  codexSessionsRoot?: string
): Promise<void> {
  const { harnessSessionId: conversationId, harnessKind } = record;
  if (!conversationId) return;
  try {
    let path: string | undefined;
    if (harnessKind === HARNESS_KIND_CODEX) {
      if (!(await record.transport.readyForReplay?.(record.proc))) return;
      const root =
        codexSessionsRoot ?? join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "sessions");
      path = await findCodexRollout(
        root,
        conversationId,
        nodeLocalFs,
        AbortSignal.timeout(DEFAULT_DEADLINE_MS)
      );
    } else {
      const { locateConversationTranscript } = await import("./driven-session-launch");
      path = (await locateConversationTranscript(conversationId))?.jsonlPath;
    }
    if (!path) {
      log.info(
        `[driven-session] replay: no on-disk transcript found for ${conversationId}; opening without history`
      );
      return;
    }

    const { buildDrivenReplayBlocks, savedBeforeResume } = await import("./driven-session-replay");
    const blocks = savedBeforeResume(
      await buildDrivenReplayBlocks(path, conversationId, { harnessKind }),
      record
    );
    if (blocks.length === 0) return;

    // The socket can close during the read (an operator navigating away from a
    // long conversation is the common case); sending on a closed socket throws.
    if (ws.readyState !== ws.OPEN) return;
    ws.send(JSON.stringify({ type: "minsky_history", blocks }));
    log.info(
      `[driven-session] replay: sent ${blocks.length} history block(s) for ${conversationId}`
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.warn(`[driven-session] replay failed for ${conversationId}: ${message}`);
  }
}

// A drive address and generation can recur on a newly registered driver.
// Share the id across sockets and native-id discovery, never across drivers.
const draftDrivers = new WeakMap<
  DrivenSessionRecord,
  { proc: DrivenSessionRecord["proc"]; generation: number; id: string }
>();

function draftDriverId(record: DrivenSessionRecord): string {
  const previous = draftDrivers.get(record);
  const { proc, driverGeneration: generation } = record;
  if (previous && previous.proc === proc && previous.generation === generation) return previous.id;
  const id = crypto.randomUUID();
  draftDrivers.set(record, { proc, generation, id });
  return id;
}

/** The conversation a draft must name exactly to be delivered through `record`. */
function buildDraftTargetFrame(record: DrivenSessionRecord): string {
  return JSON.stringify({
    type: DRAFT_TARGET_TYPE,
    driverInstanceId: draftDriverId(record),
    projectId: record.projectId,
    harnessKind: record.harnessKind,
    harnessSessionId: record.harnessSessionId,
    driverGeneration: record.driverGeneration,
  });
}

/**
 * Deliver a draft only if it names exactly the conversation `record` is driving
 * now. Returns whether the driver took this input.
 */
function deliverDraft(
  ws: WebSocket,
  record: DrivenSessionRecord,
  registry: DrivenSessionRegistry,
  frame: Record<string, unknown>
): boolean {
  if (ws.readyState !== ws.OPEN) return false;
  if (registry.get(record.localId) !== record) return false;
  // A provider may wait for its first prompt before it creates a conversation.
  // Only a deliberate launch message may target that exact unbound driver.
  if (frame["type"] === DRAFT_LAUNCH_TYPE) {
    if (record.harnessSessionId !== null || frame["localId"] !== record.localId) return false;
    if (frame["driverInstanceId"] !== draftDriverId(record)) return false;
  } else if (record.harnessSessionId === null) return false;
  // Strict comparison also refuses an omitted field: `undefined` never equals
  // the `null` project of a scratch drive.
  if (
    frame["projectId"] !== record.projectId ||
    frame["harnessKind"] !== record.harnessKind ||
    frame["harnessSessionId"] !== record.harnessSessionId ||
    frame["driverGeneration"] !== record.driverGeneration
  ) {
    return false;
  }
  const text = frame["text"];
  if (typeof text !== "string") return false;
  // Between a stop (or a broken pipe) and the exit event the record still looks
  // live, and a write to the closed stdin reports its failure only later, so
  // `sendDrivenSessionInput` would return true for text nobody receives.
  if (record.stopRequested || !record.proc.stdin.writable) return false;
  return sendDrivenSessionInput(record, text);
}

/**
 * Answer a draft frame on the socket that sent it. The receipt bypasses the
 * record's event log, so other viewers and later replays never see it. A frame
 * that carries no submission id cannot be answered and is dropped.
 */
function handleDraftFrame(
  ws: WebSocket,
  record: DrivenSessionRecord,
  registry: DrivenSessionRegistry,
  frame: Record<string, unknown>
): void {
  const submissionId = frame["submissionId"];
  if (frame["type"] !== DRAFT_INPUT_TYPE && frame["type"] !== DRAFT_LAUNCH_TYPE) return;
  if (typeof submissionId !== "string" || submissionId === "") return;
  const accepted = deliverDraft(ws, record, registry, frame);
  if (ws.readyState !== ws.OPEN) return;
  ws.send(JSON.stringify({ type: DRAFT_RECEIPT_TYPE, submissionId, accepted }));
}

/**
 * Wire a newly-upgraded WS connection to `record`: replay the buffered event
 * log (which may already include the `init` event and any turns that raced
 * ahead of the client's connect), stream new events as they arrive, and
 * forward client frames to the child's stdin as operator input.
 *
 * Client frame shapes accepted:
 *   - `{"text": "<message>"}` — the documented shape.
 *   - Any other valid JSON, or plain non-JSON text — forwarded as best-effort
 *     raw text input (defensive; mirrors the "tolerate unknown event types"
 *     posture on the outbound side).
 *   - `{"type": "stop"}` — graceful stop (closes stdin / SIGTERM fallback).
 *   - `minsky_draft_launch` and `minsky_draft_input` — only on a socket that negotiated
 *     {@link DRAFT_PROTOCOL}; see {@link handleDraftFrame}. On any other socket
 *     the frame is dropped rather than forwarded, because its text is addressed
 *     to one specific conversation.
 */
function wireDrivenSessionSocket(
  ws: WebSocket,
  record: DrivenSessionRecord,
  registry: DrivenSessionRegistry,
  codexSessionsRoot?: string
): void {
  const draftsEnabled = ws.protocol === DRAFT_PROTOCOL;
  let announcedTarget: string | null = null;
  const announceDraftTarget = (): void => {
    if (!draftsEnabled) return;
    const target = buildDraftTargetFrame(record);
    if (target === announcedTarget) return;
    announcedTarget = target;
    ws.send(target);
  };

  // mt#3453 — on-disk history, for the two cases where the in-process event log
  // cannot supply it: an ATTACHED conversation Minsky never spawned (mt#3095),
  // and a record rehydrated after a daemon restart (mt#3038). Both open with an
  // empty pane otherwise, while their history sits on disk the whole time.
  //
  // Gated on the record's ORIGIN (`needsHistoryReplay`), not on its log being
  // empty. That distinction is load-bearing and was found by live verification:
  // an earlier form checked `eventLog.length === 0` and silently never fired,
  // because the session driver begins emitting frames immediately after attach, so by
  // the time any client connects the log is already non-empty. Origin does not
  // change with timing.
  //
  // The flag is false for a fresh spawn, which is what keeps this from
  // duplicating: a cockpit-spawned session's turns are in BOTH the log and the
  // transcript, so replaying the file for one would render every turn twice.
  //
  // Fire-and-forget: the read is async and the socket must be wired
  // synchronously (handlers below have to be attached before any client frame
  // arrives). The history frame therefore races the first LIVE events rather
  // than strictly preceding them — acceptable because the client seeds history
  // into a separate slot rather than appending it, so ordering does not corrupt
  // the block list. See `foldDrivenSessionEvent`'s `minsky_history` case.
  if (record.needsHistoryReplay && record.harnessSessionId) {
    // First of all, so a page that was open across a daemon restart knows that its old turns are
    // now part of the saved history.
    ws.send(JSON.stringify({ type: "minsky_driver", generation: record.driverGeneration }));
    void sendReplayHistory(ws, record, codexSessionsRoot);
  }

  for (const event of record.eventLog) {
    ws.send(JSON.stringify(event.payload));
  }

  // mt#3038 R1 delta #2 — a synthetic terminal frame (namespaced like the
  // host's own minsky_exit/minsky_error) so the client can render the
  // read-only unrecoverable state instead of a generic crash card. Sent
  // AFTER the (possibly empty, in-process-memory-only) eventLog replay —
  // full on-disk transcript replay for an unrecoverable session is a known
  // gap, not attempted here (see the PR body).
  //
  // mt#3397 — skip the synthetic frame when the replayed log ALREADY carried
  // one. The host emits a real `minsky_unrecoverable` event when a spawn
  // races a workspace deletion, so for that record the two would be
  // duplicates; a boot-loaded record's log is empty and still needs this.
  if (
    record.status === "unrecoverable" &&
    !record.eventLog.some((event) => event.payload["type"] === "minsky_unrecoverable")
  ) {
    ws.send(
      JSON.stringify({
        type: "minsky_unrecoverable",
        reason: record.unrecoverableReason ?? "Session unrecoverable",
      })
    );
  }

  announceDraftTarget();

  const subscriber: DrivenSessionSubscriber = {
    onEvent: (event) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify(event.payload));
        // The host links the native id before it appends the event that carried it.
        announceDraftTarget();
      }
    },
    // mt#3038 R1 delta #3 — a session driver swap replaced this record; force the
    // client to redial the SAME localId (never hot-swap a live socket onto
    // the new record). Close code 4001 is this channel's private
    // reconnect-signal (the 4000-4999 range is reserved for
    // application-defined codes per RFC 6455 §7.4.2); the client hook keys
    // off it to distinguish "please reconnect immediately" from an ordinary
    // close/error, which it treats as session-ended.
    //
    // The reason STRING is diagnostic only and is NOT part of the contract —
    // the close CODE is (PR #3267 R1 raised the rename of this literal as a
    // possible cross-surface break). Verified rather than assumed: the sole
    // consumer, `useDrivenSession.ts`, branches on
    // `ev.code === DRIVER_SWAP_RECONNECT_CLOSE_CODE` and never reads
    // `ev.reason`; its tests drive the path with `simulateCodedClose(4001)`,
    // which supplies no reason at all. Keep it that way — a client that starts
    // matching on this text re-introduces exactly the coupling this note rules
    // out.
    onSwap: () => {
      try {
        ws.close(4001, "sessionDriver-swap-reconnect");
      } catch {
        // Best-effort — the socket may already be closing.
      }
    },
  };
  record.subscribers.add(subscriber);

  // A page sends what was typed during a reconnect as soon as the socket opens, which can be to a
  // drive that failed to resume. Give the text back instead of dropping it.
  const deliver = (text: string) => {
    if (sendDrivenSessionInput(record, text) || !text.trim() || ws.readyState !== ws.OPEN) return;
    ws.send(JSON.stringify({ type: "minsky_input_refused", text }));
  };

  ws.on("message", (data: Buffer | ArrayBuffer | Buffer[]) => {
    const text = rawDataToString(data);

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      deliver(text);
      return;
    }

    if (parsed !== null && typeof parsed === "object") {
      const obj = parsed as Record<string, unknown>;
      const type = obj["type"];
      if (typeof type === "string" && type.startsWith(DRAFT_FRAME_PREFIX)) {
        if (draftsEnabled) handleDraftFrame(ws, record, registry, obj);
        return;
      }
      if (type === "stop") {
        stopDrivenSession(record);
        return;
      }
      if (typeof obj["text"] === "string") {
        deliver(obj["text"]);
        return;
      }
    }
    // Unrecognized JSON shape — forward the raw text as best-effort input.
    deliver(text);
  });

  ws.on("close", () => {
    record.subscribers.delete(subscriber);
  });

  // Defense-in-depth: also unsubscribe on "error" (not just "close"). The
  // `ws` package always follows a socket error with a close event in
  // practice, so this is normally redundant with the handler above — but
  // `Set.delete` on an already-removed entry is a harmless no-op, and this
  // removes any dependency on that ordering guarantee holding across every
  // runtime/transport this channel might ever run over.
  ws.on("error", (err: Error) => {
    record.subscribers.delete(subscriber);
    log.error(`[driven-session-ws] socket error for ${record.localId}: ${err.message}`);
  });
}
