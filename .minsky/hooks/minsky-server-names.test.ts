// A hook registered for a Minsky tool must run for that tool under every MCP server name, and
// decide the same.
//
// Claude Code names an MCP tool `mcp__<server>__<tool>`, and the server part is whatever the user's
// configuration calls it: `minsky`, the former `minsky-server`, or the id of a claude.ai connector.
//
// Two halves: which registrations in `.claude/settings.json` fit a name, and what the hooks they
// start answer to a made-up payload with that name.

/* eslint-disable custom/no-real-fs-in-tests -- the committed `.claude/settings.json` is the
   subject of the first half, and the second half starts the hooks as processes, which read a real
   transcript and write their logs to a real directory. */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KNOWN_UNCLASSIFIED, MCP_COMMAND_EFFECTS } from "@minsky/shared/tool-effect";

const HOOKS_DIR = import.meta.dir;
const REPO_ROOT = join(HOOKS_DIR, "..", "..");
const SETTINGS_PATH = join(REPO_ROOT, ".claude", "settings.json");
const PRELOAD = join(HOOKS_DIR, "test-support", "canned-commands-preload.ts");

const CONNECTOR_ID = "446a1d19-081a-48fd-8fd8-f4c89a5a1c9d";
const OTHER_SERVER_NAMES = [CONNECTOR_ID, "minsky-server", "minsky-hosted"] as const;

const MINSKY_TOOLS = [...Object.keys(MCP_COMMAND_EFFECTS), ...KNOWN_UNCLASSIFIED].map((id) =>
  id.replace(/\./g, "_")
);

const mcpName = (server: string, tool: string): string => `mcp__${server}__${tool}`;

/**
 * Hooks that stay bound to the server name `minsky`, with the reason. Anything not listed here has
 * to run under every server name.
 */
const BOUND_TO_MINSKY: Readonly<Record<string, string>> = {
  "ask-permission-bridge.ts":
    "It can answer ALLOW, which skips the permission prompt. A server name does not prove that " +
    "the server is Minsky, so under any other name the prompt stays.",
};

// ---------------------------------------------------------------------------
// The registrations
// ---------------------------------------------------------------------------

interface Registration {
  event: string;
  matcher: string;
  hook: string;
}

interface SettingsFile {
  hooks: Record<string, { matcher?: string; hooks: { command: string }[] }[]>;
}

function registrationsIn(settings: SettingsFile): Registration[] {
  return Object.entries(settings.hooks).flatMap(([event, blocks]) =>
    blocks.flatMap((block) =>
      block.hooks.map((entry) => ({
        event,
        matcher: block.matcher ?? "*",
        hook: entry.command.split("/").pop() ?? entry.command,
      }))
    )
  );
}

/**
 * How Claude Code reads a matcher (https://code.claude.com/docs/en/hooks, "Matcher patterns"):
 * `*` or empty fits everything; letters, digits, `_`, `-`, spaces, `,` and `|` make an exact name
 * or a list of exact names; anything else is a regular expression that may match anywhere.
 */
function matcherFits(matcher: string, toolName: string): boolean {
  if (matcher === "" || matcher === "*") return true;
  if (/^[A-Za-z0-9_\- ,|]+$/.test(matcher)) {
    return matcher
      .split(/[|,]/)
      .map((name) => name.trim())
      .includes(toolName);
  }
  return new RegExp(matcher).test(toolName);
}

/** Fits every MCP tool of every server, so it says nothing about Minsky. */
const isCatchAll = (r: Registration): boolean => matcherFits(r.matcher, "mcp__nobody__nothing");

/** Registrations that fit a Minsky tool as `minsky` but miss it under another server name. */
function serverBoundRegistrations(registrations: Registration[]): string[] {
  return registrations
    .filter((r) => !(r.hook in BOUND_TO_MINSKY))
    .flatMap((r) => {
      const missed = MINSKY_TOOLS.filter((tool) => matcherFits(r.matcher, mcpName("minsky", tool)))
        .flatMap((tool) => OTHER_SERVER_NAMES.map((server) => mcpName(server, tool)))
        .filter((name) => !matcherFits(r.matcher, name));
      return missed.length > 0 ? [`${r.event} ${r.hook} (${r.matcher}) misses ${missed[0]}`] : [];
    });
}

const REGISTRATIONS = registrationsIn(JSON.parse(readFileSync(SETTINGS_PATH, "utf8")));

/** The hooks that run for a tool name, without the ones that run for everything. */
function hooksFor(event: string, toolName: string): string[] {
  return REGISTRATIONS.filter(
    (r) => r.event === event && !isCatchAll(r) && matcherFits(r.matcher, toolName)
  ).map((r) => r.hook);
}

describe("registrations for Minsky tools", () => {
  test("every one fits the same tool under another server name", () => {
    expect(serverBoundRegistrations(REGISTRATIONS)).toEqual([]);
  });

  test("a registration that spells out only mcp__minsky__ is reported", () => {
    const settings: SettingsFile = {
      hooks: {
        PreToolUse: [
          { matcher: "Bash|mcp__minsky__tasks_delete", hooks: [{ command: "x/new-guard.ts" }] },
        ],
      },
    };
    expect(serverBoundRegistrations(registrationsIn(settings))).toEqual([
      "PreToolUse new-guard.ts (Bash|mcp__minsky__tasks_delete) misses " +
        `mcp__${CONNECTOR_ID}__tasks_delete`,
    ]);
  });

  test("the same hooks run before and after a call, whatever the server is called", () => {
    for (const tool of MINSKY_TOOLS) {
      for (const event of ["PreToolUse", "PostToolUse"]) {
        const expected = hooksFor(event, mcpName("minsky", tool)).filter(
          (hook) => !(hook in BOUND_TO_MINSKY)
        );
        for (const server of OTHER_SERVER_NAMES) {
          const name = mcpName(server, tool);
          expect({ event, name, hooks: hooksFor(event, name) }).toEqual({
            event,
            name,
            hooks: expected,
          });
        }
      }
    }
  });

  test("tools of other servers and Claude Code's own tools start no additional hook", () => {
    const before = Object.fromEntries(
      [
        "mcp__github__merge_pull_request",
        "mcp__github__push_files",
        "mcp__supabase__execute_sql",
        "mcp__plugin_Notion_notion__notion-update-page",
        "mcp__nobody__my_session_exec",
        "mcp__nobody__session_exec_all",
        "session_exec",
        "Bash",
        "Edit",
        "NotebookEdit",
        "TodoWrite",
        "BashOutput",
      ].map((name) => [name, hooksFor("PreToolUse", name)])
    );
    const commandHooks = [
      "warn-main-workspace-mutation.ts",
      "block-subagent-bypass-merge.ts",
      "gate-walk-provenance.ts",
      "require-checks-on-bypass-merge.ts",
      "block-git-gh-cli.ts",
      "dispatch-pretooluse.ts",
      "block-out-of-band-merge.ts",
      "ask-permission-bridge.ts",
    ];
    expect(before).toEqual({
      mcp__github__merge_pull_request: ["block-github-mcp-pr-writes.ts"],
      mcp__github__push_files: [],
      mcp__supabase__execute_sql: [],
      "mcp__plugin_Notion_notion__notion-update-page": [],
      mcp__nobody__my_session_exec: [],
      mcp__nobody__session_exec_all: [],
      session_exec: [],
      Bash: commandHooks,
      Edit: [
        "require-session-for-main-workspace-edits.ts",
        "check-generated-file-edit.ts",
        "coverage-claim-path-detector.ts",
      ],
      NotebookEdit: ["require-session-for-main-workspace-edits.ts"],
      TodoWrite: [],
      BashOutput: [],
    });
  });
});

// ---------------------------------------------------------------------------
// The decisions
// ---------------------------------------------------------------------------

/** A made-up task. No hook under test may find anything about it. */
const TASK = "mt#999999";

interface RefusedCall {
  tool: string;
  input: Record<string, unknown>;
  agentId?: string;
  /** The registered hooks that have to refuse the call. */
  refusers: string[];
}

const REFUSED_CALLS: RefusedCall[] = [
  {
    tool: "session_pr_merge",
    input: { task: TASK },
    agentId: "made-up-agent",
    refusers: [
      "block-subagent-merge-without-grant.ts",
      "require-review-before-merge.ts",
      "require-execution-evidence-before-merge.ts",
      "require-deploy-verification-before-merge.ts",
      "require-growth-justification-before-merge.ts",
      "block-out-of-band-merge.ts",
    ],
  },
  { tool: "session_exec", input: { command: "git push" }, refusers: ["block-git-gh-cli.ts"] },
  {
    tool: "session_write_file",
    input: { path: "generated.md", content: "x" },
    refusers: ["check-generated-file-edit.ts"],
  },
  {
    tool: "tasks_status_set",
    input: { taskId: TASK, status: "READY" },
    refusers: ["check-task-spec-read.ts"],
  },
  {
    tool: "tasks_create",
    input: { title: "Made-up task", spec: "## Summary\n\nNothing.\n" },
    refusers: ["dispatch-pretooluse.ts"],
  },
];

let scratch: string;

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "minsky-server-names-"));
  mkdirSync(join(scratch, "state"));
  writeFileSync(
    join(scratch, "generated.md"),
    "<!-- Generated by minsky rules compile. Do not edit directly. -->\n"
  );
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** Runs one hook as Claude Code does and returns its reason for a refusal, or null. */
async function refusalOf(
  hook: string,
  toolName: string,
  call: Pick<RefusedCall, "input" | "agentId">,
  transcriptLines: unknown[] = []
): Promise<string | null> {
  const transcriptPath = join(scratch, `${Bun.hash(`${hook}${toolName}`).toString(36)}.jsonl`);
  writeFileSync(transcriptPath, transcriptLines.map((line) => JSON.stringify(line)).join("\n"));
  const child = Bun.spawn(["bun", "--preload", PRELOAD, join(HOOKS_DIR, hook)], {
    cwd: scratch,
    env: {
      PATH: process.env.PATH,
      HOME: scratch,
      MINSKY_STATE_DIR: join(scratch, "state"),
      CLAUDE_PROJECT_DIR: scratch,
    },
    stdin: new Blob([
      JSON.stringify({
        session_id: "made-up-session",
        transcript_path: transcriptPath,
        cwd: scratch,
        hook_event_name: "PreToolUse",
        tool_name: toolName,
        tool_input: call.input,
        ...(call.agentId === undefined ? {} : { agent_id: call.agentId }),
      }),
    ]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = await new Response(child.stdout).text();
  await child.exited;
  for (const line of stdout.split("\n").filter((l) => l.startsWith("{"))) {
    const output = JSON.parse(line).hookSpecificOutput;
    if (output?.permissionDecision === "deny") return output.permissionDecisionReason;
  }
  return null;
}

describe("refusals under another server name", () => {
  for (const call of REFUSED_CALLS) {
    for (const hook of call.refusers) {
      test(`${hook} refuses ${call.tool} with the same message`, async () => {
        const underMinsky = mcpName("minsky", call.tool);
        const expected = await refusalOf(hook, underMinsky, call);
        expect(expected).toEqual(expect.any(String));
        expect(hooksFor("PreToolUse", underMinsky)).toContain(hook);

        for (const server of [CONNECTOR_ID, "minsky-server"]) {
          const name = mcpName(server, call.tool);
          expect({
            name,
            started: hooksFor("PreToolUse", name).includes(hook),
            refusal: await refusalOf(hook, name, call),
          }).toEqual({ name, started: true, refusal: expected });
        }
      });
    }
  }

  test("a spec that was read under another server name counts as read", async () => {
    const specRead = {
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_made_up",
            name: mcpName("minsky-server", "tasks_spec_get"),
            input: { taskId: TASK },
          },
        ],
      },
    };
    const call = { input: { taskId: TASK, status: "READY" } };
    for (const server of ["minsky", "minsky-server"]) {
      const name = mcpName(server, "tasks_status_set");
      const refusal = await refusalOf("check-task-spec-read.ts", name, call, [specRead]);
      expect({ name, refusal }).toEqual({ name, refusal: null });
    }
  });
});
