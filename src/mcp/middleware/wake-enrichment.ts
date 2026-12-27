/**
 * Wake-signal enrichment middleware (mt#1661 v0 — pull-on-tool-call delivery).
 *
 * Sibling to `memory-enrichment.ts`. Drains undelivered `wake_pending` rows for
 * the calling session at every allowlisted MCP tool call and appends them as a
 * `{type:"text"}` content block in the tool response.
 *
 * **v0 scope: babysit-PR case + tools carrying session/task args.** Cross-session,
 * agent-handoff, and surface-rebinding wake delivery require the `InterfaceBinding`
 * model designed in mt#1506. v0 covers only the unambiguous case where the
 * calling tool's args directly name the session/task (`session`, `sessionId`,
 * `task`, or `taskId`).
 *
 * Telemetry: every call emits one of three structured log events:
 *   - `wake.enrichment.delivered` (with count): wakes drained and delivered
 *   - `wake.enrichment.no_session_id` (with tool name): caller carried no
 *     resolvable session arg — this is the v0-inadequacy signal that feeds
 *     mt#1506's binding-model design
 *   - silent (no event): session resolved but no pending wakes — common case
 *
 * Reference: mt#1519 §5, mt#1661 spec.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import {
  goalOwner,
  readRegister,
  registeredChat,
  registerPath,
  sameOwner,
} from "@minsky/domain/watch/supervisor-register";
import { toConversationAgentId } from "@minsky/domain/agent-identity/live-conversation";
import type { WakeSignalPayload } from "@minsky/domain/ask/wake-on-respond";
import type { DeliverableFilter } from "@minsky/domain/ask/wake-pending-repository";
import { POOL_ADMISSION_DEADLINE_MS } from "@minsky/domain/persistence/raw-sql-pooler-guard";
import { log } from "@minsky/shared/logger";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";

/**
 * Surface the middleware uses against the wake-pending store. Subset of
 * `WakePendingRepository` — only the consumer-side method.
 */
export interface WakeServiceSurface {
  drainBySession(
    parentSessionId: string,
    drainedForTool: string,
    selectDeliverable?: DeliverableFilter
  ): Promise<WakeSignalPayload[]>;
  /**
   * Conversation-grain drain (mt#4476). Keyed on the ADR-006 caller identity the
   * server already resolves for every tool call, so it needs no args to match on.
   */
  drainByAgent(
    agentId: string,
    drainedForTool: string,
    selectDeliverable?: DeliverableFilter
  ): Promise<WakeSignalPayload[]>;
}

/**
 * Resolves a session ID from a session-name reference (`args.session`/`args.sessionId`).
 * v0 keeps this opaque — the consumer of this module supplies a real resolver in
 * production wiring; tests pass a fake resolver. The middleware cannot resolve
 * task → session itself without pulling in the session repository, which crosses
 * a layer boundary; the caller does the lookup.
 */
export interface SessionResolver {
  /**
   * Given a session name OR a task ID, return the Minsky session UUID this
   * caller is bound to (matches `Ask.parentSessionId`). Returns null when the
   * input doesn't resolve (unknown session, no session for task, etc.).
   *
   * Implementation note: the v0 production resolver maps:
   *   - `session` arg directly → session.id
   *   - `task` arg → session lookup by taskId → session.id
   * v0 punts on "agent-bound-to-session" reverse lookup; that requires mt#1506.
   */
  resolveParentSessionId(args: Record<string, unknown>): Promise<string | null>;
}

export interface WakeEnrichmentBlock {
  type: "text";
  text: string;
}

/**
 * Tools the v0 wake-enrichment middleware fires on.
 *
 * Includes tools from the original asks-path allowlist (`tasks.get`) PLUS tools
 * an operator-driven agent would call while waiting on a PR-watch notification
 * (mt#1725 extension). The common pattern: agent registers a pr_watch, does other
 * work, calls one of these tools, and the wake-enrichment block arrives in the
 * response carrying the watch-fired signal.
 *
 * Allowlist criteria:
 *   - The tool carries `session` or `sessionId` args (required for session resolution)
 *   - It is a read-oriented query that an agent polls naturally during babysitting
 *   - Adding it does not open a delivery path to unrelated callers
 */
// REGISTERED tool names, and that is a CONTRACT with the caller (mt#4827): `toolName`
// must be the RESOLVED `tool.name`, never `request.params.name`. The raw wire name is
// UNDERSCORED for every client, because `tools/list` advertises the Claude-Desktop
// alias by default (`shouldEmitDesktopAliases`), so feeding it here is not a near-miss
// — it is a Set that can never match, which is precisely how this leg sat dead and
// silent in production. Do NOT "fix" a future miss by adding underscored entries; fix
// the caller.
//
// These five happen to be dotted because they come from the shared command registry,
// whose ids are dotted. That is a property of the SOURCE, not a guarantee about every
// `tool.name` — `addTool("plain_name")` is legal. The load-bearing invariant is only
// that `tool.name` is the REGISTERED name and never the alias (see
// `CALLER_ACTOR_ID_TOOL_NAMES` in `server.ts` for the full statement).
const WAKE_ENRICHMENT_ALLOWLIST = new Set<string>([
  "tasks.get",
  "pr.watch.list",
  "tasks.status.get",
  "session.pr.get",
  "session.pr.list",
]);

/** Total character budget for the wake-enrichment block (envelope + payload). */
const DEFAULT_CHAR_BUDGET = 4000;

/** Telemetry tags. Operators grep on these. */
const TAG_DELIVERED = "wake.enrichment.delivered";
const TAG_NO_SESSION_ID = "wake.enrichment.no_session_id";
const TAG_FAILED = "wake.enrichment.failed";
const TAG_TIMED_OUT = "wake.enrichment.timed_out";
const TAG_DROPPED_AFTER_TIMEOUT = "wake.enrichment.dropped_after_timeout";

/**
 * Deadline for a single awaited enrichment step, in milliseconds (mt#4526).
 *
 * 10x the measured p99 of the real drain path against prod (156.5ms; 30 iterations,
 * warm pool, zero-row drain through `DrizzleWakePendingRepository.drainByAgent`), so it
 * cannot fire on a healthy database — the warm-path spread was min 150.1 / max 156.5, a
 * 4% band.
 *
 * Deliberately well BELOW postgres-js's own `connect_timeout` (10s) and mt#4473's
 * `POOL_ADMISSION_DEADLINE_MS` (30s). That makes both of those unreachable through this
 * path, which is the intent — here we want to abandon fast rather than wait for a
 * diagnosis. The cost is that mt#4473's `PoolAdmissionTimeoutError`, which exists
 * precisely so an operator can tell pool saturation from a slow query, would be masked;
 * {@link classifyEnrichmentTimeout} keeps that distinction in the telemetry instead of
 * losing it.
 */
export const ENRICHMENT_DEADLINE_MS = 1600;

/** Returned by {@link raceEnrichmentDeadline} when the budget elapsed before the work did. */
export const DEADLINE_EXCEEDED = Symbol("enrichment-deadline-exceeded");

/**
 * Notified when a drain we abandoned at the deadline later resolves carrying payloads —
 * i.e. rows it had already marked delivered and nobody rendered.
 *
 * An injected seam rather than a logger spy: the loss is the behaviour SC3 is about, so it
 * should be observable as a VALUE. Production passes nothing and the log line is the record.
 */
export type DroppedAfterTimeoutObserver = (info: {
  key: "agent" | "session";
  droppedCount: number;
  askIds: string[];
}) => void;

/**
 * Race a single enrichment step against a deadline, fail-open.
 *
 * Exported because the wake drain is NOT the only awaited enrichment step on the MCP
 * response path — `enrichToolResponse` (memory enrichment) is awaited one call earlier
 * in `src/mcp/server.ts`, and a bound scoped to the wake drain alone would leave an
 * identical hang immediately above it (mt#4526 SC2).
 *
 * The timer is always cleared, so a fast step does not hold the event loop open for the
 * remainder of the budget.
 */
export async function raceEnrichmentDeadline<T>(
  work: Promise<T>,
  budgetMs: number
): Promise<T | typeof DEADLINE_EXCEEDED> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof DEADLINE_EXCEEDED>((resolve) => {
    timer = setTimeout(() => resolve(DEADLINE_EXCEEDED), budgetMs);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Watch a drain we stopped waiting for, and record what it took with it.
 *
 * `drainByAgent` / `drainBySession` are a single `UPDATE … RETURNING` that MARKS ROWS
 * DELIVERED AS IT READS THEM, and abandoning the JavaScript promise does not roll back
 * the statement — it commits on the server regardless. So a drain that loses the race can
 * still stamp a batch of wakes as delivered whose payloads nobody will ever render.
 *
 * That is NOT a new defect class: it is a new TRIGGER for the one mt#4517 owns (today's
 * trigger is `buildBlock`'s character budget). mt#4517's select-then-mark split is what
 * closes it. Until then this handler is the difference between a silent loss and a logged
 * one — it names the asks that went missing, so the loss is greppable rather than
 * invisible.
 */
function observeAbandonedDrain(
  pending: Promise<WakeSignalPayload[]>,
  toolName: string,
  key: "agent" | "session",
  onDropped?: DroppedAfterTimeoutObserver
): void {
  void pending.then(
    (payloads) => {
      if (payloads.length === 0) return;
      const askIds = payloads.map((p) => p.askId);
      log.cli(
        `${TAG_DROPPED_AFTER_TIMEOUT} ${JSON.stringify({
          event: TAG_DROPPED_AFTER_TIMEOUT,
          tool: toolName,
          key,
          droppedCount: payloads.length,
          askIds,
        })}`
      );
      onDropped?.({ key, droppedCount: payloads.length, askIds });
    },
    () => {
      // Rejected after we stopped waiting. A failed UPDATE marks nothing, so there is no
      // loss to report — and the handler exists so the late rejection is not unhandled.
    }
  );
}

/**
 * Preserve the cause an inner layer already diagnosed, instead of flattening it to "slow".
 *
 * mt#4473 shipped `PoolAdmissionTimeoutError` specifically so an operator could tell pool
 * saturation from a slow query. This deadline sits below its 30s bound, so that error can
 * no longer surface through this path — carrying the classification in the timeout event
 * is what keeps the distinction mt#4473 built.
 */
function classifyEnrichmentTimeout(budgetMs: number): string {
  return budgetMs < POOL_ADMISSION_DEADLINE_MS ? "deadline-below-pool-admission-bound" : "deadline";
}

function logEnrichmentTimeout(toolName: string, key: "agent" | "session", budgetMs: number): void {
  log.cli(
    `${TAG_TIMED_OUT} ${JSON.stringify({
      event: TAG_TIMED_OUT,
      tool: toolName,
      key,
      budgetMs,
      classification: classifyEnrichmentTimeout(budgetMs),
    })}`
  );
}

export interface WakeEnrichmentOptions {
  /** Loaded once per batch containing a registered Claude supervisor notice. */
  supervisorRegister?: () => string;
  nowMs?: number;
  charBudget?: number;
  /**
   * Per-drain deadline in ms; defaults to {@link ENRICHMENT_DEADLINE_MS} (mt#4526).
   * Injected by tests so a hang can be asserted without waiting out the real budget.
   */
  deadlineMs?: number;
  /** See {@link DroppedAfterTimeoutObserver}. Unset in production. */
  onDroppedAfterTimeout?: DroppedAfterTimeoutObserver;
  /**
   * The caller's conversation-grain identity (ADR-006 `{kind}:{scope}:{id}`), when
   * the server resolved one at Layer 2 or 3 (mt#4476).
   *
   * MUST be omitted for a Layer 1 ascribed id. Layer 1 is a hash of
   * (hostname, user, pid, start-time) — ADR-006 says it "is not a conversation-scoped
   * distinction" — so every conversation sharing a server process would resolve the
   * SAME value and drain each other's wakes. Omitting is not a lost optimization;
   * it is the correctness boundary.
   */
  callerAgentId?: string;
}

/**
 * Returns true when this tool is in the SESSION-keyed wake-enrichment allowlist.
 *
 * Scope note (mt#4476): this gates the session-keyed path ONLY. The
 * conversation-keyed path deliberately has no allowlist — see
 * {@link enrichWakeResponse}.
 */
export function shouldEnrichWake(toolName: string): boolean {
  return WAKE_ENRICHMENT_ALLOWLIST.has(toolName);
}

/**
 * Run the wake-enrichment middleware against a tool call.
 *
 * Returns a content block when undelivered wakes were drained for the calling
 * session; `null` otherwise. Errors are logged at `wake.enrichment.failed` and
 * suppressed — enrichment failure must NEVER break the underlying tool call
 * (same contract as memory-enrichment).
 *
 * Telemetry: the three named log tags are mutually exclusive on the success
 * path. The `no_session_id` tag is the v0-inadequacy signal feeding mt#1506.
 */
export async function enrichWakeResponse(
  toolName: string,
  args: Record<string, unknown>,
  wakeService: WakeServiceSurface | undefined,
  sessionResolver: SessionResolver | undefined,
  options: WakeEnrichmentOptions = {}
): Promise<WakeEnrichmentBlock | null> {
  if (!wakeService) return null;

  const charBudget = options.charBudget ?? DEFAULT_CHAR_BUDGET;
  const deadlineMs = options.deadlineMs ?? ENRICHMENT_DEADLINE_MS;
  const payloads: WakeSignalPayload[] = [];
  let label: string | null = null;
  // Shared across both drains so their combined selection cannot exceed one block's
  // budget (mt#4517). Created lazily at whichever drain runs first.
  let ledger: DeliverableFilter | undefined;

  // ---- Conversation-keyed path (mt#4476). NO allowlist, by design. ----
  //
  // The session path below needs an allowlist because it reads the key out of the
  // tool's ARGS, so a tool without them can only ever miss. This path reads the key
  // from the caller's `_meta` (ADR-006), which every tool call carries equally — so
  // an allowlist here would reintroduce exactly the conjunction that made an answered
  // ask undeliverable in the first place, and SC1 ("within one tool call, without an
  // intervening prompt") would hold only for five tools out of ~200.
  //
  // `callerAgentId` is supplied ONLY when the server resolved a conversation-SCOPED
  // identity (ADR-006 Layer 2/3). A Layer 1 ascribed id is a process hash — the
  // server passes undefined rather than have us query on a key no producer writes.
  const callerAgentId = options.callerAgentId;
  if (callerAgentId) {
    try {
      ledger ??= createBudgetLedger(charBudget, toolName, options);
      const pendingAgentDrain = wakeService.drainByAgent(callerAgentId, toolName, ledger);
      const agentPayloads = await raceEnrichmentDeadline(pendingAgentDrain, deadlineMs);
      if (agentPayloads === DEADLINE_EXCEEDED) {
        logEnrichmentTimeout(toolName, "agent", deadlineMs);
        observeAbandonedDrain(pendingAgentDrain, toolName, "agent", options.onDroppedAfterTimeout);
      } else if (agentPayloads.length > 0) {
        payloads.push(...agentPayloads);
        label = callerAgentId;
      }
    } catch (err: unknown) {
      log.cli(
        `${TAG_FAILED} ${JSON.stringify({
          event: TAG_FAILED,
          tool: toolName,
          key: "agent",
          error: err instanceof Error ? err.message : String(err),
        })}`
      );
      // Fall through — a failure on one key must not suppress the other.
    }
  }

  // ---- Session-keyed path (mt#1661, unchanged). ----
  if (shouldEnrichWake(toolName) && sessionResolver) {
    let parentSessionId: string | null = null;
    try {
      parentSessionId = await sessionResolver.resolveParentSessionId(args);
    } catch (err: unknown) {
      log.debug("[wake-enrichment] session resolver failed; skipping", {
        tool: toolName,
        error: getLoggableErrorSummary(err),
      });
    }

    if (parentSessionId) {
      try {
        ledger ??= createBudgetLedger(charBudget, toolName, options);
        const pendingSessionDrain = wakeService.drainBySession(parentSessionId, toolName, ledger);
        const sessionPayloads = await raceEnrichmentDeadline(pendingSessionDrain, deadlineMs);
        if (sessionPayloads === DEADLINE_EXCEEDED) {
          logEnrichmentTimeout(toolName, "session", deadlineMs);
          observeAbandonedDrain(
            pendingSessionDrain,
            toolName,
            "session",
            options.onDroppedAfterTimeout
          );
        } else if (sessionPayloads.length > 0) {
          payloads.push(...sessionPayloads);
          label = label ?? parentSessionId;
        }
      } catch (err: unknown) {
        log.cli(
          `${TAG_FAILED} ${JSON.stringify({
            event: TAG_FAILED,
            tool: toolName,
            key: "session",
            error: err instanceof Error ? err.message : String(err),
          })}`
        );
      }
    } else if (!callerAgentId) {
      // The v0-inadequacy signal (mt#1661) — kept, but now only when the
      // conversation-keyed path ALSO had nothing to go on. With a resolved agent id
      // the caller is addressable, so the old "no session id" reading would be
      // wrong: nothing about this call is undeliverable.
      log.cli(
        `${TAG_NO_SESSION_ID} ${JSON.stringify({
          event: TAG_NO_SESSION_ID,
          tool: toolName,
        })}`
      );
    }
  }

  // Addressable but nothing pending — silent no-op, the common case.
  if (payloads.length === 0 || label === null) return null;

  log.cli(
    `${TAG_DELIVERED} ${JSON.stringify({
      event: TAG_DELIVERED,
      tool: toolName,
      count: payloads.length,
    })}`
  );

  return buildBlock(toolName, label, payloads);
}

/**
 * Format the drained wakes as a single content block.
 *
 * Format mirrors memory-enrichment's envelope shape (`<wake-events ...>`) so
 * downstream parsers can detect both blocks uniformly.
 */
/**
 * A per-call character budget both drains draw from (mt#4517).
 *
 * Split out of {@link buildBlock} because the answer is needed BEFORE the drain settles:
 * the repository releases whatever the filter does not select, so a payload that will not
 * fit stays pending instead of being marked delivered and thrown away. Rendering then
 * carries exactly this set, so "what fits" and "what was marked" cannot disagree.
 *
 * **Stateful on purpose.** One block carries BOTH the conversation-keyed and session-keyed
 * drains, so a filter that measured each drain against the full budget would let the two
 * together overflow it — and `buildBlock` would drop the overflow, reintroducing the exact
 * loss this task removes. The returned filter is called once per drain and consumes from a
 * shared remainder, so the second drain sees only what the first left.
 *
 * Returns references from `claimed` — never clones. The repository identifies released
 * rows by matching these against what it claimed, so a clone would release everything.
 */
export function createBudgetLedger(
  charBudget: number,
  toolName: string,
  options: WakeEnrichmentOptions = {}
): DeliverableFilter {
  let remaining = charBudget - toolName.length - MAX_ENVELOPE_OVERHEAD_CHARS;

  return (claimed: WakeSignalPayload[]): WakeSignalPayload[] => {
    if (remaining <= 0) return [];
    const fits: WakeSignalPayload[] = [];
    const eligible = supervisorFilter(claimed, options);
    for (const p of claimed) {
      if (!eligible(p)) continue;
      const lineLength = JSON.stringify(p).length;
      // Budget exceeded mid-payload; stop appending so we don't truncate JSON
      // (operators rely on each line being valid JSON for downstream parsing).
      if (lineLength + 1 > remaining) break;
      fits.push(p);
      remaining -= lineLength + 1;
    }
    return fits;
  };
}

// The native Codex hook claims its own row. A server process cannot identify that chat.
// Recheck the Claude holder at the point of delivery, including transfers since the look.
// An unreadable handover may withhold a goal notice but never an answer to an ask.
function supervisorFilter(claimed: WakeSignalPayload[], options: WakeEnrichmentOptions) {
  let owners: ReturnType<typeof readRegister> = {};
  if (claimed.some((row) => row.notice?.owner?.app === "claude")) {
    try {
      const read =
        options.supervisorRegister ??
        (() => readFileSync(registerPath(homedir(), process.env.OWNERS_FILE), "utf8"));
      owners = readRegister(read());
    } catch (error) {
      log.warn("Could not verify supervisor for goal delivery", {
        reason: getLoggableErrorSummary(error),
      });
    }
  }
  const nowMs = options.nowMs ?? Date.now();
  return (row: WakeSignalPayload) => {
    if (row.kind !== "goal.standstill") return true;
    // A legacy row has no chat or term to verify after a handover. Leave it in history.
    const chat = row.notice?.chat;
    if (typeof chat !== "string" || !chat.trim() || row.agentId !== options.callerAgentId)
      return false;
    const owner = row.notice?.owner;
    if (!owner) return !registeredChat(chat);
    if (owner.app !== "claude" || row.agentId !== toConversationAgentId(owner.holder)) return false;
    try {
      return sameOwner(goalOwner(owners, chat, nowMs), owner);
    } catch {
      // intentional-swallow: an unconfirmed holder must leave this one notice pending.
      return false;
    }
  };
}

/**
 * Envelope allowance the ledger reserves, EXCLUDING the tool name (added by the caller,
 * which knows it) — the fixed tag text, the `count`, and a bound on the addressee label.
 *
 * **Deliberately independent of which label the block ends up carrying (PR #3306 R1).**
 * The first version reserved against `callerAgentId` in the agent branch, but `label`
 * becomes `parentSessionId` when the agent drain yields nothing and the session drain
 * yields something — so the reservation could be measured against a label the block does
 * not use. A longer actual label would then overflow the budget and `buildBlock` would
 * drop the overflow, reintroducing the exact loss this task removes. Reserving a bound
 * that covers ANY label removes the mismatch rather than correcting one branch of it.
 *
 * 256 covers the two real label shapes with a wide margin — an ADR-006 agent id
 * (`com.anthropic.claude-code:conv:<uuid>`, ~55 chars) and a workspace session UUID (36)
 * — plus the ~70 chars of fixed tag text and a 3-digit count. Against a 4000-char budget
 * the over-reservation costs well under one payload of room, which is the right trade
 * against a silent drop.
 */
const MAX_ENVELOPE_OVERHEAD_CHARS = 256;

function buildBlock(
  toolName: string,
  addressedTo: string,
  payloads: WakeSignalPayload[]
): WakeEnrichmentBlock {
  // Attribute kept as `session=` for wire compatibility: stored transcripts and any
  // downstream parser already match on that attribute name, and mt#4476 widened what
  // the VALUE can be (a workspace session id, or an ADR-006 agent id) rather than
  // adding a second attribute.
  const envelope = `<wake-events tool="${toolName}" session="${addressedTo}" count="${payloads.length}">\n`;
  const closing = `\n</wake-events>`;

  // Renders EVERY payload it is given — no budget decision here (mt#4517).
  //
  // This function used to run its own budget loop and drop the overflow, which is the
  // defect this task exists to fix: what it dropped had already been marked delivered.
  // Now `createBudgetLedger` decides what fits BEFORE the drain settles, and the
  // repository releases the rest, so by the time we get here every payload has been
  // both selected and marked. A second budget check would be a second place to disagree
  // — and any disagreement can only take the form of a silent drop, which is exactly
  // what PR #3306 R1 caught in the reservation logic.
  return {
    type: "text",
    text: `${envelope}${payloads.map((p) => JSON.stringify(p)).join("\n")}${closing}`,
  };
}
