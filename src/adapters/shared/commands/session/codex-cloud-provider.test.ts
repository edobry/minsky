import { describe, expect, test } from "bun:test";
import {
  translateCloudWorkspaceReceipt,
  type CloudWorkspaceConnectRequest,
  type CodexWorkspaceProvider,
} from "@minsky/domain/session/cloud/workspace-provider";
import type { CodexCommand, CodexProcess } from "./codex-cloud";
import {
  createCodexCloudProvider,
  type CodexCloudProviderDependencies,
} from "./codex-cloud-provider";

const conversationId = "11111111-1111-4111-8111-111111111111";
const directory = "/projects/cloud source";
const brief = "  --model other\nwork on this branch\n";
const start = { launchId: "attempt-one", directory, environmentId: "selected", brief };
const send = { launchId: "attempt-two", directory, conversationId, brief };
const identity = { type: "thread.started", thread_id: conversationId };
const started = { type: "turn.started", turn_id: "provider-1" };
const completed = {
  type: "turn.completed",
  turn_id: "provider-1",
  usage: { input_tokens: 3, output_tokens: 2 },
};

async function* events(...rows: object[]) {
  for (const row of rows) yield new TextEncoder().encode(`${JSON.stringify(row)}\n`);
}

function fixture(
  processFor: () => CodexProcess,
  overrides: Partial<CodexCloudProviderDependencies> = {}
) {
  let clock = 0;
  const launches: { command: CodexCommand; cwd: string }[] = [];
  const provider: CodexWorkspaceProvider = createCodexCloudProvider({
    spawn(command, cwd) {
      launches.push({ command, cwd });
      return processFor();
    },
    now: () => ++clock,
    verifyConnection: async () => {
      throw new Error("unexpected connection check");
    },
    ...overrides,
  });
  return { provider, launches };
}

describe("Codex cloud workspace provider", () => {
  test("records the conversation before exit and preserves the independent turn evidence", async () => {
    const notified = Promise.withResolvers<void>();
    const exit = Promise.withResolvers<number>();
    const observations: unknown[] = [];
    const { provider, launches } = fixture(
      () => ({ stdout: events(identity, started, completed), exited: exit.promise }),
      {
        onStarted(event) {
          observations.push(event);
          notified.resolve();
        },
      }
    );
    expect(provider.provider).toBe("codex-cloud");
    const pending = provider.start(start, async (event) => {
      await Promise.resolve();
      observations.push(event);
    });
    await notified.promise;
    expect(observations).toEqual([
      { launchId: start.launchId, conversationId },
      { launchId: start.launchId, startedAtMs: 2, providerTurnId: "provider-1" },
    ]);
    exit.resolve(0);
    const receipt = await pending;
    expect(launches).toEqual([
      {
        cwd: directory,
        command: {
          program: "codex",
          args: ["exec", "--cloud", "--env", "selected", "--json", "-"],
          stdin: brief,
        },
      },
    ]);
    expect(receipt).toEqual({
      launchId: start.launchId,
      outcome: "completed",
      conversationId,
      providerTurnId: "provider-1",
      turnStarted: true,
      requestedAtMs: 1,
      startedAtMs: 2,
      endedAtMs: 3,
      exitCode: 0,
      notificationFailed: false,
      usage: { inputTokens: 3, outputTokens: 2 },
      issues: [],
    });
    // The shared receipt distinguishes the provider's completed turn from workspace proof.
    expect(
      translateCloudWorkspaceReceipt({
        provider: provider.provider,
        operation: "start",
        expectedLaunchId: start.launchId,
        receipt,
      })
    ).toMatchObject({
      outcome: "turn_completed",
      conversationId,
      launchId: start.launchId,
      establishes: { checkoutVerified: false, databaseLogin: false, pushed: false },
    });
  });

  test("resumes the saved conversation with a fresh directory and attempt", async () => {
    const { provider, launches } = fixture(() => ({
      stdout: events(identity, started, completed),
      exited: Promise.resolve(0),
    }));
    await provider.start(start, () => {});
    const cwd = "/another checkout";
    const receipt = await provider.send({ ...send, directory: cwd });
    expect(launches).toHaveLength(2);
    expect(launches[1]).toEqual({
      cwd,
      command: {
        program: "codex",
        args: ["exec", "--cloud", "--json", "resume", conversationId, "-"],
        stdin: brief,
      },
    });
    expect(receipt).toMatchObject({
      launchId: send.launchId,
      outcome: "completed",
      conversationId,
      providerTurnId: "provider-1",
    });
  });

  test("keeps a notification failure even if the command succeeded", async () => {
    const { provider, launches } = fixture(() => ({
      stdout: events(identity, started, completed),
      exited: Promise.resolve(0),
    }));
    const result = await provider.start(start, async () => {
      throw new Error("private observer diagnostic");
    });
    expect(result).toMatchObject({
      conversationId,
      notificationFailed: true,
      outcome: "completed",
    });
    expect(JSON.stringify(result)).not.toContain("private observer diagnostic");
    expect(launches).toHaveLength(1);
  });

  test("never resubmits mismatched, incomplete, rejected or failed requests", async () => {
    const other = "22222222-2222-4222-8222-222222222222";
    const processes = [
      {
        stdout: events({ ...identity, thread_id: other }, started, completed),
        exited: Promise.resolve(0),
      },
      { stdout: events(identity), exited: Promise.resolve(0) },
      {
        // The existing reader distinguishes a provider failure from a malformed event.
        stdout: events(identity, started, { type: "turn.failed", error: { message: "rejected" } }),
        exited: Promise.resolve(1),
      },
    ];
    const { provider, launches } = fixture(() => {
      const child = processes.shift();
      if (!child) throw new Error("private process diagnostic");
      return child;
    });
    const mismatch = await provider.send(send);
    expect(mismatch.outcome).toBe("interrupted_unconfirmed");
    expect(mismatch.issues).toContain("thread_mismatch");
    expect(mismatch.conversationId).not.toBe(other);
    expect(await provider.send({ ...send, launchId: "partial" })).toMatchObject({
      outcome: "interrupted_unconfirmed",
      turnStarted: false,
      exitCode: 0,
    });
    expect(await provider.send({ ...send, launchId: "failed" })).toMatchObject({
      outcome: "provider_rejected",
      exitCode: 1,
    });
    expect(await provider.send({ ...send, launchId: "spawn" })).toMatchObject({
      outcome: "not_submitted",
      issues: ["launch_failed"],
    });
    expect(launches).toHaveLength(4);
  });

  test("invalid input has no process, connection or callback effect", async () => {
    let calls = 0;
    const { provider, launches } = fixture(
      () => {
        throw new Error("unexpected process");
      },
      {
        async verifyConnection() {
          calls++;
          return { status: "connected", alreadyConnected: true };
        },
      }
    );
    for (const request of [
      { ...start, directory: "relative" },
      { ...start, directory: "/bad\0dir" },
      { ...start, environmentId: null },
      { ...start, environmentId: "--json" },
      { ...start, launchId: " " },
      { ...start, brief: " " },
    ]) {
      const result = await provider.start(request, () => {
        calls++;
      });
      expect(result).toMatchObject({ outcome: "not_submitted", issues: ["invalid_input"] });
    }
    for (const request of [
      { ...send, directory: "." },
      { ...send, conversationId: "bad" },
    ]) {
      expect(await provider.send(request)).toMatchObject({
        outcome: "not_submitted",
        issues: ["invalid_input"],
      });
      expect((await provider.connect(request)).status).toBe("failed");
    }
    expect(calls).toBe(0);
    expect(launches).toEqual([]);
  });

  test("each assignment checks the current machine without sending a brief", async () => {
    const checks: CloudWorkspaceConnectRequest[] = [];
    const { provider, launches } = fixture(
      () => {
        throw new Error("unexpected launch");
      },
      {
        async verifyConnection(request) {
          checks.push(request);
          if (checks.length === 1) return { status: "connected", alreadyConnected: true };
          if (checks.length === 2) {
            return { status: "failed", failedStep: "join", message: "private check detail" };
          }
          throw new Error("private check failure");
        },
      }
    );
    expect(await provider.connect(send)).toEqual({ status: "connected", alreadyConnected: true });
    const failed = await provider.connect(send);
    expect(failed).toMatchObject({ status: "failed", failedStep: "join" });
    const lost = await provider.connect(send);
    expect(lost).toMatchObject({ status: "failed", failedStep: "network" });
    expect(JSON.stringify([failed, lost])).not.toContain("private check");
    expect(checks).toEqual(Array.from({ length: 3 }, () => ({ directory, conversationId })));
    expect(launches).toEqual([]);
  });
});
