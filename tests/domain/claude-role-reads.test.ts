import { beforeAll, describe, expect, test } from "bun:test";
import { createMockFs } from "../../packages/domain/src/interfaces/mock-fs";
import { join } from "node:path";
import { z } from "zod";
import reviewerAgent from "../../.minsky/agents/reviewer/agent";
import auditorAgent from "../../.minsky/agents/auditor/agent";
import type { MinskyCompileFsDeps } from "../../packages/domain/src/compile/types";
import {
  buildAgentMd,
  makeClaudeAgentsTarget,
} from "../../packages/domain/src/compile/targets/claude-agents";
import { codexUnsupportedReason } from "../../packages/domain/src/compile/targets/codex-agents";
import { parseFrontMatter } from "../../packages/domain/src/text/front-matter";
import type { AgentDefinition } from "../../packages/domain/src/definitions/types";
import { findUnprovisionedTools, parseMcpServer } from "../../scripts/lib/agent-tool-provisioning";
import { toClaudeDesktopName } from "../../src/mcp/tool-name";
import { sharedCommandRegistry } from "../../src/adapters/shared/command-registry";

const ROOT = "/workspace";

const TOOL_SESSION_READ_FILE = "mcp__minsky__session_read_file";
const TOOL_SESSION_LIST_DIR = "mcp__minsky__session_list_directory";
const TOOL_RULES_GET = "mcp__minsky__rules_get";
const TOOL_RULES_LIST = "mcp__minsky__rules_list";
const TOOL_MEMORY_SEARCH = "mcp__minsky__memory_search";
const TOOL_MEMORY_GET = "mcp__minsky__memory_get";
const TOOL_TASKS_SPEC_GET = "mcp__minsky__tasks_spec_get";
const TOOL_REVIEW_SUBMIT = "mcp__minsky__session_pr_review_submit";
const TOOL_DISCOVERY_TOOL = "ToolSearch";

const REQUIRED_MINSKY_READ_TOOLS = [
  TOOL_SESSION_READ_FILE,
  TOOL_SESSION_LIST_DIR,
  TOOL_RULES_GET,
  TOOL_RULES_LIST,
  TOOL_MEMORY_SEARCH,
  TOOL_MEMORY_GET,
  TOOL_TASKS_SPEC_GET,
] as const;

const REQUIRED_SHARED_TOOLS = [...REQUIRED_MINSKY_READ_TOOLS, TOOL_DISCOVERY_TOOL] as const;

const GIT_READ_SUBSTITUTES = [
  "mcp__minsky__git_log",
  "mcp__minsky__git_diff",
  "mcp__minsky__git_status",
  "mcp__minsky__git_blame",
] as const;

// Independent snapshots of the pre-mt#6964 allowlists so regressions cannot hide
// behind self-referential assertions against the mutated modules.
const REVIEWER_PRIOR_TOOLS = [
  "Read",
  "Glob",
  "Grep",
  "Bash",
  ...GIT_READ_SUBSTITUTES,
  "mcp__minsky__session_pr_review_context",
  TOOL_REVIEW_SUBMIT,
  TOOL_TASKS_SPEC_GET,
  "mcp__github__get_file_contents",
] as const;

const AUDITOR_PRIOR_TOOLS = [
  "Read",
  "Glob",
  "Grep",
  "Bash",
  ...GIT_READ_SUBSTITUTES,
  "mcp__minsky__tasks_get",
  TOOL_TASKS_SPEC_GET,
  "mcp__github__get_file_contents",
] as const;

const SHARED_DISALLOWED_MUTATION_TOOLS = [
  "Write",
  "Edit",
  "mcp__minsky__session_write_file",
  "mcp__minsky__session_edit_file",
  "mcp__minsky__session_exec",
  "mcp__minsky__session_pr_merge",
  "mcp__minsky__tasks_dispatch",
  "mcp__minsky__memory_create",
  "Agent",
  "mcp__minsky__session_search_replace",
  "mcp__minsky__session_delete_file",
  "mcp__minsky__session_commit",
  "mcp__minsky__session_pr_approve",
  "mcp__minsky__tasks_create",
  "mcp__minsky__tasks_edit",
  "mcp__minsky__tasks_status_set",
  "mcp__minsky__memory_update",
  "mcp__minsky__memory_delete",
  "mcp__minsky__rules_create",
  "mcp__minsky__rules_update",
] as const;

const PROVISIONED_SERVERS = ["minsky", "github"] as const;
const UNTRACKED_NOTE_PATH = "drafts/untracked-note.md";
const SYNTHETIC_MEMORY_ID = "mem#99999";
const SYNTHETIC_RULE_NAME = "synthetic-rule";

const roles: Array<{
  roleName: "reviewer" | "auditor";
  agent: AgentDefinition;
  priorTools: readonly string[];
}> = [
  { roleName: "reviewer", agent: reviewerAgent, priorTools: REVIEWER_PRIOR_TOOLS },
  { roleName: "auditor", agent: auditorAgent, priorTools: AUDITOR_PRIOR_TOOLS },
];

// tasks_spec_get was already present. Deduplicate the independent expectation,
// never the actual list, so repeating an existing permission also fails.
function changedTools(tools: readonly string[], prior: readonly string[]): string[] {
  const expected = new Set([...prior, ...REQUIRED_SHARED_TOOLS]);
  const extra = tools.filter((tool) => !expected.delete(tool));
  return [...expected, ...extra];
}

function parseCompiledTools(markdown: string, source: string): string[] {
  const rawTools = parseFrontMatter(markdown, source).data["tools"];
  if (typeof rawTools !== "string") return [];
  return rawTools
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function extractMinskyMethod(toolName: string): string | null {
  return /^mcp__minsky__(.+)$/.exec(toolName)?.[1] ?? null;
}

const inventory = z.object({
  keys: z.array(z.string()),
  local: z.array(z.object({ name: z.string() })),
});
let serverMinskyTools: Set<string>;
let visibleWorkspaceTools: Set<string>;
let priorCommands: ReturnType<typeof sharedCommandRegistry.getAllCommands>;

beforeAll(async () => {
  priorCommands = sharedCommandRegistry.getAllCommands();
  // Registration and tool naming change global state. Only the inventory child
  // boots the real server. It lists the workspace tools without invoking them.
  const fixture = join(import.meta.dir, "../../src/mcp/test-support/workspace-rename-proof.ts");
  const child = Bun.spawn([process.execPath, fixture], {
    env: { NODE_ENV: "test" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
    timeout: 10_000,
  });
  const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  expect(code).toBe(0);
  const report = inventory.parse(JSON.parse(stdout));
  serverMinskyTools = new Set(report.keys);
  visibleWorkspaceTools = new Set(report.local.map(({ name }) => toClaudeDesktopName(name)));
});

describe("Claude reviewer and auditor canonical role declarations (mt#6964)", () => {
  test.each(roles)(
    "$roleName declares all seven Minsky reads plus ToolSearch exactly once while preserving prior tools",
    ({ agent, priorTools }) => {
      expect(changedTools(agent.tools ?? [], priorTools)).toEqual([]);
    }
  );

  test("listing project tools leaves the parent command registry untouched", () => {
    const current = sharedCommandRegistry.getAllCommands();
    expect(current.length).toBe(priorCommands.length);
    for (const [index, command] of priorCommands.entries()) {
      expect(current[index] === command).toBe(true);
    }
  });

  test("every declared mcp__minsky__ tool exists by exact name in the driven Minsky MCP server", () => {
    for (const { agent } of roles) {
      const minskyMethods = (agent.tools ?? [])
        .map(extractMinskyMethod)
        .filter((name): name is string => name !== null);
      expect(minskyMethods.length).toBeGreaterThan(0);
      for (const method of minskyMethods) {
        expect(serverMinskyTools.has(method)).toBe(true);
        if (method.startsWith("session_")) expect(visibleWorkspaceTools.has(method)).toBe(true);
      }
    }

    const declarations = roles.map(({ roleName, agent }) => ({
      agent: roleName,
      tools: agent.tools ?? [],
    }));
    expect(findUnprovisionedTools(declarations, PROVISIONED_SERVERS)).toEqual([]);
  });
});

describe("compiled .claude/agents outputs and Codex omission (mt#6964)", () => {
  test.each(roles)(
    "$roleName compiles from a fresh checkout and keeps Codex omission",
    async ({ roleName, agent, priorTools }) => {
      const compiledPath = join(ROOT, ".claude/agents", `${roleName}.md`);
      const sourcePath = join(ROOT, ".minsky/agents", roleName, "agent.ts");
      const fs = createMockFs({ [sourcePath]: "// The real definition is imported above." });
      expect(fs.files.has(compiledPath)).toBe(false);
      const target = makeClaudeAgentsTarget(async (path) => {
        if (path !== sourcePath) throw new Error(`Unexpected agent source: ${path}`);
        return { default: agent };
      });
      const result = await target.compile({}, ROOT, fs as unknown as MinskyCompileFsDeps);
      expect(result.definitionsIncluded).toEqual([roleName]);
      expect(result.definitionsSkipped).toEqual([]);
      expect(result.filesWritten).toEqual([compiledPath]);
      const compiled = buildAgentMd(agent);
      const renderedTools = parseCompiledTools(compiled, `compiled:${roleName}`);
      expect(renderedTools).toEqual(agent.tools ?? []);
      expect(changedTools(renderedTools, priorTools)).toEqual([]);
      expect(fs.files.get(compiledPath)).toBe(compiled);
      expect(codexUnsupportedReason(agent)).toContain("tools allowlist");
    }
  );
});

describe("existing reviewer and auditor behavior and boundaries (mt#6964)", () => {
  test("reviewer keeps Mode 1 submit guard, Mode 2 whole-PR submit, model and git substitutes", () => {
    expect(reviewerAgent.name).toBe("reviewer");
    expect(reviewerAgent.model).toBe("sonnet");
    expect(reviewerAgent.skills).toEqual([]);
    expect(reviewerAgent.description).toContain("MUST NOT call submit");
    expect(reviewerAgent.description).toContain(TOOL_REVIEW_SUBMIT);
    expect(reviewerAgent.prompt).toContain(
      `Mode 1 hard guard: never call \`${TOOL_REVIEW_SUBMIT}\``
    );
    expect(reviewerAgent.prompt).toContain("Mode 2 — Chinese-wall whole-PR review");
    for (const gitTool of GIT_READ_SUBSTITUTES) expect(reviewerAgent.tools).toContain(gitTool);
  });

  test("auditor keeps ad-hoc spec verification, tasks_get, model, git substitutes and no review submit", () => {
    expect(auditorAgent.name).toBe("auditor");
    expect(auditorAgent.model).toBe("sonnet");
    expect(auditorAgent.skills).toEqual([]);
    expect(auditorAgent.tools).toContain("mcp__minsky__tasks_get");
    expect(auditorAgent.tools).not.toContain(TOOL_REVIEW_SUBMIT);
    expect(auditorAgent.prompt).toContain(`Fetch the task spec via \`${TOOL_TASKS_SPEC_GET}\``);
    for (const gitTool of GIT_READ_SUBSTITUTES) expect(auditorAgent.tools).toContain(gitTool);
  });
});

describe("offline synthetic assignment walkthrough (mt#6964)", () => {
  const syntheticWorkspaceFiles = new Map<string, string>([
    ["AGENTS.md", "# Synthetic Workspace Guide\nFollow offline project rules."],
    ["src/tracked.ts", "export const tracked = true;\n"],
    [UNTRACKED_NOTE_PATH, "Synthetic untracked review target.\n"],
  ]);
  const committedDiffFiles = new Set<string>(["src/tracked.ts"]);
  const syntheticRules = new Map<string, string>([
    [SYNTHETIC_RULE_NAME, "# Synthetic Rule\nKeep checks offline."],
  ]);
  const syntheticMemories = new Map<string, { id: string; summary: string; body: string }>([
    [
      SYNTHETIC_MEMORY_ID,
      {
        id: SYNTHETIC_MEMORY_ID,
        summary: "Synthetic role read assignment note",
        body: "Synthetic offline memory content for unit verification.",
      },
    ],
  ]);

  function runSyntheticCall(params: {
    declaredTools: readonly string[];
    provisionedServers: readonly string[];
    hostMinskyMethods: ReadonlySet<string>;
    toolName: string;
    execute: () => unknown;
  }) {
    const declared = params.declaredTools.includes(params.toolName);
    const server = parseMcpServer(params.toolName);
    const serverProvisioned = server === null || params.provisionedServers.includes(server);
    const minskyMethod = extractMinskyMethod(params.toolName);
    const methodAvailable = minskyMethod === null || params.hostMinskyMethods.has(minskyMethod);
    const hostSupplied = serverProvisioned && methodAvailable;

    if (!declared || !hostSupplied) {
      return { declared, hostSupplied, invoked: false, result: null };
    }
    return { declared, hostSupplied, invoked: true, result: params.execute() };
  }

  test.each(roles)(
    "$roleName walks through guide, spec, rule, directory, untracked file and memory offline",
    ({ roleName, agent }) => {
      const declaredTools = parseCompiledTools(buildAgentMd(agent), `walkthrough:${roleName}`);
      const invokedTools: string[] = [];
      const invoke = (toolName: string, execute: () => unknown) => {
        const outcome = runSyntheticCall({
          declaredTools,
          provisionedServers: PROVISIONED_SERVERS,
          hostMinskyMethods: serverMinskyTools,
          toolName,
          execute,
        });
        if (outcome.invoked) invokedTools.push(toolName);
        return outcome;
      };

      expect(invoke(TOOL_DISCOVERY_TOOL, () => [...REQUIRED_MINSKY_READ_TOOLS])).toEqual({
        declared: true,
        hostSupplied: true,
        invoked: true,
        result: [...REQUIRED_MINSKY_READ_TOOLS],
      });
      expect(
        invoke(TOOL_SESSION_READ_FILE, () => syntheticWorkspaceFiles.get("AGENTS.md")).result
      ).toContain("Synthetic Workspace Guide");
      expect(invoke(TOOL_TASKS_SPEC_GET, () => ({ taskId: "mt#99999" })).invoked).toBe(true);
      expect(invoke(TOOL_RULES_LIST, () => [...syntheticRules.keys()]).result).toEqual([
        SYNTHETIC_RULE_NAME,
      ]);
      expect(
        invoke(TOOL_RULES_GET, () => syntheticRules.get(SYNTHETIC_RULE_NAME)).result
      ).toContain("Keep checks offline.");

      const dirEntries = invoke(TOOL_SESSION_LIST_DIR, () =>
        [...syntheticWorkspaceFiles.keys()].filter((file) => file.startsWith("drafts/"))
      );
      expect(dirEntries.result).toEqual([UNTRACKED_NOTE_PATH]);
      expect(committedDiffFiles.has(UNTRACKED_NOTE_PATH)).toBe(false);
      expect(
        invoke(TOOL_SESSION_READ_FILE, () => syntheticWorkspaceFiles.get(UNTRACKED_NOTE_PATH))
          .result
      ).toBe("Synthetic untracked review target.\n");
      expect(
        invoke(TOOL_MEMORY_SEARCH, () =>
          [...syntheticMemories.values()].map(({ id, summary }) => ({ id, summary }))
        ).result
      ).toEqual([{ id: SYNTHETIC_MEMORY_ID, summary: "Synthetic role read assignment note" }]);
      expect(
        invoke(TOOL_MEMORY_GET, () => syntheticMemories.get(SYNTHETIC_MEMORY_ID)).result
      ).toEqual(syntheticMemories.get(SYNTHETIC_MEMORY_ID));

      for (const requiredTool of REQUIRED_SHARED_TOOLS)
        expect(invokedTools).toContain(requiredTool);
    }
  );

  test("detects a missing method even when its MCP server resolves and distinguishes declaration from supply", () => {
    const declaredTools = parseCompiledTools(buildAgentMd(reviewerAgent), "missing-method");
    const serverWithoutMemoryGet = new Set(serverMinskyTools);
    serverWithoutMemoryGet.delete("memory_get");

    expect(
      findUnprovisionedTools([{ agent: "reviewer", tools: declaredTools }], PROVISIONED_SERVERS)
    ).toEqual([]);

    expect(
      runSyntheticCall({
        declaredTools,
        provisionedServers: PROVISIONED_SERVERS,
        hostMinskyMethods: serverWithoutMemoryGet,
        toolName: TOOL_MEMORY_GET,
        execute: () => syntheticMemories.get(SYNTHETIC_MEMORY_ID),
      })
    ).toEqual({ declared: true, hostSupplied: false, invoked: false, result: null });
  });
});

describe("negative controls: deletion and mutation detection (mt#6964)", () => {
  test.each(roles)(
    "$roleName rejects any missing or repeated read or previous tool",
    ({ agent, priorTools }) => {
      const tools = agent.tools ?? [];
      for (const name of new Set([...priorTools, ...REQUIRED_SHARED_TOOLS])) {
        expect(
          changedTools(
            tools.filter((tool) => tool !== name),
            priorTools
          )
        ).toEqual([name]);
        expect(changedTools([...tools, name], priorTools)).toEqual([name]);
      }
    }
  );

  test.each(roles)(
    "$roleName rejects mutation, execution, approval, delegation and wildcard tools",
    ({ roleName, agent, priorTools }) => {
      const probes = [...SHARED_DISALLOWED_MUTATION_TOOLS, "mcp__minsky__*"];
      if (roleName === "auditor") probes.push(TOOL_REVIEW_SUBMIT);
      for (const extra of probes) {
        expect(changedTools([...(agent.tools ?? []), extra], priorTools)).toEqual([extra]);
      }
    }
  );
});
