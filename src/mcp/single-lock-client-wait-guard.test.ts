import { describe, expect, test } from "bun:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import {
  isSingleLockMcpClient,
  offloadBlockingWaitForSingleLockClient,
} from "./single-lock-client-wait-guard";
import { createTestServer } from "./test-support/create-test-server";

describe("isSingleLockMcpClient", () => {
  test("matches Cursor and Grok by clientInfo.name or agentId", () => {
    expect(isSingleLockMcpClient("Cursor")).toBe(true);
    expect(isSingleLockMcpClient("cursor")).toBe(true);
    expect(isSingleLockMcpClient("grok")).toBe(true);
    expect(isSingleLockMcpClient("unknown-client", "com.cursor.cursor:proc:3e1fa3cc")).toBe(true);
    expect(isSingleLockMcpClient("unknown-client", "com.spacex.grok:conv:abc-123")).toBe(true);
  });

  test("does not match Claude Code, Codex, or unknown clients", () => {
    expect(isSingleLockMcpClient("claude-code", "com.anthropic.claude-code:conv:1")).toBe(false);
    expect(isSingleLockMcpClient("codex-mcp-client", "com.openai.codex:conv:1")).toBe(false);
    expect(isSingleLockMcpClient("antigravity")).toBe(false);
    expect(isSingleLockMcpClient(undefined, null)).toBe(false);
  });
});

describe("offloadBlockingWaitForSingleLockClient", () => {
  test("offloads session.pr.drive with all supplied flags safely quoted", () => {
    const result = offloadBlockingWaitForSingleLockClient({
      toolName: "session.pr.drive",
      args: {
        task: "mt#7283",
        reviewer: "minsky-reviewer[bot]",
        since: "2027-01-02T05:00:00Z",
        reviewTimeoutSeconds: 900,
        checksTimeoutSeconds: 600,
        skipChecks: true,
        fullBody: true,
        json: true,
      },
      clientName: "Cursor",
    });

    expect(result).toBeDefined();
    expect(result?.success).toBe(false);
    expect(result?.offloadedToShell).toBe(true);
    expect(result?.reason).toBe("single_lock_mcp_client");
    expect(result?.tool).toBe("session.pr.drive");
    expect(result?.waitCommand).toBe(
      "minsky session pr drive --task 'mt#7283' --reviewer 'minsky-reviewer[bot]' " +
        "--since '2027-01-02T05:00:00Z' --review-timeout-seconds 900 " +
        "--checks-timeout-seconds 600 --skip-checks --full-body --json"
    );
    expect(result?.message).toContain("Shell");
    expect(result?.message).toContain(result?.waitCommand ?? "");
  });

  test("offloads session.pr.drive postMerge mode with services and deploy flags", () => {
    const result = offloadBlockingWaitForSingleLockClient({
      toolName: "session.pr.drive",
      args: {
        sessionId: "ws#12",
        postMerge: true,
        services: ["minsky-mcp", "reviewer"],
        deployTimeoutSeconds: 540,
        deployIntervalSeconds: 15,
        mergedAt: "2027-01-02T06:00:00Z",
      },
      clientName: "Cursor",
    });

    expect(result?.waitCommand).toBe(
      "minsky session pr drive --session-id 'ws#12' --post-merge " +
        "--services 'minsky-mcp,reviewer' --deploy-timeout-seconds 540 " +
        "--deploy-interval-seconds 15 --merged-at '2027-01-02T06:00:00Z'"
    );
  });

  test("offloads session.pr.wait-for-review with expectedHeadSha and timeout", () => {
    const result = offloadBlockingWaitForSingleLockClient({
      toolName: "session.pr.wait-for-review",
      args: {
        task: "mt#7283",
        timeoutSeconds: 1200,
        intervalSeconds: 30,
        reviewer: "minsky-reviewer[bot]",
        expectedHeadSha: "abcdef1",
      },
      agentId: "com.spacex.grok:conv:1234",
    });

    expect(result?.waitCommand).toBe(
      "minsky session pr wait-for-review --task 'mt#7283' --timeout-seconds 1200 " +
        "--interval-seconds 30 --reviewer 'minsky-reviewer[bot]' --expected-head-sha 'abcdef1'"
    );
  });

  test("offloads session.pr.checks only when wait is true", () => {
    expect(
      offloadBlockingWaitForSingleLockClient({
        toolName: "session.pr.checks",
        args: { task: "mt#7283" },
        clientName: "Cursor",
      })
    ).toBeUndefined();

    expect(
      offloadBlockingWaitForSingleLockClient({
        toolName: "session.pr.checks",
        args: { task: "mt#7283", wait: false },
        clientName: "Cursor",
      })
    ).toBeUndefined();

    const waiting = offloadBlockingWaitForSingleLockClient({
      toolName: "session.pr.checks",
      args: { task: "mt#7283", wait: true, timeoutSeconds: 600, intervalSeconds: 30 },
      clientName: "Cursor",
    });
    expect(waiting?.waitCommand).toBe(
      "minsky session pr checks --wait --task 'mt#7283' --timeout-seconds 600 --interval-seconds 30"
    );
  });

  test("offloads deployment.wait-for-latest with service and commit bounds", () => {
    const result = offloadBlockingWaitForSingleLockClient({
      toolName: "deployment.wait-for-latest",
      args: {
        service: "minsky-mcp",
        timeoutSeconds: 540,
        pollIntervalSeconds: 10,
        notBefore: "2027-01-02T06:00:00Z",
        expectCommitSha: "deadbeef",
      },
      clientName: "Cursor",
    });

    expect(result?.waitCommand).toBe(
      "minsky deployment wait-for-latest --service 'minsky-mcp' --timeout-seconds 540 " +
        "--poll-interval-seconds 10 --not-before '2027-01-02T06:00:00Z' " +
        "--expect-commit-sha 'deadbeef'"
    );
  });

  test("escapes single quotes in shell arguments safely", () => {
    const result = offloadBlockingWaitForSingleLockClient({
      toolName: "session.pr.drive",
      args: { task: "mt#1'; echo pwned" },
      clientName: "Cursor",
    });

    expect(result?.waitCommand).toBe("minsky session pr drive --task 'mt#1'\\''; echo pwned'");
  });

  test("passes through non-wait tools and non-Cursor/Grok clients", () => {
    expect(
      offloadBlockingWaitForSingleLockClient({
        toolName: "session.exec",
        args: { task: "mt#7283", command: "bun test" },
        clientName: "Cursor",
      })
    ).toBeUndefined();

    expect(
      offloadBlockingWaitForSingleLockClient({
        toolName: "session.pr.drive",
        args: { task: "mt#7283" },
        clientName: "claude-code",
        agentId: "com.anthropic.claude-code:conv:1",
      })
    ).toBeUndefined();
  });
});

describe("MinskyMCPServer single-lock wait offload integration", () => {
  async function callWaitToolAs(clientName: string) {
    let handlerCalls = 0;
    const mcpServer = createTestServer({
      projectContext: { repositoryPath: "/mock/test-repo" },
    });
    mcpServer.addTool({
      name: "session.pr.drive",
      description: "drive",
      inputSchema: { type: "object", properties: {}, additionalProperties: true },
      handler: async () => {
        handlerCalls += 1;
        return { state: "READY_TO_MERGE" };
      },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connectTransport(serverTransport);
    const client = new Client({ name: clientName, version: "1.0.0" });
    await client.connect(clientTransport);
    try {
      const response = await client.callTool({
        name: "session_pr_drive",
        arguments: { task: "mt#7283" },
      });
      const content = response.content as Array<{ type: string; text?: string }>;
      return {
        handlerCalls,
        payload: JSON.parse(content[0]?.text ?? "{}") as Record<string, unknown>,
      };
    } finally {
      await client.close();
      await mcpServer.close();
    }
  }

  test("Cursor/Grok client receives waitCommand immediately without running the blocking handler", async () => {
    const { handlerCalls, payload } = await callWaitToolAs("Cursor");
    expect(handlerCalls).toBe(0);
    expect(payload["offloadedToShell"]).toBe(true);
    expect(payload["waitCommand"]).toBe("minsky session pr drive --task 'mt#7283'");
  });

  test("Claude Code client runs the handler normally", async () => {
    const { handlerCalls, payload } = await callWaitToolAs("claude-code");
    expect(handlerCalls).toBe(1);
    expect(payload["state"]).toBe("READY_TO_MERGE");
  });
});
