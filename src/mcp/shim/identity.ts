/**
 * Conversation-identity injection for `minsky mcp shim` (mt#3812, ADR-006
 * Layer 3, ADR-038 §Question 1).
 *
 * ## The resolution is SHARED now, not duplicated (mt#4440)
 *
 * This docblock used to say the resolution logic was "DUPLICATED here rather
 * than imported for one reason: that module's top-level import of
 * `@minsky/shared/conversation-pid-map` (mt#3900's harness-pid live-mapping
 * lookup, which shells out to `ps`) is out of scope for the shim's v1". That
 * was an accurate record of mt#3812's scope and it had a cost the scope note
 * did not anticipate: the proxy gained mt#3900's live mapping and the shim did
 * not, so on the local-daemon transport — the path this repo's own MCP access
 * actually uses — every `tools/call` frame carried the conversation id frozen
 * in this process's environment at spawn.
 *
 * Measured 2026-08-27: a shim spawned five days and three `/clear`s earlier was
 * still stamping the conversation from before the first of them, while the pid
 * map held the correct current id and agreed with the live harness's start time
 * exactly. Presence claims, session attachment, calibration claims and the
 * `gen_ai.conversation.id` baggage entry all propagated it faithfully, so a
 * session's own writes were attributed to a different live conversation.
 *
 * Both writers now call
 * `@minsky/domain/agent-identity/live-conversation`, so the drift axis is gone
 * rather than merely asserted over. `identity.test.ts`'s `parity with the stdio
 * proxy writer` block still covers the message-shaped helpers below, which
 * remain per-writer because each is typed against its own transport's
 * `JsonRpcMessage`.
 *
 * ## Footprint
 *
 * The dependency this pulls in is small and node-builtin-only —
 * `conversation-pid-map` imports `node:fs`, `node:path` and
 * `@minsky/shared/paths` (itself `path` + `os`) — and `rss-budget.test.ts`
 * measures the claim rather than trusting it: a PRIMARY deterministic
 * bundle-size gate plus a SECONDARY live-RSS bound. That test is the reason
 * this import can be made without re-litigating ADR-038's resource case.
 *
 * The W3C Baggage codec is IMPORTED rather than duplicated — unlike the
 * message helpers below, `@minsky/domain/agent-identity/baggage` is a leaf
 * module with no imports of its own.
 *
 * @see packages/domain/src/agent-identity/live-conversation.ts — the resolution
 * @see src/mcp/stdio-proxy/conversation-identity.ts — the sibling writer
 * @see docs/architecture/adr-006-agent-identity.md §Layer 3
 */

import { AGENT_ID_META_KEY } from "@minsky/domain/agent-identity/layer2";
import { parseAgentId, serializeAgentId } from "@minsky/domain/agent-identity/format";
import { normalizeClientInfoNameToKind, type KnownKind } from "@minsky/domain/agent-identity/kinds";
import {
  PROCESS_AGENT_ID_META_KEY,
  getDefaultProcessSignals,
  resolveLayer1,
  type ProcessSignals,
} from "@minsky/domain/agent-identity/layer1";
import {
  BAGGAGE_META_KEY,
  GEN_AI_CONVERSATION_ID_KEY,
  appendBaggageEntry,
} from "@minsky/domain/agent-identity/baggage";
import {
  CLAUDE_CODE_SESSION_ID_ENV,
  isAgentIdCompatibleWithClientKind,
  resolveConversationAgentIdFromEnv,
  resolveHarness,
  resolveHarnessPid,
  resolveLiveConversationAgentId,
  type HarnessKind,
} from "@minsky/domain/agent-identity/live-conversation";
import type { JsonRpcMessage } from "./protocol";

export { AGENT_ID_META_KEY, BAGGAGE_META_KEY, PROCESS_AGENT_ID_META_KEY };

export {
  CLAUDE_CODE_SESSION_ID_ENV,
  resolveHarness,
  resolveHarnessPid,
  resolveLiveConversationAgentId,
};

/**
 * Resolve the conversation-scoped agentId from the process environment.
 *
 * Returns `com.anthropic.claude-code:conv:<uuid>` when
 * `CLAUDE_CODE_SESSION_ID` holds a UUID, or null when the var is absent,
 * empty, not UUID-shaped, or when `harness` names a non-Claude client (mt#7161).
 *
 * This is the SPAWN-TIME value. It is the correct FALLBACK — and the only
 * source at all in a hookless environment — but it is not what a writer should
 * stamp on its own: see {@link resolveLiveConversationAgentId}, which prefers
 * the live pid mapping and falls back to this.
 */
export function resolveConversationAgentId(
  env: Record<string, string | undefined> = process.env,
  harness?: HarnessKind | null
): string | null {
  return resolveConversationAgentIdFromEnv(env, harness);
}

/**
 * Extract the conversation id an agentId names, or null when it names
 * something else.
 *
 * Only a `conv`-scoped id is a conversation id. A `run`-scoped subagent id or a
 * `proc`-scoped Layer 1 hash must never be emitted as `gen_ai.conversation.id`
 * — the attribute means one specific thing, and filling it with a different
 * grain would make baggage-resolved identity silently wrong rather than absent.
 */
export function conversationIdFromAgentId(agentId: string): string | null {
  const parsed = parseAgentId(agentId);
  if (!parsed || parsed.scope !== "conv") return null;
  return parsed.id;
}

/**
 * Inject conversation identity into a `tools/call` request's `_meta`, under
 * BOTH keys: `io.minsky/agent_id` and the W3C `baggage` entry
 * `gen_ai.conversation.id` (mt#3986).
 *
 * Returns a NEW message object when either key is written, or null when
 * neither is — the caller then forwards the original message untouched.
 *
 * The two keys are decided INDEPENDENTLY, so a caller that declared its own
 * `agent_id` still gets baggage added, and vice versa.
 *
 * No-injection cases:
 * - not a `tools/call` request (responses, notifications, initialize, ping)
 * - `params` missing or not an object
 * - `_meta["io.minsky/agent_id"]` already present: an upstream caller that
 *   declares its own identity is more specific than the shim's conversation
 *   grain — preserve it rather than overwrite (mirrors
 *   conversation-identity.ts's injectAgentIdMeta exactly)
 * - `_meta.baggage` already carries `gen_ai.conversation.id`, is unparseable,
 *   or cannot fit the new entry within the W3C limits (see
 *   `@minsky/domain/agent-identity/baggage`)
 */
export function injectAgentIdMeta(msg: JsonRpcMessage, agentId: string): JsonRpcMessage | null {
  if (msg.method !== "tools/call") return null;
  if (!msg.params || typeof msg.params !== "object" || Array.isArray(msg.params)) return null;

  const params = msg.params as Record<string, unknown>;
  const existingMeta = params["_meta"];
  const metaIsObject =
    existingMeta !== null && typeof existingMeta === "object" && !Array.isArray(existingMeta);
  const meta = metaIsObject ? (existingMeta as Record<string, unknown>) : {};

  const agentIdApplies = meta[AGENT_ID_META_KEY] === undefined;

  const conversationId = conversationIdFromAgentId(agentId);
  const nextBaggage = conversationId
    ? appendBaggageEntry(meta[BAGGAGE_META_KEY], GEN_AI_CONVERSATION_ID_KEY, conversationId)
    : null;

  if (!agentIdApplies && nextBaggage === null) return null;

  return {
    ...msg,
    params: {
      ...params,
      _meta: {
        ...meta,
        ...(agentIdApplies ? { [AGENT_ID_META_KEY]: agentId } : {}),
        ...(nextBaggage !== null ? { [BAGGAGE_META_KEY]: nextBaggage } : {}),
      },
    },
  };
}

/**
 * The Layer 1 id this shim sends about itself when it has no conversation id
 * to stamp (mt#5446).
 *
 * Without it, such a call reaches the shared daemon carrying nothing, and the
 * daemon's Layer 1 fallback hashes a process that serves every client: all
 * non-declaring callers then share one id, and it changes on every daemon
 * restart. The shim is a process per client, so the same hash computed HERE —
 * over the shim's pid and start time — is distinct per client and stable for
 * the client's lifetime.
 *
 * The kind comes from the `clientInfo.name` the client sent in `initialize`
 * (e.g. `local-agent-mode-minsky` → `com.anthropic.claude-desktop:proc:<hash>`).
 * Until an `initialize` has been seen the kind is `unknown`, which ADR-006
 * renders as `unknown:hash:<hash>`.
 *
 * It travels under `PROCESS_AGENT_ID_META_KEY`, NOT `io.minsky/agent_id`: the
 * latter is a declaration that outranks a conversation id the client may have
 * sent as `baggage`, and a process id must never shadow one. The daemon reads
 * this key only after every declared key has failed.
 */
function shimIsGrokBuild(): boolean {
  if (process.env.MOLTEN_GLASS_SESSION_ID) return true;
  return Object.keys(process.env).some((key) => key.startsWith("MOLTEN_GLASS_"));
}

export class ShimProcessIdentity {
  private clientInfoName: string | undefined;
  private cachedAgentId: string | null = null;

  constructor(
    private readonly signals: ProcessSignals = getDefaultProcessSignals(),
    private readonly isGrokBuild: () => boolean = shimIsGrokBuild
  ) {}

  /** Record the client's name from an `initialize` request; ignore anything else. */
  observe(msg: JsonRpcMessage): void {
    if (msg.method !== "initialize") return;
    const params = msg.params;
    if (!params || typeof params !== "object" || Array.isArray(params)) return;
    const clientInfo = (params as Record<string, unknown>)["clientInfo"];
    if (!clientInfo || typeof clientInfo !== "object") return;
    const name = (clientInfo as Record<string, unknown>)["name"];
    if (typeof name !== "string" || name.length === 0) return;
    if (name === this.clientInfoName) return;
    this.clientInfoName = name;
    this.cachedAgentId = null;
  }

  /** Normalized kind of the client observed in `initialize`, or null before handshake. */
  clientKind(): KnownKind | null {
    if (this.clientInfoName === undefined) return null;
    return normalizeClientInfoNameToKind(this.clientInfoName);
  }

  /** The declared process id, computed once per client name. */
  agentId(): string {
    if (this.cachedAgentId === null) {
      const reported = this.clientInfoName;
      const ascribed =
        reported && this.isGrokBuild() && reported.trim().toLowerCase() === "cursor"
          ? "grok"
          : reported;
      const parsed = resolveLayer1(ascribed ? { name: ascribed } : undefined, this.signals);
      this.cachedAgentId =
        serializeAgentId(parsed) ?? `${parsed.kind}:${parsed.scope}:${parsed.id}`;
    }
    return this.cachedAgentId;
  }
}

/**
 * Whether `conversationAgentId` may be stamped for the client observed by
 * `processIdentity` (mt#7161).
 *
 * When a non-Claude MCP client such as Antigravity (`antigravity-client`) is
 * launched from a Claude Code shell, the shim can inherit Claude's environment.
 * Stamping a `com.anthropic.claude-code` agentId onto that client's `tools/call`
 * frames would shadow the client's own `_meta["antigravity.google/conversation_id"]`
 * at the daemon. Refuse to stamp a Claude Code agentId when `initialize`
 * identified a different recognized client.
 */
export function allowsConversationStampForClient(
  conversationAgentId: string,
  processIdentity: ShimProcessIdentity | undefined
): boolean {
  return isAgentIdCompatibleWithClientKind(conversationAgentId, processIdentity?.clientKind());
}

/**
 * Add the shim's process id to a `tools/call` request's `_meta` under
 * `PROCESS_AGENT_ID_META_KEY` (mt#5446). Returns a NEW message, or null when
 * the message is not a `tools/call`, has no object `params`, or already carries
 * the key — in which case the caller forwards the original untouched.
 */
export function injectProcessAgentIdMeta(
  msg: JsonRpcMessage,
  agentId: string
): JsonRpcMessage | null {
  if (msg.method !== "tools/call") return null;
  if (!msg.params || typeof msg.params !== "object" || Array.isArray(msg.params)) return null;

  const params = msg.params as Record<string, unknown>;
  const existingMeta = params["_meta"];
  const meta =
    existingMeta !== null && typeof existingMeta === "object" && !Array.isArray(existingMeta)
      ? (existingMeta as Record<string, unknown>)
      : {};
  if (meta[PROCESS_AGENT_ID_META_KEY] !== undefined) return null;

  return {
    ...msg,
    params: { ...params, _meta: { ...meta, [PROCESS_AGENT_ID_META_KEY]: agentId } },
  };
}

export { redactAgentId } from "@minsky/domain/agent-identity/format";
