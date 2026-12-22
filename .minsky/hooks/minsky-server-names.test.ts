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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KNOWN_UNCLASSIFIED, MCP_COMMAND_EFFECTS } from "@minsky/shared/tool-effect";
import {
  answerOf,
  hooksFor,
  matcherFits,
  mcpName,
  REGISTRATIONS,
  registrationsIn,
  type Registration,
  type SettingsFile,
} from "./test-support/registered-hooks";

const CONNECTOR_ID = "446a1d19-081a-48fd-8fd8-f4c89a5a1c9d";
const OTHER_SERVER_NAMES = [CONNECTOR_ID, "minsky-server", "minsky-hosted"] as const;

const MINSKY_TOOLS = [...Object.keys(MCP_COMMAND_EFFECTS), ...KNOWN_UNCLASSIFIED].map((id) =>
  id.replace(/\./g, "_")
);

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

const refusalOf = async (
  hook: string,
  toolName: string,
  call: Pick<RefusedCall, "input" | "agentId">,
  transcriptLines: unknown[] = []
): Promise<string | null> =>
  (await answerOf(hook, { ...call, toolName, transcriptLines }, scratch)).refusal;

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
