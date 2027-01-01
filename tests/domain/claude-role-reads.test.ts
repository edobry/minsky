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
import { findUnprovisionedTools, parseMcpServer } from "../../scripts/lib/agent-tool-provisioning";
import { toClaudeDesktopName } from "../../src/mcp/tool-name";
import { registerSessionWorkspaceTools } from "../../src/adapters/mcp/session-workspace";
import { isolatedMinsky } from "../../src/utils/test-utils/isolated-environment";
import { sharedCommandRegistry } from "../../src/adapters/shared/command-registry";

const ROOT = "/workspace";

const READ_FILE = "mcp__minsky__session_read_file";
const LIST_DIR = "mcp__minsky__session_list_directory";
const TOOL_RULES_GET = "mcp__minsky__rules_get";
const TOOL_RULES_LIST = "mcp__minsky__rules_list";
const TOOL_MEMORY_SEARCH = "mcp__minsky__memory_search";
const TOOL_MEMORY_GET = "mcp__minsky__memory_get";
const SPEC = "mcp__minsky__tasks_spec_get";
const TOOL_REVIEW_SUBMIT = "mcp__minsky__session_pr_review_submit";
const DISCOVERY = "ToolSearch";

const REQUIRED_MINSKY_READ_TOOLS = [
  READ_FILE,
  LIST_DIR,
  TOOL_RULES_GET,
  TOOL_RULES_LIST,
  TOOL_MEMORY_SEARCH,
  TOOL_MEMORY_GET,
  SPEC,
] as const;

const REQUIRED_SHARED_TOOLS = [...REQUIRED_MINSKY_READ_TOOLS, DISCOVERY] as const;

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
  SPEC,
  "mcp__github__get_file_contents",
] as const;

const AUDITOR_PRIOR_TOOLS = [
  "Read",
  "Glob",
  "Grep",
  "Bash",
  ...GIT_READ_SUBSTITUTES,
  "mcp__minsky__tasks_get",
  SPEC,
  "mcp__github__get_file_contents",
] as const;

const FIXTURE_WRITE = "mcp__minsky__session_write_file";
const GUIDE_PATH = "AGENTS.md";
const SHARED_DISALLOWED_MUTATION_TOOLS = [
  "Write",
  "Edit",
  FIXTURE_WRITE,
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
const WORKSPACE_ID = "role-checkout";
const NOTE_PATH = "drafts/untracked-note.md";
const MEMORY_ID = "mem#99999";
const RULE_NAME = "synthetic-rule";

const roles = [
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
    expect(auditorAgent.prompt).toContain(`Fetch the task spec via \`${SPEC}\``);
    for (const gitTool of GIT_READ_SUBSTITUTES) expect(auditorAgent.tools).toContain(gitTool);
  });
});

type Handler = (args: Record<string, unknown>) => Promise<Record<string, unknown>>;
const project = isolatedMinsky();
const note = "Synthetic untracked review target.\n";
const guide = "# Synthetic Workspace Guide\nFollow offline project rules.";
const handlers = new Map<string, Handler>();

beforeAll(async () => {
  const root = project.makeProject();
  const provider = {
    getSession: async (id: string) => (id === WORKSPACE_ID ? { session: id } : undefined),
    getRepoPath: async () => root,
  };
  const mapper = {
    addCommand({ name, handler }: { name: string; handler?: Handler }) {
      if (handler) handlers.set(`mcp__minsky__${toClaudeDesktopName(name)}`, handler);
    },
  };
  const container = { has: (key: string) => key === "sessionProvider", get: () => provider };
  registerSessionWorkspaceTools(mapper as never, container as never, () => ({
    deliver: () => null,
    workerStarting: () => undefined,
  }));

  // Only the fixture author writes. This new repository has no commit or staged files.
  const write = handlers.get(FIXTURE_WRITE);
  if (!write) throw new Error("Workspace fixture writer missing");
  for (const [path, content] of [
    [GUIDE_PATH, guide],
    [NOTE_PATH, note],
  ]) {
    expect(await write({ sessionId: WORKSPACE_ID, path, content })).toMatchObject({
      success: true,
      created: true,
    });
  }
  handlers.delete(FIXTURE_WRITE);
});

describe("offline assignment walkthrough (mt#6964)", () => {
  const memory = { id: MEMORY_ID, summary: "Review note", body: "Test evidence" };

  function attempt(
    declaredTools: readonly string[],
    methods: ReadonlySet<string>,
    name: string,
    execute: () => unknown
  ) {
    const declared = declaredTools.includes(name);
    const method = extractMinskyMethod(name);
    const server = parseMcpServer(name);
    const hostSupplied =
      (server === null || PROVISIONED_SERVERS.some((s) => s === server)) &&
      (method === null || methods.has(method));
    const invoked = declared && hostSupplied;
    return { declared, hostSupplied, invoked, result: invoked ? execute() : null };
  }

  test.each(roles)(
    "$roleName uses the registered workspace readers for the guide and an untracked file",
    async ({ agent, roleName }) => {
      const declared = parseCompiledTools(buildAgentMd(agent), `walkthrough:${roleName}`);
      const invoked = new Set<string>();
      const call = (name: string, execute: () => unknown) => {
        const outcome = attempt(declared, serverMinskyTools, name, execute);
        if (outcome.invoked) invoked.add(name);
        return outcome.result;
      };
      const read = (name: string, path: string) =>
        call(name, () => {
          const handler = handlers.get(name);
          if (!handler) throw new Error(`Missing workspace reader: ${name}`);
          return handler({ sessionId: WORKSPACE_ID, path });
        });

      expect(call(DISCOVERY, () => [...REQUIRED_MINSKY_READ_TOOLS])).toEqual(
        REQUIRED_MINSKY_READ_TOOLS
      );
      expect(await read(READ_FILE, GUIDE_PATH)).toMatchObject({
        success: true,
        session: WORKSPACE_ID,
        resolvedPath: GUIDE_PATH,
        content: guide,
      });
      expect(call(SPEC, () => ({ taskId: "mt#99999" }))).toEqual({ taskId: "mt#99999" });
      const rules = new Map([[RULE_NAME, "Keep checks offline."]]);
      expect(call(TOOL_RULES_LIST, () => [...rules.keys()])).toEqual([RULE_NAME]);
      expect(call(TOOL_RULES_GET, () => rules.get(RULE_NAME))).toBe("Keep checks offline.");
      expect(await read(LIST_DIR, "drafts")).toMatchObject({
        success: true,
        session: WORKSPACE_ID,
        resolvedPath: "drafts",
        files: ["untracked-note.md"],
      });
      expect(await read(READ_FILE, NOTE_PATH)).toMatchObject({
        success: true,
        session: WORKSPACE_ID,
        resolvedPath: NOTE_PATH,
        content: note,
      });
      const { id, summary } = memory;
      expect(call(TOOL_MEMORY_SEARCH, () => [{ id, summary }])).toEqual([
        { id: MEMORY_ID, summary: "Review note" },
      ]);
      expect(call(TOOL_MEMORY_GET, () => memory)).toEqual(memory);
      for (const name of REQUIRED_SHARED_TOOLS) expect(invoked.has(name)).toBe(true);
    }
  );

  test("a configured server can still lack a declared method", () => {
    const declared = parseCompiledTools(buildAgentMd(reviewerAgent), "missing-method");
    const methods = new Set(serverMinskyTools);
    methods.delete("memory_get");
    expect(
      findUnprovisionedTools([{ agent: "reviewer", tools: declared }], PROVISIONED_SERVERS)
    ).toEqual([]);
    expect(attempt(declared, methods, TOOL_MEMORY_GET, () => memory)).toEqual({
      declared: true,
      hostSupplied: false,
      invoked: false,
      result: null,
    });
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
