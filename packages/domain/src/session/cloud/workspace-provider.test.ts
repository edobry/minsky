import { describe, expect, test } from "bun:test";
import type {
  ClaudeCloudObserver,
  ClaudeCloudResult,
} from "../../../../../src/adapters/shared/commands/session/claude-cloud";
import type { ConnectResult } from "../../../../../src/adapters/shared/commands/session/claude-tailnet-connect";
import {
  translateCloudWorkspaceReceipt,
  type AnyCloudWorkspaceProvider,
  type ClaudeWorkspaceProvider,
  type ClaudeWorkspaceResult,
  type CloudWorkspaceConnectResult,
  type CloudWorkspaceConversationEvent,
  type CloudWorkspaceProvider,
  type CodexWorkspaceProvider,
  type CodexWorkspaceTurnIssue,
  type CodexWorkspaceTurnOutcome,
  type CodexWorkspaceTurnResult,
} from "./workspace-provider";

// Use exactly the provider keys saved by the workspace. A short client name cannot
// select the correct existing checkout after a controller restart.
const CLAUDE_SESSION = "session_01Hh2QNWtH5ZwwrBhULbpGxW";
const OTHER_CLAUDE_SESSION = "session_01ZZZZZZZZZZZZZZZZZZZZZZ";
const CLAUDE_URL = `https://claude.ai/code/${CLAUDE_SESSION}`;
const CODEX_CONV = "11111111-1111-4111-8111-111111111111";
const OTHER_CODEX_CONV = "22222222-2222-4222-8222-222222222222";
const DIRECTORY = "/controller/private-checkout";
const BRIEF = "private-brief-marker do not copy into evidence";
const ENV_ID = "env_015NqCloudWorkspace";
const LAUNCH_START = "launch-start-1";
const LAUNCH_SEND = "launch-send-2";
const LAUNCH_LATE = "launch-previous-0";
const STREAM_INTERRUPTED = "stream_interrupted";
const PROVIDER_REJECTED = "provider_rejected";
const TURN_FINGERPRINT = "providerTurnFingerprint";
const TURN_ID = "turn_01JCloudTurn";
const DEVICE_NAME = "claude-cloud-01hh2qnw";
const TAILNET_ADDRESS = "100.64.9.42";
const CONNECT_FAILURE_TEXT = "This Mac's Tailscale client gave no status; nothing was sent";

const NO_CAPABILITIES = {
  checkoutVerified: false,
  pushed: false,
  databaseLogin: false,
} as const;

const claudeResult = (overrides: Partial<ClaudeCloudResult> = {}): ClaudeCloudResult => ({
  launchId: LAUNCH_START,
  outcome: "created",
  sessionId: CLAUDE_SESSION,
  url: CLAUDE_URL,
  exitCode: 0,
  issues: [],
  requestedAtMs: 100,
  endedAtMs: 200,
  notificationFailed: false,
  ...overrides,
});

const codexResult = (
  overrides: Partial<CodexWorkspaceTurnResult> = {}
): CodexWorkspaceTurnResult => ({
  launchId: LAUNCH_SEND,
  outcome: "completed",
  conversationId: CODEX_CONV,
  providerTurnId: TURN_ID,
  turnStarted: true,
  exitCode: 0,
  usage: { inputTokens: 120, cachedInputTokens: 30, outputTokens: 45 },
  issues: [],
  requestedAtMs: 300,
  startedAtMs: 320,
  endedAtMs: 500,
  notificationFailed: false,
  ...overrides,
});

function createFakeClaudeProvider(connectReply: ConnectResult) {
  const calls: string[] = [];
  const startEnvs: Array<string | null> = [];
  let releaseExit: (() => void) | undefined;
  let exitReleased = false;

  const provider: CloudWorkspaceProvider<"claude-cloud", ConnectResult> = {
    provider: "claude-cloud",
    async start(request, onSession) {
      calls.push(`start:${request.launchId}`);
      startEnvs.push(request.environmentId);
      exitReleased = false;
      const exitPromise = new Promise<void>((resolve) => {
        releaseExit = () => {
          exitReleased = true;
          resolve();
        };
      });
      await onSession?.({ launchId: request.launchId, conversationId: CLAUDE_SESSION });
      await exitPromise;
      return claudeResult({ launchId: request.launchId, outcome: "created" });
    },
    async connect(request) {
      calls.push(`connect:${request.conversationId}`);
      return connectReply;
    },
    async send(request) {
      calls.push(`send:${request.launchId}`);
      return claudeResult({
        launchId: request.launchId,
        outcome: "accepted",
        sessionId: request.conversationId,
      });
    },
  };

  return {
    provider,
    calls,
    startEnvs,
    isExitReleased: () => exitReleased,
    finishStart: () => releaseExit?.(),
  };
}

function createFakeCodexProvider(reply: CodexWorkspaceTurnResult) {
  const calls: string[] = [];

  const provider: CodexWorkspaceProvider = {
    provider: "codex-cloud",
    async start(request, onSession) {
      calls.push(`start:${request.launchId}`);
      await onSession?.({ launchId: request.launchId, conversationId: CODEX_CONV });
      return { ...reply, launchId: request.launchId };
    },
    async connect(request) {
      calls.push(`connect:${request.conversationId}`);
      return { status: "connected", alreadyConnected: true };
    },
    async send(request) {
      calls.push(`send:${request.launchId}`);
      return reply;
    },
  };

  return { provider, calls };
}

describe("CloudWorkspaceProvider contract and Claude compatibility", () => {
  test("real Claude result and connector variants satisfy the shared contract", () => {
    // Compile-time mutual compatibility between ClaudeCloudResult and ClaudeWorkspaceResult.
    const toDomain = (result: ClaudeCloudResult): ClaudeWorkspaceResult => result;
    const toAdapter = (result: ClaudeWorkspaceResult): ClaudeCloudResult => result;
    const roundTrip = toAdapter(toDomain(claudeResult()));
    expect(roundTrip.sessionId).toBe(CLAUDE_SESSION);

    const observerCheck: ClaudeCloudObserver["onSession"] = (event) => {
      const normalized: CloudWorkspaceConversationEvent = {
        launchId: event.launchId,
        conversationId: event.sessionId,
      };
      expect(normalized.conversationId).toBe(CLAUDE_SESSION);
    };
    observerCheck?.({ launchId: LAUNCH_START, sessionId: CLAUDE_SESSION });

    const connected: ConnectResult = {
      status: "connected",
      address: TAILNET_ADDRESS,
      alreadyConnected: false,
      deviceName: DEVICE_NAME,
      notes: [],
    };
    const alreadyConnected: ConnectResult = {
      status: "connected",
      address: TAILNET_ADDRESS,
      alreadyConnected: true,
      deviceName: DEVICE_NAME,
      notes: [],
    };
    const failed: ConnectResult = {
      status: "failed",
      failedStep: "device",
      message: CONNECT_FAILURE_TEXT,
      deviceName: DEVICE_NAME,
      notes: ["Key k1 was deleted"],
    };

    const contractResults: CloudWorkspaceConnectResult[] = [connected, alreadyConnected, failed];
    expect(contractResults.map((entry) => entry.status)).toEqual([
      "connected",
      "connected",
      "failed",
    ]);
  });

  test("delivers canonical conversation callback before start exits, connects separately, and distinguishes created from accepted", async () => {
    const connectOk: ConnectResult = {
      status: "connected",
      address: TAILNET_ADDRESS,
      alreadyConnected: true,
      deviceName: DEVICE_NAME,
      notes: [],
    };
    const fake = createFakeClaudeProvider(connectOk);
    const asClaude: ClaudeWorkspaceProvider = fake.provider;
    const asUnion: AnyCloudWorkspaceProvider = asClaude;
    expect(asUnion.provider).toBe("claude-cloud");

    const seenEvents: CloudWorkspaceConversationEvent[] = [];
    let callbackBeforeExit = false;

    const startPromise = fake.provider.start(
      {
        launchId: LAUNCH_START,
        directory: DIRECTORY,
        environmentId: null,
        brief: BRIEF,
      },
      (event) => {
        callbackBeforeExit = !fake.isExitReleased();
        seenEvents.push(event);
        fake.finishStart();
      }
    );

    const startReceipt = await startPromise;
    expect(callbackBeforeExit).toBe(true);
    expect(fake.startEnvs).toEqual([null]);
    expect(seenEvents).toEqual([{ launchId: LAUNCH_START, conversationId: CLAUDE_SESSION }]);

    const startEvidence = translateCloudWorkspaceReceipt({
      provider: "claude-cloud",
      operation: "start",
      expectedLaunchId: LAUNCH_START,
      expectedConversationId: seenEvents[0]?.conversationId,
      receipt: startReceipt,
    });
    expect(startEvidence).toEqual({
      provider: "claude-cloud",
      operation: "start",
      launchId: LAUNCH_START,
      outcome: "created",
      conversationId: CLAUDE_SESSION,
      requestedAtMs: 100,
      exitCode: 0,
      turnStarted: false,
      turnCompleted: false,
      notificationFailed: false,
      establishes: NO_CAPABILITIES,
      issues: [],
    });
    expect("providerTurnId" in startEvidence).toBe(false);
    expect("turnStartedAtMs" in startEvidence).toBe(false);
    expect("turnEndedAtMs" in startEvidence).toBe(false);
    expect("url" in startEvidence).toBe(false);

    const connectResult = await fake.provider.connect({
      conversationId: CLAUDE_SESSION,
      directory: DIRECTORY,
    });
    expect(connectResult).toEqual(connectOk);

    const sendReceipt = await fake.provider.send({
      launchId: LAUNCH_SEND,
      conversationId: CLAUDE_SESSION,
      directory: DIRECTORY,
      brief: BRIEF,
    });
    const sendEvidence = translateCloudWorkspaceReceipt({
      provider: "claude-cloud",
      operation: "send",
      expectedLaunchId: LAUNCH_SEND,
      expectedConversationId: CLAUDE_SESSION,
      receipt: sendReceipt,
    });

    expect(sendEvidence).toEqual({
      provider: "claude-cloud",
      operation: "send",
      launchId: LAUNCH_SEND,
      outcome: "accepted",
      conversationId: CLAUDE_SESSION,
      requestedAtMs: 100,
      exitCode: 0,
      turnStarted: false,
      turnCompleted: false,
      notificationFailed: false,
      establishes: NO_CAPABILITIES,
      issues: [],
    });
    expect("providerTurnId" in sendEvidence).toBe(false);
    expect("turnEndedAtMs" in sendEvidence).toBe(false);
    expect(fake.calls).toEqual([
      `start:${LAUNCH_START}`,
      `connect:${CLAUDE_SESSION}`,
      `send:${LAUNCH_SEND}`,
    ]);
  });

  test("accepts an explicit environmentId and connector failure without calling send", async () => {
    const connectFailed: ConnectResult = {
      status: "failed",
      failedStep: "join",
      message: CONNECT_FAILURE_TEXT,
      deviceName: DEVICE_NAME,
      notes: [],
    };
    const fake = createFakeClaudeProvider(connectFailed);
    const startPromise = fake.provider.start(
      { launchId: LAUNCH_START, directory: DIRECTORY, environmentId: ENV_ID, brief: BRIEF },
      () => fake.finishStart()
    );
    await startPromise;
    expect(fake.startEnvs).toEqual([ENV_ID]);

    const connected = await fake.provider.connect({
      conversationId: CLAUDE_SESSION,
      directory: DIRECTORY,
    });
    expect(connected.status).toBe("failed");
    expect(fake.calls).toEqual([`start:${LAUNCH_START}`, `connect:${CLAUDE_SESSION}`]);
  });

  test("preserves Claude not_submitted, rejected, and downgrades conflicts and notification failure to uncertain", () => {
    const notSubmitted = translateCloudWorkspaceReceipt({
      provider: "claude-cloud",
      operation: "start",
      expectedLaunchId: LAUNCH_START,
      receipt: claudeResult({
        outcome: "not_submitted",
        sessionId: undefined,
        url: undefined,
        exitCode: null,
        issues: ["launch_failed"],
      }),
    });
    expect(notSubmitted).toMatchObject({
      outcome: "not_submitted",
      exitCode: null,
      turnStarted: false,
      turnCompleted: false,
      issues: ["launch_failed"],
    });

    const rejected = translateCloudWorkspaceReceipt({
      provider: "claude-cloud",
      operation: "send",
      expectedLaunchId: LAUNCH_SEND,
      expectedConversationId: CLAUDE_SESSION,
      receipt: claudeResult({
        launchId: LAUNCH_SEND,
        outcome: "rejected",
        exitCode: 1,
        issues: ["session_archived"],
      }),
    });
    expect(rejected).toMatchObject({
      outcome: "rejected",
      conversationId: CLAUDE_SESSION,
      exitCode: 1,
      issues: ["session_archived"],
    });

    const notifyFailed = translateCloudWorkspaceReceipt({
      provider: "claude-cloud",
      operation: "start",
      expectedLaunchId: LAUNCH_START,
      receipt: claudeResult({ outcome: "created", notificationFailed: true }),
    });
    expect(notifyFailed).toMatchObject({
      outcome: "uncertain",
      conversationId: CLAUDE_SESSION,
      notificationFailed: true,
      issues: ["notification_failed"],
    });

    const wrongSession = translateCloudWorkspaceReceipt({
      provider: "claude-cloud",
      operation: "send",
      expectedLaunchId: LAUNCH_SEND,
      expectedConversationId: CLAUDE_SESSION,
      receipt: claudeResult({
        launchId: LAUNCH_SEND,
        outcome: "accepted",
        sessionId: OTHER_CLAUDE_SESSION,
      }),
    });
    expect(wrongSession).toMatchObject({
      outcome: "uncertain",
      conversationId: CLAUDE_SESSION,
      issues: ["conversation_mismatch"],
    });

    const wrongOperation = translateCloudWorkspaceReceipt({
      provider: "claude-cloud",
      operation: "start",
      expectedLaunchId: LAUNCH_START,
      receipt: claudeResult({ outcome: "accepted" }),
    });
    expect(wrongOperation).toMatchObject({
      outcome: "uncertain",
      issues: ["operation_outcome_mismatch"],
    });

    const exitZeroUnconfirmed = translateCloudWorkspaceReceipt({
      provider: "claude-cloud",
      operation: "start",
      expectedLaunchId: LAUNCH_START,
      receipt: claudeResult({
        outcome: "unconfirmed",
        sessionId: undefined,
        url: undefined,
        exitCode: 0,
        issues: ["missing_session"],
      }),
    });
    expect(exitZeroUnconfirmed).toMatchObject({
      outcome: "uncertain",
      exitCode: 0,
      turnCompleted: false,
      issues: ["missing_session"],
    });

    const lateClaude = translateCloudWorkspaceReceipt({
      provider: "claude-cloud",
      operation: "send",
      expectedLaunchId: LAUNCH_SEND,
      expectedConversationId: CLAUDE_SESSION,
      receipt: claudeResult({ launchId: LAUNCH_LATE, outcome: "accepted" }),
    });
    expect(lateClaude).toMatchObject({
      outcome: "uncertain",
      launchId: LAUNCH_SEND,
      conversationId: CLAUDE_SESSION,
      exitCode: null,
      issues: ["launch_mismatch"],
    });
  });
});

describe("Codex turn evidence correlation and privacy", () => {
  test("translates a matching Codex turn with explicit turn ID and preserves absent turn ID", async () => {
    const fake = createFakeCodexProvider(codexResult());
    const connected = await fake.provider.connect({
      conversationId: CODEX_CONV,
      directory: DIRECTORY,
    });
    expect(connected).toEqual({ status: "connected", alreadyConnected: true });

    const receipt = await fake.provider.send({
      launchId: LAUNCH_SEND,
      conversationId: CODEX_CONV,
      directory: DIRECTORY,
      brief: BRIEF,
    });
    const matched = translateCloudWorkspaceReceipt({
      provider: "codex-cloud",
      operation: "send",
      expectedLaunchId: LAUNCH_SEND,
      expectedConversationId: CODEX_CONV,
      receipt,
    });

    expect(matched).toEqual({
      provider: "codex-cloud",
      operation: "send",
      launchId: LAUNCH_SEND,
      outcome: "turn_completed",
      conversationId: CODEX_CONV,
      // The opaque provider ID now survives only as a digest to keep free text private.
      providerTurnFingerprint: new Bun.CryptoHasher("sha256").update(TURN_ID).digest("hex"),
      requestedAtMs: 300,
      turnStartedAtMs: 320,
      turnEndedAtMs: 500,
      exitCode: 0,
      turnStarted: true,
      turnCompleted: true,
      notificationFailed: false,
      establishes: NO_CAPABILITIES,
      usage: { inputTokens: 120, cachedInputTokens: 30, outputTokens: 45 },
      issues: [],
    });
    expect(fake.calls).toEqual([`connect:${CODEX_CONV}`, `send:${LAUNCH_SEND}`]);

    const withoutTurnId = translateCloudWorkspaceReceipt({
      provider: "codex-cloud",
      operation: "send",
      expectedLaunchId: LAUNCH_SEND,
      expectedConversationId: CODEX_CONV,
      receipt: codexResult({ providerTurnId: undefined }),
    });
    expect(withoutTurnId.outcome).toBe("turn_completed");
    expect("providerTurnId" in withoutTurnId).toBe(false);
    expect(TURN_FINGERPRINT in withoutTurnId).toBe(false);
  });

  test("rejects a late receipt on the same conversation and does not retry", async () => {
    const lateReceipt = codexResult({ launchId: LAUNCH_LATE, conversationId: CODEX_CONV });
    const fake = createFakeCodexProvider(lateReceipt);
    const returned = await fake.provider.send({
      launchId: LAUNCH_SEND,
      conversationId: CODEX_CONV,
      directory: DIRECTORY,
      brief: BRIEF,
    });

    const evidence = translateCloudWorkspaceReceipt({
      provider: "codex-cloud",
      operation: "send",
      expectedLaunchId: LAUNCH_SEND,
      expectedConversationId: CODEX_CONV,
      receipt: returned,
    });

    expect(evidence).toEqual({
      provider: "codex-cloud",
      operation: "send",
      launchId: LAUNCH_SEND,
      outcome: "uncertain",
      conversationId: CODEX_CONV,
      exitCode: null,
      turnStarted: false,
      turnCompleted: false,
      notificationFailed: false,
      establishes: NO_CAPABILITIES,
      issues: ["launch_mismatch"],
    });
    expect("providerTurnId" in evidence).toBe(false);
    expect("turnStartedAtMs" in evidence).toBe(false);
    expect("turnEndedAtMs" in evidence).toBe(false);
    expect("usage" in evidence).toBe(false);
    expect(fake.calls).toEqual([`send:${LAUNCH_SEND}`]);
  });

  test.each<[string, CodexWorkspaceTurnResult, string]>([
    [
      "a different conversation",
      codexResult({ conversationId: OTHER_CODEX_CONV }),
      "conversation_mismatch",
    ],
    [
      "interrupted I/O",
      codexResult({
        outcome: "interrupted_unconfirmed",
        exitCode: null,
        issues: [STREAM_INTERRUPTED],
      }),
      STREAM_INTERRUPTED,
    ],
    ["an observer failure", codexResult({ notificationFailed: true }), "notification_failed"],
    [
      "a guessed outcome",
      codexResult({ outcome: "succeeded" as unknown as CodexWorkspaceTurnOutcome }),
      "unknown_outcome",
    ],
    [
      "an absent conversation ID",
      codexResult({ conversationId: undefined }),
      "missing_conversation",
    ],
    [
      "misleading exit zero on missing terminal",
      codexResult({
        outcome: "interrupted_unconfirmed",
        exitCode: 0,
        issues: ["missing_terminal"],
      }),
      "missing_terminal",
    ],
    [
      "misleading exit zero on provider rejection",
      codexResult({ outcome: PROVIDER_REJECTED, exitCode: 0, turnStarted: false }),
      "contradictory_exit",
    ],
    [
      "claimed completion without turn start",
      codexResult({ outcome: "completed", turnStarted: false }),
      "invalid_sequence",
    ],
  ])("leaves Codex outcome uncertain on %s", (_label, receipt, expectedIssue) => {
    const evidence = translateCloudWorkspaceReceipt({
      provider: "codex-cloud",
      operation: "send",
      expectedLaunchId: LAUNCH_SEND,
      expectedConversationId: CODEX_CONV,
      receipt,
    });

    expect(evidence.outcome).toBe("uncertain");
    expect(evidence.turnCompleted).toBe(false);
    expect("turnEndedAtMs" in evidence).toBe(false);
    expect(evidence.issues).toContain(expectedIssue);
  });

  test("preserves Codex not_submitted and provider_rejected cleanly", () => {
    const notSubmitted = translateCloudWorkspaceReceipt({
      provider: "codex-cloud",
      operation: "start",
      expectedLaunchId: LAUNCH_START,
      receipt: codexResult({
        launchId: LAUNCH_START,
        outcome: "not_submitted",
        conversationId: undefined,
        providerTurnId: undefined,
        turnStarted: false,
        exitCode: null,
        usage: undefined,
        issues: ["launch_failed"],
      }),
    });
    expect(notSubmitted).toMatchObject({
      outcome: "not_submitted",
      exitCode: null,
      turnStarted: false,
      turnCompleted: false,
      issues: ["launch_failed"],
    });

    const rejected = translateCloudWorkspaceReceipt({
      provider: "codex-cloud",
      operation: "send",
      expectedLaunchId: LAUNCH_SEND,
      expectedConversationId: CODEX_CONV,
      receipt: codexResult({
        outcome: PROVIDER_REJECTED,
        turnStarted: false,
        exitCode: 1,
        issues: [],
      }),
    });
    expect(rejected).toMatchObject({
      outcome: "rejected",
      conversationId: CODEX_CONV,
      exitCode: 1,
      turnStarted: false,
      turnCompleted: false,
      issues: [],
    });
  });

  test("strips synthetic sensitive markers from normalized evidence across both providers", () => {
    const markers = {
      providerText: "SYNTH_PROVIDER_STDOUT_MARKER",
      privatePath: "/Users/synth-private/worktree/secret",
      providerUrl: "https://provider.invalid/private/transcript?token=synth",
      tailnetAddr: "100.64.250.99",
      briefText: "SYNTH_BRIEF_PAYLOAD_MARKER",
      rawMessage: "SYNTH_ARBITRARY_ERROR_MESSAGE",
    };

    const dirtyClaude = {
      ...claudeResult({
        launchId: LAUNCH_SEND,
        outcome: "accepted",
        url: markers.providerUrl,
        issues: [markers.rawMessage as unknown as ClaudeCloudResult["issues"][number]],
      }),
      directory: markers.privatePath,
      brief: markers.briefText,
      address: markers.tailnetAddr,
      stdout: markers.providerText,
    } as ClaudeCloudResult;

    const dirtyCodex = {
      ...codexResult({
        conversationId: markers.privatePath,
        providerTurnId: markers.providerUrl,
        issues: [markers.providerText as unknown as CodexWorkspaceTurnIssue],
        usage: {
          inputTokens: 10,
          outputTokens: 5,
          ...({ raw: markers.briefText } as Record<string, unknown>),
        },
      }),
      address: markers.tailnetAddr,
      message: markers.rawMessage,
    } as CodexWorkspaceTurnResult;

    const normalized = [
      translateCloudWorkspaceReceipt({
        provider: "claude-cloud",
        operation: "send",
        expectedLaunchId: LAUNCH_SEND,
        expectedConversationId: CLAUDE_SESSION,
        receipt: dirtyClaude,
      }),
      translateCloudWorkspaceReceipt({
        provider: "codex-cloud",
        operation: "send",
        expectedLaunchId: LAUNCH_SEND,
        expectedConversationId: CODEX_CONV,
        receipt: dirtyCodex,
      }),
    ];

    expect(normalized.map((entry) => entry.outcome)).toEqual(["uncertain", "uncertain"]);
    expect(normalized[0]?.issues).toContain("unknown_issue");
    expect(normalized[1]?.issues).toContain("invalid_conversation_id");
    expect(normalized[1]?.issues).toContain("invalid_turn_id");
    expect(normalized[1]?.issues).toContain("unknown_issue");

    const serialized = JSON.stringify(normalized);
    for (const marker of Object.values(markers)) {
      expect(serialized).not.toContain(marker);
    }
  });
});

describe("saved workspace identities and contradictory provider receipts", () => {
  test("rejects a Claude or arbitrary ID as a Codex conversation, even if the launch agrees", () => {
    for (const id of [CLAUDE_SESSION, "arbitrary-opaque-id"]) {
      const result = translateCloudWorkspaceReceipt({
        provider: "codex-cloud",
        operation: "start",
        expectedLaunchId: LAUNCH_SEND,
        receipt: codexResult({ conversationId: id }),
      });
      expect(result.outcome).toBe("uncertain");
      expect(result.issues).toContain("invalid_conversation_id");
      expect(result.conversationId).toBeUndefined();
      expect(result.providerTurnId).toBeUndefined();
      expect(result.turnStarted).toBe(false);
      expect(result.usage).toBeUndefined();
    }
  });

  test("a contradictory claim of no submission must not authorize a fresh start", () => {
    const results = [
      translateCloudWorkspaceReceipt({
        provider: "codex-cloud",
        operation: "start",
        expectedLaunchId: LAUNCH_SEND,
        receipt: codexResult({
          outcome: "not_submitted",
          issues: [STREAM_INTERRUPTED],
          turnStarted: false,
          exitCode: null,
          conversationId: undefined,
          providerTurnId: undefined,
          usage: undefined,
        }),
      }),
      translateCloudWorkspaceReceipt({
        provider: "claude-cloud",
        operation: "start",
        expectedLaunchId: LAUNCH_START,
        receipt: claudeResult({
          outcome: "not_submitted",
          issues: [STREAM_INTERRUPTED],
          exitCode: null,
          sessionId: undefined,
        }),
      }),
    ];
    for (const result of results) {
      expect(result.outcome).toBe("uncertain");
      expect(result.issues).toContain(STREAM_INTERRUPTED);
      expect(result.turnCompleted).toBe(false);
    }
  });

  test("a rejection after Codex already started cannot establish nonexecution", () => {
    const result = translateCloudWorkspaceReceipt({
      provider: "codex-cloud",
      operation: "send",
      expectedLaunchId: LAUNCH_SEND,
      expectedConversationId: CODEX_CONV,
      receipt: codexResult({ outcome: PROVIDER_REJECTED, turnStarted: true, exitCode: 1 }),
    });
    expect(result.outcome).toBe("uncertain");
    expect(result.turnStarted).toBe(true);
    expect(result.turnCompleted).toBe(false);
    expect(result.issues).toContain("invalid_sequence");
    expect(result.establishes).toEqual(NO_CAPABILITIES);
  });

  test("an explicit turn UUID survives without inventing one from the launch", () => {
    const turn = "39d94c9b-f3e2-4e47-8705-d10c84bc8967";
    const result = translateCloudWorkspaceReceipt({
      provider: "codex-cloud",
      operation: "send",
      expectedLaunchId: LAUNCH_SEND,
      expectedConversationId: CODEX_CONV,
      receipt: codexResult({ providerTurnId: turn }),
    });
    expect(result.outcome).toBe("turn_completed");
    expect(result.providerTurnId).toBe(turn);
    expect(TURN_FINGERPRINT in result).toBe(false);
  });

  // Opaque IDs previously passed through verbatim. Compare a fingerprint instead because
  // arbitrary provider text or a private address can have exactly the same syntax.
  test.each(["turn:observed.42", TURN_ID, "private-brief-marker", "100.64.250.99", "fd00::1"])(
    "correlates an explicit opaque turn without exposing %s",
    (turn) => {
      const result = translateCloudWorkspaceReceipt({
        provider: "codex-cloud",
        operation: "send",
        expectedLaunchId: LAUNCH_SEND,
        expectedConversationId: CODEX_CONV,
        receipt: codexResult({ providerTurnId: turn }),
      });
      expect(result.outcome).toBe("turn_completed");
      expect("providerTurnId" in result).toBe(false);
      expect(JSON.stringify(result)).not.toContain(turn);
      expect(result).toHaveProperty(
        TURN_FINGERPRINT,
        new Bun.CryptoHasher("sha256").update(turn).digest("hex")
      );
    }
  );
});
