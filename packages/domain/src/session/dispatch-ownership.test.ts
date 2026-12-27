/** Who owns a dispatch, and who may close it by hand (mt#5610). */
import { describe, expect, test } from "bun:test";
import {
  DISPATCH_OWNER_GONE_AFTER_MS,
  decideDispatchClose,
  identifyDispatchCloser,
  isDispatchOwnerGone,
  resolveDispatchOwner,
  type ClosableDispatchRow,
  type DispatchCloser,
} from "./dispatch-ownership";

const NOW_MS = Date.parse("2026-12-22T12:00:00.000Z");
const OWNER = "11111111-aaaa-4aaa-8aaa-111111111111";
const OTHER = "22222222-bbbb-4bbb-8bbb-222222222222";
const SESSION = "325be2f1-0000-4000-8000-000000000001";
const OTHER_SESSION = "99990000-0000-4000-8000-000000000002";

function row(overrides: Partial<ClosableDispatchRow> = {}): ClosableDispatchRow {
  return {
    id: "attempt-1",
    parentAgentSessionId: OWNER,
    resumedFromInvocationId: null,
    subagentSessionId: SESSION,
    endedAt: null,
    ...overrides,
  };
}

function conversation(conversationId: string): DispatchCloser {
  return {
    kind: "conversation",
    conversationId,
    agentId: `com.anthropic.claude-code:conv:${conversationId}`,
  };
}

describe("resolveDispatchOwner", () => {
  test("reads the owner from the row itself", () => {
    expect(resolveDispatchOwner(row(), [row()])).toBe(OWNER);
  });

  test("a resumed attempt without an owner takes the one of the attempt it resumes", () => {
    const first = row({ endedAt: new Date(NOW_MS) });
    const second = row({
      id: "attempt-2",
      parentAgentSessionId: null,
      resumedFromInvocationId: first.id,
    });
    expect(resolveDispatchOwner(second, [first, second])).toBe(OWNER);
  });

  test("is null when no attempt names an owner, also for a chain that loops", () => {
    const a = row({ id: "a", parentAgentSessionId: null, resumedFromInvocationId: "b" });
    const b = row({ id: "b", parentAgentSessionId: null, resumedFromInvocationId: "a" });
    expect(resolveDispatchOwner(a, [a, b])).toBeNull();
  });
});

describe("isDispatchOwnerGone", () => {
  test("a conversation with a recent event is there", () => {
    expect(
      isDispatchOwnerGone({ lastEventAtMs: NOW_MS - 60_000, endedHintAtMs: null }, NOW_MS)
    ).toBe(false);
  });

  test("a conversation quiet for the whole bound is gone", () => {
    const quietSince = NOW_MS - DISPATCH_OWNER_GONE_AFTER_MS;
    expect(isDispatchOwnerGone({ lastEventAtMs: quietSince, endedHintAtMs: null }, NOW_MS)).toBe(
      true
    );
    expect(
      isDispatchOwnerGone({ lastEventAtMs: quietSince + 1, endedHintAtMs: null }, NOW_MS)
    ).toBe(false);
  });

  test("an ended conversation is gone at once, unless something happened after the end", () => {
    const endedAt = NOW_MS - 60_000;
    expect(isDispatchOwnerGone({ lastEventAtMs: endedAt, endedHintAtMs: endedAt }, NOW_MS)).toBe(
      true
    );
    expect(
      isDispatchOwnerGone({ lastEventAtMs: endedAt + 1, endedHintAtMs: endedAt }, NOW_MS)
    ).toBe(false);
  });

  test("a conversation nothing is known about counts as gone, so somebody is told", () => {
    expect(isDispatchOwnerGone({ lastEventAtMs: null, endedHintAtMs: null }, NOW_MS)).toBe(true);
  });
});

describe("identifyDispatchCloser", () => {
  test("an MCP call from a conversation is that conversation", () => {
    expect(
      identifyDispatchCloser({
        callerInterface: "mcp",
        callerAgentId: `com.anthropic.claude-code:conv:${OWNER}`,
        interactiveTerminal: false,
      })
    ).toEqual(conversation(OWNER));
  });

  test("an MCP call that names only a process is unidentified", () => {
    const agentId = "com.anthropic.claude-code:proc:a1b2c3d4e5f6a7b8";
    expect(
      identifyDispatchCloser({
        callerInterface: "mcp",
        callerAgentId: agentId,
        interactiveTerminal: false,
      })
    ).toEqual({ kind: "unidentified", agentId });
  });

  test("a terminal without an agent identity is a person", () => {
    expect(
      identifyDispatchCloser({
        callerInterface: "cli",
        callerAgentId: null,
        interactiveTerminal: true,
      })
    ).toEqual({ kind: "person" });
  });

  test("a command-line call that is not at a terminal is not a person", () => {
    expect(
      identifyDispatchCloser({
        callerInterface: "cli",
        callerAgentId: null,
        interactiveTerminal: false,
      }).kind
    ).toBe("unidentified");
  });

  test("a conversation at a terminal is the conversation, not a person", () => {
    expect(
      identifyDispatchCloser({
        callerInterface: "cli",
        callerAgentId: `com.anthropic.claude-code:conv:${OTHER}`,
        interactiveTerminal: true,
      })
    ).toEqual(conversation(OTHER));
  });
});

describe("decideDispatchClose", () => {
  test("the owner's conversation may close it, whatever the case of the recorded id", () => {
    const mine = row({ parentAgentSessionId: OWNER.toUpperCase() });
    const decision = decideDispatchClose({ chain: [mine], closer: conversation(OWNER) });
    expect(decision).toEqual({
      kind: "close",
      rows: [mine],
      closedBy: `com.anthropic.claude-code:conv:${OWNER}`,
    });
  });

  test("another conversation may not", () => {
    expect(decideDispatchClose({ chain: [row()], closer: conversation(OTHER) })).toEqual({
      kind: "refuse",
      refusal: { cause: "not-owner", owner: OWNER },
    });
  });

  test("without a recorded owner, no conversation may close it but a person may", () => {
    const orphan = row({ parentAgentSessionId: null });
    expect(decideDispatchClose({ chain: [orphan], closer: conversation(OWNER) })).toEqual({
      kind: "refuse",
      refusal: { cause: "owner-unknown" },
    });
    expect(decideDispatchClose({ chain: [orphan], closer: { kind: "person" } })).toMatchObject({
      kind: "close",
      rows: [orphan],
    });
  });

  test("an unidentified caller may not, even without a recorded owner", () => {
    expect(
      decideDispatchClose({
        chain: [row({ parentAgentSessionId: null })],
        closer: { kind: "unidentified", agentId: null },
      })
    ).toEqual({ kind: "refuse", refusal: { cause: "caller-unidentified" } });
  });

  test("only open rows are closed", () => {
    const ended = row({ endedAt: new Date(NOW_MS) });
    const open = row({
      id: "attempt-2",
      parentAgentSessionId: null,
      resumedFromInvocationId: ended.id,
    });
    expect(
      decideDispatchClose({ chain: [ended, open], closer: conversation(OWNER) })
    ).toMatchObject({ kind: "close", rows: [open] });
    expect(decideDispatchClose({ chain: [ended], closer: conversation(OWNER) })).toEqual({
      kind: "refuse",
      refusal: { cause: "nothing-open" },
    });
  });

  test("open dispatches in two sessions need a session id, full or shortened", () => {
    const one = row();
    const two = row({ id: "other", subagentSessionId: OTHER_SESSION });
    const closer = conversation(OWNER);
    expect(decideDispatchClose({ chain: [one, two], closer })).toEqual({
      kind: "refuse",
      refusal: { cause: "several-sessions", sessionIds: [SESSION, OTHER_SESSION] },
    });
    for (const sessionId of [SESSION, "325be2f1"]) {
      expect(decideDispatchClose({ chain: [one, two], closer, sessionId })).toMatchObject({
        kind: "close",
        rows: [one],
      });
    }
    expect(decideDispatchClose({ chain: [one, two], closer, sessionId: "325b" })).toEqual({
      kind: "refuse",
      refusal: { cause: "nothing-open" },
    });
  });
});
