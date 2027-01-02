import "reflect-metadata";
import { describe, expect, test } from "bun:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import manifest from "../generated/completion-manifest.json";
import { sharedCommandRegistry } from "../adapters/shared/command-registry";
import { registerAllSharedCommands } from "../adapters/shared/commands/index";
import {
  isSingleLockMcpClient,
  offloadBlockingWaitForSingleLockClient,
  SINGLE_LOCK_OFFLOADED_TOOLS,
} from "./single-lock-client-wait-guard";
import { createTestServer } from "./test-support/create-test-server";

const ASKS_WAIT_TOOL = "asks.wait-for-response";
const WAITER_ID = "11111111-1111-4111-8111-111111111111";
const CLAUDE_AGENT_ID = "com.anthropic.claude-code:conv:1";

interface ManifestOption {
  flags?: string[];
  takesValue?: boolean | null;
}

interface ManifestNode {
  name: string;
  commandId?: string;
  subcommands?: ManifestNode[];
  options?: ManifestOption[];
}

function findManifestCommand(
  root: ManifestNode,
  commandId: string
): {
  path: string[];
  options: Set<string>;
} | null {
  const queue: Array<{ node: ManifestNode; path: string[] }> = [{ node: root, path: [] }];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) continue;
    if (current.node.commandId === commandId) {
      const options = new Set<string>();
      for (const opt of current.node.options ?? []) {
        for (const flag of opt.flags ?? []) options.add(flag);
      }
      return { path: current.path, options };
    }
    for (const sub of current.node.subcommands ?? []) {
      queue.push({ node: sub, path: [...current.path, sub.name] });
    }
  }
  return null;
}

function extractLongFlags(command: string): string[] {
  const beforeDoubleDash = command.split(" -- ")[0] ?? command;
  return beforeDoubleDash.match(/--[a-z][a-z0-9-]*/g) ?? [];
}

describe("isSingleLockMcpClient", () => {
  test("matches Cursor and Grok by clientInfo.name or agentId", () => {
    expect(isSingleLockMcpClient("Cursor")).toBe(true);
    expect(isSingleLockMcpClient("cursor")).toBe(true);
    expect(isSingleLockMcpClient("grok")).toBe(true);
    expect(isSingleLockMcpClient("unknown-client", "com.cursor.cursor:proc:3e1fa3cc")).toBe(true);
    expect(isSingleLockMcpClient("unknown-client", "com.spacex.grok:conv:abc-123")).toBe(true);
  });

  test("does not match Claude Code, Codex, or unknown clients", () => {
    expect(isSingleLockMcpClient("claude-code", CLAUDE_AGENT_ID)).toBe(false);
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

  test("offloads heavy dev tools: session.update, validate.lint, validate.typecheck, session.exec, session.commit, session.start, session.pr.create", () => {
    const update = offloadBlockingWaitForSingleLockClient({
      toolName: "session.update",
      args: {
        sessionId: "ws#10",
        task: "mt#7289",
        branch: "main",
        noStash: true,
        noPush: true,
        force: true,
        skipConflictCheck: true,
        autoResolveDeleteConflicts: true,
        dryRun: true,
        skipIfAlreadyMerged: true,
        json: true,
      },
      clientName: "Cursor",
    });
    expect(update?.waitCommand).toBe(
      "minsky session update --task 'mt#7289' --branch 'main' --no-stash --no-push --force " +
        "--skip-conflict-check --auto-resolve-delete-conflicts --dry-run " +
        "--skip-if-already-merged --json -- 'ws#10'"
    );

    const lint = offloadBlockingWaitForSingleLockClient({
      toolName: "validate.lint",
      args: { task: "mt#7289", workspace: "packages/domain" },
      clientName: "Cursor",
    });
    expect(lint?.waitCommand).toBe(
      "minsky tools validate lint --task 'mt#7289' --workspace 'packages/domain'"
    );

    const typecheck = offloadBlockingWaitForSingleLockClient({
      toolName: "validate.typecheck",
      args: { sessionId: "ws#10" },
      agentId: "com.spacex.grok:conv:1234",
    });
    expect(typecheck?.waitCommand).toBe("minsky tools validate typecheck --session-id 'ws#10'");

    const exec = offloadBlockingWaitForSingleLockClient({
      toolName: "session.exec",
      args: { task: "mt#7289", command: "bun test packages/domain/src/watch/", timeout: 60000 },
      clientName: "Cursor",
    });
    expect(exec?.waitCommand).toBe(
      "minsky session exec --task 'mt#7289' --timeout 60000 -- 'bun test packages/domain/src/watch/'"
    );

    const commit = offloadBlockingWaitForSingleLockClient({
      toolName: "session.commit",
      args: {
        sessionId: "ws#10",
        all: true,
        message: "fix(mt#7289): offload slow tools",
        commitTimeoutMs: 60000,
        pushTimeoutMs: 60000,
      },
      clientName: "Cursor",
    });
    expect(commit?.waitCommand).toBe(
      "minsky session commit --session-id 'ws#10' --all --commit-timeout-ms 60000 " +
        "--push-timeout-ms 60000 -- 'fix(mt#7289): offload slow tools'"
    );

    const start = offloadBlockingWaitForSingleLockClient({
      toolName: "session.start",
      args: { task: "mt#7289", skipInstall: true, recover: true, json: true },
      clientName: "Cursor",
    });
    expect(start?.waitCommand).toBe(
      "minsky session start --task 'mt#7289' --skip-install --recover --json"
    );

    const prCreate = offloadBlockingWaitForSingleLockClient({
      toolName: "session.pr.create",
      args: {
        task: "mt#7289",
        title: "Offload slow tools",
        type: "feat",
        body: "Line 1\nLine 2",
        draft: false,
      },
      clientName: "Cursor",
    });
    expect(prCreate?.waitCommand).toBe(
      "minsky session pr create --title 'Offload slow tools' --type 'feat' " +
        "--body 'Line 1\nLine 2' --task 'mt#7289'"
    );
  });

  test("offloads non-claim asks.wait-for-response and guards blocking asks.create while passing claim and non-blocking through", () => {
    const wait = offloadBlockingWaitForSingleLockClient({
      toolName: ASKS_WAIT_TOOL,
      args: {
        id: "ask#42",
        waiterId: WAITER_ID,
        timeoutSeconds: 600,
        intervalSeconds: 15,
      },
      clientName: "Cursor",
    });
    expect(wait?.waitCommand).toBe(
      `minsky tools asks wait-for-response --waiter-id '${WAITER_ID}' ` +
        "--timeout-seconds 600 --interval-seconds 15 -- 'ask#42'"
    );

    expect(
      offloadBlockingWaitForSingleLockClient({
        toolName: ASKS_WAIT_TOOL,
        args: { id: "ask#42", waiterId: WAITER_ID, claim: true },
        clientName: "Cursor",
      })
    ).toBeUndefined();

    expect(
      offloadBlockingWaitForSingleLockClient({
        toolName: "asks.create",
        args: { title: "Question", blocking: false },
        clientName: "Cursor",
      })
    ).toBeUndefined();

    const blockingCreate = offloadBlockingWaitForSingleLockClient({
      toolName: "asks.create",
      args: {
        title: "Question",
        blocking: true,
        waiterId: WAITER_ID,
      },
      clientName: "Cursor",
    });
    expect(blockingCreate?.offloadedToShell).toBe(true);
    expect(blockingCreate?.message).toContain("blocking: false");
    expect(blockingCreate?.waitCommand).toContain("minsky tools asks wait-for-response");
  });

  test("escapes single quotes in shell arguments safely", () => {
    const result = offloadBlockingWaitForSingleLockClient({
      toolName: "session.pr.drive",
      args: { task: "mt#1'; echo pwned" },
      clientName: "Cursor",
    });

    expect(result?.waitCommand).toBe("minsky session pr drive --task 'mt#1'\\''; echo pwned'");
  });

  test("passes through fast read tools and non-Cursor/Grok clients", () => {
    // Updating expectation (mt#7289): session.exec is now offloaded for Cursor/Grok because it
    // held _callToolLock for up to 30s; fast read tools like tasks.get remain on MCP.
    expect(
      offloadBlockingWaitForSingleLockClient({
        toolName: "tasks.get",
        args: { taskId: "mt#7289" },
        clientName: "Cursor",
      })
    ).toBeUndefined();

    expect(
      offloadBlockingWaitForSingleLockClient({
        toolName: "session.exec",
        args: { task: "mt#7289", command: "bun test" },
        clientName: "claude-code",
        agentId: CLAUDE_AGENT_ID,
      })
    ).toBeUndefined();

    expect(
      offloadBlockingWaitForSingleLockClient({
        toolName: "session.pr.drive",
        args: { task: "mt#7283" },
        clientName: "claude-code",
        agentId: CLAUDE_AGENT_ID,
      })
    ).toBeUndefined();
  });
});

describe("single-lock offload manifest & registry contract", () => {
  const SAMPLE_ARGS: Record<string, Record<string, unknown>> = {
    "session.pr.drive": {
      sessionId: "ws#1",
      task: "mt#1",
      repo: "/repo",
      postMerge: true,
      reviewer: "bot",
      since: "2027-01-01T00:00:00Z",
      reviewTimeoutSeconds: 600,
      reviewIntervalSeconds: 15,
      checksTimeoutSeconds: 600,
      checksIntervalSeconds: 15,
      skipChecks: true,
      services: ["minsky-mcp"],
      deployTimeoutSeconds: 600,
      deployIntervalSeconds: 15,
      mergedAt: "2027-01-01T00:00:00Z",
      fullBody: true,
      json: true,
    },
    "session.pr.wait-for-review": {
      sessionId: "ws#1",
      task: "mt#1",
      repo: "/repo",
      timeoutSeconds: 600,
      intervalSeconds: 15,
      reviewer: "bot",
      since: "2027-01-01T00:00:00Z",
      expectedHeadSha: "abc",
      fullBody: true,
      json: true,
    },
    "session.pr.checks": {
      sessionId: "ws#1",
      task: "mt#1",
      repo: "/repo",
      wait: true,
      timeoutSeconds: 600,
      intervalSeconds: 15,
      fullBody: true,
      json: true,
    },
    "deployment.wait-for-latest": {
      service: "minsky-mcp",
      timeoutSeconds: 600,
      pollIntervalSeconds: 15,
      notBefore: "2027-01-01T00:00:00Z",
      expectCommitSha: "abc",
    },
    "session.update": {
      sessionId: "ws#1",
      task: "mt#1",
      repo: "/repo",
      branch: "main",
      noStash: true,
      noPush: true,
      force: true,
      json: true,
      skipConflictCheck: true,
      autoResolveDeleteConflicts: true,
      dryRun: true,
      skipIfAlreadyMerged: true,
    },
    "validate.lint": { workspace: "packages/domain", task: "mt#1", sessionId: "ws#1" },
    "validate.typecheck": { workspace: "packages/domain", task: "mt#1", sessionId: "ws#1" },
    "session.exec": {
      sessionId: "ws#1",
      task: "mt#1",
      repo: "/repo",
      timeout: 60000,
      command: "ls",
    },
    "session.commit": {
      sessionId: "ws#1",
      task: "mt#1",
      json: true,
      all: true,
      amend: true,
      noStage: true,
      oneline: true,
      noFiles: true,
      commitTimeoutMs: 60000,
      pushTimeoutMs: 60000,
      overrideReason: "ok",
      message: "feat(mt#1): test",
    },
    "session.start": {
      sessionId: "ws#1",
      task: "mt#1",
      description: "desc",
      branch: "main",
      repo: "/repo",
      json: true,
      quiet: true,
      noStatusUpdate: true,
      skipInstall: true,
      packageManager: "bun",
      recover: true,
    },
    "session.pr.create": {
      title: "Test PR",
      type: "feat",
      body: "Body",
      bodyPath: "/tmp/body.md",
      sessionId: "ws#1",
      task: "mt#1",
      repo: "/repo",
      noStatusUpdate: true,
      debug: true,
      autoResolveDeleteConflicts: true,
      skipConflictCheck: true,
      draft: true,
      draftReason: "wip",
      pushTimeoutMs: 60000,
    },
    [ASKS_WAIT_TOOL]: {
      id: "ask#1",
      waiterId: WAITER_ID,
      timeoutSeconds: 600,
      intervalSeconds: 15,
    },
  };

  test("every generated CLI command path and flag exists in completion-manifest.json", () => {
    const root = manifest as unknown as ManifestNode;
    for (const [toolName, args] of Object.entries(SAMPLE_ARGS)) {
      const result = offloadBlockingWaitForSingleLockClient({
        toolName,
        args,
        clientName: "Cursor",
      });
      expect(result, `expected offload for ${toolName}`).toBeDefined();
      const entry = findManifestCommand(root, toolName);
      expect(entry, `${toolName} missing from completion-manifest.json`).not.toBeNull();
      const expectedPrefix = `minsky ${entry?.path.join(" ") ?? ""}`;
      expect(result?.waitCommand.startsWith(expectedPrefix)).toBe(true);
      for (const flag of extractLongFlags(result?.waitCommand ?? "")) {
        expect(entry?.options.has(flag), `${toolName} emitted unknown CLI flag ${flag}`).toBe(true);
      }
    }
  });

  test("every MCP-exposed command declaring a wait/timeout/blocking parameter is guarded or explicitly allowlisted", async () => {
    const before = sharedCommandRegistry.getAllCommands();
    sharedCommandRegistry.clear();
    try {
      await registerAllSharedCommands();
      for (const command of before) {
        if (!sharedCommandRegistry.getCommand(command.id)) {
          sharedCommandRegistry.registerCommand(command);
        }
      }
      const SHORT_BOUND_ALLOWLIST: ReadonlyMap<string, string> = new Map([
        [
          "git.push",
          "Single git push network operation; agents normally push via session.commit (already offloaded).",
        ],
        [
          "ai.complete",
          "Single LLM completion request with a short timeoutMs bound, not a polling wait loop.",
        ],
      ]);
      const WAIT_PARAM = /(timeout(seconds|ms)?$|^blocking$|^wait$)/i;
      const unguarded: string[] = [];

      for (const cmd of sharedCommandRegistry.getAllCommands()) {
        const waitParams = Object.entries(cmd.parameters ?? {})
          .filter(([, def]) => !def.mcpHidden)
          .map(([name]) => name)
          .filter((name) => WAIT_PARAM.test(name));
        if (waitParams.length === 0) continue;
        if (SINGLE_LOCK_OFFLOADED_TOOLS.has(cmd.id)) continue;
        const reason = SHORT_BOUND_ALLOWLIST.get(cmd.id);
        if (!reason || reason.trim().length === 0) {
          unguarded.push(`${cmd.id} (${waitParams.join(", ")})`);
        }
      }

      expect(unguarded).toEqual([]);
    } finally {
      sharedCommandRegistry.clear();
      for (const command of before) {
        sharedCommandRegistry.registerCommand(command);
      }
    }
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
