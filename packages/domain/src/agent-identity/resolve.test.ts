/**
 * Unit tests for priority resolver (ADR-006).
 */
import { describe, test, expect } from "bun:test";
import {
  isConversationGrain,
  resolveAgentId,
  resolveAgentIdParsed,
  resolveAgentIdWithLayer,
  type IdentityFallbackEvent,
} from "./resolve";
import { AGENT_ID_META_KEY } from "./layer2";
import { BAGGAGE_META_KEY, GEN_AI_CONVERSATION_ID_KEY } from "./baggage";
import { ANTIGRAVITY_CONVERSATION_ID_META_KEY, buildDeclaredIdentityKeys } from "./declared";
import { KNOWN_KINDS } from "./kinds";
import { PROCESS_AGENT_ID_META_KEY, type ProcessSignals } from "./layer1";

const BASE_SIGNALS: ProcessSignals = {
  hostname: "test-host",
  username: "testuser",
  pid: 99999,
  startTimeMs: 1700000000000,
};

const PROTOCOL_CONVERSATION_KEY = "io.modelcontextprotocol/conversationId";

const VALID_DECLARED_ID =
  "minsky.native-subagent:run:task-mt123@com.anthropic.claude-code:proc:a1b2c3d4";

describe("resolveAgentId (string output)", () => {
  test("returns a non-empty string always", () => {
    const id = resolveAgentId({ signals: BASE_SIGNALS });
    expect(id).toBeTruthy();
    expect(typeof id).toBe("string");
  });

  test("returns a parseable agentId format", () => {
    const id = resolveAgentId({ clientInfo: { name: "claude-code" }, signals: BASE_SIGNALS });
    // Must be in form kind:scope:id (with optional @parent)
    expect(id).toMatch(/^[^:@]+:[^:@]+:[^@]+/);
  });

  test("Layer 2 wins over Layer 1 when _meta is set", () => {
    const id = resolveAgentId({
      clientInfo: { name: "claude-code" },
      extras: { _meta: { [AGENT_ID_META_KEY]: VALID_DECLARED_ID } },
      signals: BASE_SIGNALS,
    });
    expect(id).toBe(VALID_DECLARED_ID);
  });

  test("falls back to Layer 1 when _meta is absent", () => {
    const id = resolveAgentId({
      clientInfo: { name: "claude-code" },
      extras: {},
      signals: BASE_SIGNALS,
    });
    expect(id).toContain(KNOWN_KINDS.CLAUDE_CODE);
    expect(id).toContain(":proc:");
  });

  test("falls back to Layer 1 when _meta agent_id is malformed", () => {
    const id = resolveAgentId({
      clientInfo: { name: "claude-code" },
      extras: { _meta: { [AGENT_ID_META_KEY]: "not-valid" } },
      signals: BASE_SIGNALS,
    });
    // Should be Layer 1 result — not the malformed string
    expect(id).not.toBe("not-valid");
    expect(id).toContain(KNOWN_KINDS.CLAUDE_CODE);
  });

  test("Layer 3 wins over Layer 2 when provided", () => {
    const layer3: import("./format").ParsedAgentId = {
      kind: "com.anthropic.claude-code",
      scope: "conv",
      id: "layer3-conv-id",
    };
    const id = resolveAgentId({
      extras: { _meta: { [AGENT_ID_META_KEY]: VALID_DECLARED_ID } },
      signals: BASE_SIGNALS,
      layer3Result: layer3,
    });
    expect(id).toBe("com.anthropic.claude-code:conv:layer3-conv-id");
  });
});

describe("resolveAgentIdParsed (structured output)", () => {
  test("Layer 1 result has correct kind for known clientInfo", () => {
    const parsed = resolveAgentIdParsed({
      clientInfo: { name: "claude-code" },
      signals: BASE_SIGNALS,
    });
    expect(parsed.kind).toBe(KNOWN_KINDS.CLAUDE_CODE);
    expect(parsed.scope).toBe("proc");
    expect(parsed.id).toMatch(/^[0-9a-f]{16}$/);
  });

  test("Layer 2 result preserves parent chain from _meta", () => {
    const parsed = resolveAgentIdParsed({
      extras: { _meta: { [AGENT_ID_META_KEY]: VALID_DECLARED_ID } },
      signals: BASE_SIGNALS,
    });
    expect(parsed.kind).toBe("minsky.native-subagent");
    expect(parsed.parent).toBe("com.anthropic.claude-code:proc:a1b2c3d4");
  });

  test("Layer 1 hash is stable across multiple calls with same signals", () => {
    const p1 = resolveAgentIdParsed({ clientInfo: { name: "claude-code" }, signals: BASE_SIGNALS });
    const p2 = resolveAgentIdParsed({ clientInfo: { name: "claude-code" }, signals: BASE_SIGNALS });
    expect(p1.id).toBe(p2.id);
  });

  test("Layer 1 hash differs for different pids", () => {
    const p1 = resolveAgentIdParsed({
      clientInfo: { name: "claude-code" },
      signals: { ...BASE_SIGNALS, pid: 111 },
    });
    const p2 = resolveAgentIdParsed({
      clientInfo: { name: "claude-code" },
      signals: { ...BASE_SIGNALS, pid: 222 },
    });
    expect(p1.id).not.toBe(p2.id);
  });
});

describe("resolveAgentIdWithLayer (provenance output, mt#3986)", () => {
  const CONVERSATION_UUID = "2154425b-1c30-4f0e-9d51-0b73b9a2f5a1";
  const OTHER_UUID = "9f8e7d6c-5b4a-4392-8271-605f4e3d2c1b";

  test("AT1: resolves from baggage alone and reports the key and layer", () => {
    const resolution = resolveAgentIdWithLayer({
      clientInfo: { name: "claude-code" },
      extras: {
        _meta: { [BAGGAGE_META_KEY]: `${GEN_AI_CONVERSATION_ID_KEY}=${CONVERSATION_UUID}` },
      },
      signals: BASE_SIGNALS,
    });

    expect(resolution.agentId).toBe(`${KNOWN_KINDS.CLAUDE_CODE}:conv:${CONVERSATION_UUID}`);
    expect(resolution.keyThatAnswered).toBe(BAGGAGE_META_KEY);
    // Layer 2, not 3: the reader cannot distinguish a stamped id from a
    // cooperating caller's declared one — see resolve.ts's docblock.
    expect(resolution.layer).toBe(2);
  });

  test("AT2: honors ORDER when both keys carry DIFFERENT ids", () => {
    const resolution = resolveAgentIdWithLayer({
      clientInfo: { name: "claude-code" },
      extras: {
        _meta: {
          [AGENT_ID_META_KEY]: `${KNOWN_KINDS.CLAUDE_CODE}:conv:${CONVERSATION_UUID}`,
          [BAGGAGE_META_KEY]: `${GEN_AI_CONVERSATION_ID_KEY}=${OTHER_UUID}`,
        },
      },
      signals: BASE_SIGNALS,
    });

    expect(resolution.agentId).toContain(CONVERSATION_UUID);
    expect(resolution.agentId).not.toContain(OTHER_UUID);
    expect(resolution.keyThatAnswered).toBe(AGENT_ID_META_KEY);
  });

  test("AT3: falls back to Layer 1 and emits the tried keys plus the answering layer", () => {
    // Observed through an injected sink, not a patched logger (ADR-036).
    const events: IdentityFallbackEvent[] = [];

    const resolution = resolveAgentIdWithLayer({
      clientInfo: { name: "claude-code" },
      extras: { _meta: { unrelated: "x" } },
      signals: BASE_SIGNALS,
      onFallback: (event) => events.push(event),
    });

    expect(resolution.layer).toBe(1);
    expect(resolution.keyThatAnswered).toBeNull();
    expect(events.length).toBe(1);
    // Expectation updated in mt#7161: DEFAULT_DECLARED_IDENTITY_KEYS now includes
    // `antigravity.google/conversation_id`. Previously: [AGENT_ID_META_KEY, BAGGAGE_META_KEY].
    expect(events[0]?.keysTried).toEqual([
      AGENT_ID_META_KEY,
      BAGGAGE_META_KEY,
      ANTIGRAVITY_CONVERSATION_ID_META_KEY,
    ]);
    expect(events[0]?.layer).toBe(1);
    expect(events[0]?.agentId).toBe(resolution.agentId);
  });

  test("AT3: the tried-keys list reflects a configured protocol key", () => {
    const events: IdentityFallbackEvent[] = [];

    resolveAgentIdWithLayer({
      clientInfo: { name: "claude-code" },
      signals: BASE_SIGNALS,
      declaredKeys: buildDeclaredIdentityKeys(PROTOCOL_CONVERSATION_KEY),
      onFallback: (event) => events.push(event),
    });

    // Expectation updated in mt#7161: includes `antigravity.google/conversation_id`
    // before the configured protocol key.
    expect(events[0]?.keysTried).toEqual([
      AGENT_ID_META_KEY,
      BAGGAGE_META_KEY,
      ANTIGRAVITY_CONVERSATION_ID_META_KEY,
      "io.modelcontextprotocol/conversationId",
    ]);
  });

  test("mt#7161: resolves Antigravity worker calls to com.google.antigravity:conv:<id>", () => {
    const resolution = resolveAgentIdWithLayer({
      clientInfo: { name: "antigravity-client" },
      extras: {
        mcpReq: {
          _meta: {
            [ANTIGRAVITY_CONVERSATION_ID_META_KEY]: CONVERSATION_UUID,
            "antigravity.google/root_conversation_id": CONVERSATION_UUID,
          },
        },
      },
      signals: BASE_SIGNALS,
    });

    expect(resolution.layer).toBe(2);
    expect(resolution.keyThatAnswered).toBe(ANTIGRAVITY_CONVERSATION_ID_META_KEY);
    expect(resolution.agentId).toBe(`${KNOWN_KINDS.ANTIGRAVITY}:conv:${CONVERSATION_UUID}`);
    expect(isConversationGrain(resolution)).toBe(true);
  });

  test("mt#5326: the fallback event carries _meta key NAMES, sorted, and no values", () => {
    const events: IdentityFallbackEvent[] = [];
    resolveAgentIdWithLayer({
      clientInfo: { name: "claude-ai" },
      extras: { mcpReq: { _meta: { b: 1, a: "secret-value" } } },
      signals: BASE_SIGNALS,
      onFallback: (event) => events.push(event),
    });

    expect(events[0]?.metaKeys).toEqual(["a", "b"]);
    expect(events[0]?.clientName).toBe("claude-ai");
    expect(JSON.stringify(events[0])).not.toContain("secret-value");
  });

  test("mt#5326: a request with no _meta reports no key names", () => {
    const events: IdentityFallbackEvent[] = [];
    resolveAgentIdWithLayer({
      clientInfo: { name: "claude-ai" },
      signals: BASE_SIGNALS,
      onFallback: (event) => events.push(event),
    });
    expect(events[0]?.metaKeys).toEqual([]);
  });

  test("does NOT emit a fallback event when a declared key answers", () => {
    const events: IdentityFallbackEvent[] = [];

    resolveAgentIdWithLayer({
      clientInfo: { name: "claude-code" },
      extras: { _meta: { [AGENT_ID_META_KEY]: VALID_DECLARED_ID } },
      signals: BASE_SIGNALS,
      onFallback: (event) => events.push(event),
    });

    expect(events.length).toBe(0);
  });

  test("fires the fallback sink exactly once per call, via any entry point", () => {
    const events: IdentityFallbackEvent[] = [];
    const inputs = {
      clientInfo: { name: "claude-code" },
      signals: BASE_SIGNALS,
      onFallback: (event: IdentityFallbackEvent) => events.push(event),
    };

    resolveAgentId(inputs);
    expect(events.length).toBe(1);

    resolveAgentIdParsed(inputs);
    expect(events.length).toBe(2);
  });

  test("never reports a layer its agentId did not come from (PR #2877 R1)", () => {
    // A `parsed` id that will not serialize used to yield a Layer 1 STRING
    // paired with `layer: 2` and the Layer 2 `parsed` — three fields
    // disagreeing about where the identity came from, and no fallback event.
    // An invalid scope is the cheapest way to make serialization fail.
    const events: IdentityFallbackEvent[] = [];
    const unserializable = {
      kind: KNOWN_KINDS.CLAUDE_CODE,
      scope: "not-a-scope",
      id: "x",
    } as unknown as Parameters<typeof resolveAgentIdWithLayer>[0]["layer3Result"];

    const resolution = resolveAgentIdWithLayer({
      clientInfo: { name: "claude-code" },
      signals: BASE_SIGNALS,
      layer3Result: unserializable,
      onFallback: (event) => events.push(event),
    });

    // Falls all the way through to a coherent Layer 1 resolution...
    expect(resolution.layer).toBe(1);
    expect(resolution.parsed.scope).not.toBe("not-a-scope");
    expect(resolution.agentId).toBe(
      `${resolution.parsed.kind}:${resolution.parsed.scope}:${resolution.parsed.id}`
    );
    // ...and the degradation is REPORTED rather than swallowed.
    expect(events.length).toBe(1);
    expect(events[0]?.layer).toBe(1);
  });

  test("keeps resolveAgentId and resolveAgentIdParsed consistent with the resolution", () => {
    const inputs = {
      clientInfo: { name: "claude-code" },
      extras: {
        _meta: { [BAGGAGE_META_KEY]: `${GEN_AI_CONVERSATION_ID_KEY}=${CONVERSATION_UUID}` },
      },
      signals: BASE_SIGNALS,
    };

    const resolution = resolveAgentIdWithLayer(inputs);
    expect(resolveAgentId(inputs)).toBe(resolution.agentId);
    expect(resolveAgentIdParsed(inputs)).toEqual(resolution.parsed);
  });
});

describe("connectionKey threading (mt#5446)", () => {
  test("two connections that declare nothing resolve to different Layer 1 ids", () => {
    const a = resolveAgentIdWithLayer({
      clientInfo: { name: "claude-code" },
      signals: BASE_SIGNALS,
      connectionKey: "conn-a",
    });
    const b = resolveAgentIdWithLayer({
      clientInfo: { name: "claude-code" },
      signals: BASE_SIGNALS,
      connectionKey: "conn-b",
    });
    expect(a.layer).toBe(1);
    expect(a.agentId).not.toBe(b.agentId);
  });

  test("a declared id still wins over the connection-keyed fallback", () => {
    const r = resolveAgentIdWithLayer({
      extras: { _meta: { [AGENT_ID_META_KEY]: VALID_DECLARED_ID } },
      signals: BASE_SIGNALS,
      connectionKey: "conn-a",
    });
    expect(r.layer).toBe(2);
    expect(r.agentId).toBe(VALID_DECLARED_ID);
  });
});

describe("isConversationGrain (mt#5446)", () => {
  const CONV = "com.anthropic.claude-code:conv:d58a68d3-ca0e-4516-81b7-709c35a3f677";
  const PROC = "com.anthropic.claude-desktop:proc:0123456789abcdef";

  test("Layer 1 is never conversation grain", () => {
    const r = resolveAgentIdWithLayer({ signals: BASE_SIGNALS });
    expect(isConversationGrain(r)).toBe(false);
  });

  test("a declared conversation id is conversation grain", () => {
    const r = resolveAgentIdWithLayer({ extras: { _meta: { [AGENT_ID_META_KEY]: CONV } } });
    expect(r.layer).toBe(2);
    expect(isConversationGrain(r)).toBe(true);
  });

  test("a declared process id is NOT conversation grain, though it answered at Layer 2", () => {
    const r = resolveAgentIdWithLayer({ extras: { _meta: { [AGENT_ID_META_KEY]: PROC } } });
    expect(r.layer).toBe(2);
    expect(isConversationGrain(r)).toBe(false);
  });

  test("a declared hash id is NOT conversation grain", () => {
    const r = resolveAgentIdWithLayer({
      extras: { _meta: { [AGENT_ID_META_KEY]: "unknown:hash:0123456789abcdef" } },
    });
    expect(r.layer).toBe(2);
    expect(isConversationGrain(r)).toBe(false);
  });
});

describe("client-supplied process id (mt#5446)", () => {
  const SHIM_PROC = "com.anthropic.claude-desktop:proc:0123456789abcdef";
  const CONVERSATION = "1b2c3d4e-0000-4000-8000-00000000abcd";

  test("used in place of the server's own hash, and still reported as Layer 1", () => {
    const events: IdentityFallbackEvent[] = [];
    const r = resolveAgentIdWithLayer({
      extras: { _meta: { [PROCESS_AGENT_ID_META_KEY]: SHIM_PROC } },
      signals: BASE_SIGNALS,
      onFallback: (e) => events.push(e),
    });
    expect(r.layer).toBe(1);
    expect(r.agentId).toBe(SHIM_PROC);
    expect(r.keyThatAnswered).toBe(PROCESS_AGENT_ID_META_KEY);
    expect(events).toHaveLength(1);
  });

  test("never shadows a conversation id the caller sent only as baggage", () => {
    const r = resolveAgentIdWithLayer({
      extras: {
        _meta: {
          [PROCESS_AGENT_ID_META_KEY]: SHIM_PROC,
          [BAGGAGE_META_KEY]: `${GEN_AI_CONVERSATION_ID_KEY}=${CONVERSATION}`,
        },
      },
      clientInfo: { name: "claude-code" },
    });
    expect(r.layer).toBe(2);
    expect(r.parsed.scope).toBe("conv");
    expect(r.parsed.id).toBe(CONVERSATION);
  });

  test("never shadows the configured protocol conversation key", () => {
    const r = resolveAgentIdWithLayer({
      extras: {
        _meta: {
          [PROCESS_AGENT_ID_META_KEY]: SHIM_PROC,
          [PROTOCOL_CONVERSATION_KEY]: CONVERSATION,
        },
      },
      clientInfo: { name: "claude-code" },
      declaredKeys: buildDeclaredIdentityKeys(PROTOCOL_CONVERSATION_KEY),
    });
    expect(r.layer).toBe(2);
    expect(r.parsed.id).toBe(CONVERSATION);
  });

  test("a conversation-scoped value under the process key is ignored", () => {
    const r = resolveAgentIdWithLayer({
      extras: {
        _meta: { [PROCESS_AGENT_ID_META_KEY]: `com.anthropic.claude-code:conv:${CONVERSATION}` },
      },
      signals: BASE_SIGNALS,
    });
    expect(r.layer).toBe(1);
    expect(r.parsed.scope).not.toBe("conv");
    expect(r.keyThatAnswered).toBeNull();
  });
});
