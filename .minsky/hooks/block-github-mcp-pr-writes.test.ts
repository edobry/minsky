/**
 * BINDING-level tests for the block-github-mcp-pr-writes hook.
 *
 * The DECISION tests moved to
 * `packages/domain/src/detectors/github-mcp-pr-write-denial.test.ts` with the
 * decision itself (mt#4374 SC4). What is left here is the only thing this file
 * still owns: that the binding parses a real payload, calls the decision, and
 * relays the verdict in the shape Claude Code expects.
 *
 * These run the hook as a SUBPROCESS, the way the harness runs it — so they are
 * also mt#4374 AT3's replay: a payload the pre-extraction guard denied is
 * replayed against the post-extraction guard and still denies, and one it
 * allowed still allows.
 */
import { describe, expect, it } from "bun:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { useIsolatedStateDir } from "./test-support/dispatcher-harness";

const getStateDir = useIsolatedStateDir("github-pr-writes-");

// `fileURLToPath`, not `new URL(...).pathname` — the latter percent-encodes, so
// it breaks for any checkout path containing a space (mt#4396).
const HOOK_PATH = join(dirname(fileURLToPath(import.meta.url)), "block-github-mcp-pr-writes.ts");

async function runHook(payload: unknown): Promise<{ stdout: string; exitCode: number }> {
  const proc = Bun.spawn([process.execPath, HOOK_PATH], {
    env: { MINSKY_STATE_DIR: getStateDir(), HOME: getStateDir() },
    timeout: 10_000,
    stdin: new TextEncoder().encode(JSON.stringify(payload)),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(stderr).toBe("");
  return { stdout, exitCode };
}

describe("block-github-mcp-pr-writes binding", () => {
  it("relays a deny verdict for a GitHub PR-write tool", async () => {
    const { stdout, exitCode } = await runHook({
      tool_name: "mcp__github__merge_pull_request",
      tool_input: {},
    });

    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout);
    expect(parsed.hookSpecificOutput.hookEventName).toBe("PreToolUse");
    expect(parsed.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(parsed.hookSpecificOutput.permissionDecisionReason).toContain(
      "mcp__minsky__session_pr_merge"
    );
  });

  it("stays silent for a tool the decision permits", async () => {
    const { stdout, exitCode } = await runHook({
      tool_name: "mcp__minsky__session_pr_create",
      tool_input: {},
    });

    expect(exitCode).toBe(0);
    expect(stdout.trim()).toBe("");
  });
});

describe("Codex GitHub connector binding", () => {
  const create = "mcp__codex_apps__github__create_pull_request";
  const project = "edobry/minsky";

  for (const [name, input, fragment] of [
    [create, { repository_full_name: project, draft: true }, "draftReason"],
    [
      "mcp__codex_apps__github__update_pull_request",
      { repository_full_name: project, pr_number: 7 },
      "session_pr_edit",
    ],
    [
      "mcp__codex_apps__github__merge_pull_request",
      { repository_full_name: project, pr_number: 7 },
      "session_pr_merge",
    ],
    [
      "mcp__codex_apps__github__convert_pull_request_to_draft",
      { repository_full_name: project, pr_number: 7 },
      "ready",
    ],
    [
      "mcp__codex_apps__github__add_review_to_pr",
      { repo_full_name: project, pr_number: 7 },
      "session_pr_review_submit",
    ],
  ] as const) {
    it(`denies ${name} before use`, async () => {
      const { stdout, exitCode } = await runHook({
        hook_event_name: "PreToolUse",
        tool_name: name,
        tool_input: input,
      });
      expect(exitCode).toBe(0);
      expect(stdout.trim()).not.toBe("");
      expect(JSON.parse(stdout).hookSpecificOutput).toMatchObject({
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringContaining(fragment),
      });
    });
  }

  for (const [label, input] of [
    ["wrong field", { repo_full_name: "private-placeholder", draft: true }],
    ["absent field", {}],
    ["non-string", { repository_full_name: 123 }],
    ["URL", { repository_full_name: "https://github.com/edobry/minsky" }],
  ] as const) {
    it(`warns once without a permission decision on an unknown target (${label})`, async () => {
      const log = Bun.file(join(getStateDir(), "fire-log.jsonl"));
      const before = (await log.exists()) ? await log.text() : "";
      const { stdout, exitCode } = await runHook({
        hook_event_name: "PreToolUse",
        tool_name: create,
        tool_input: input,
      });
      expect(exitCode).toBe(0);
      expect(stdout.trim()).not.toBe("");
      const output = JSON.parse(stdout).hookSpecificOutput;
      expect(output.hookEventName).toBe("PreToolUse");
      expect(output.additionalContext).toContain("could not identify the repository");
      expect(output).not.toHaveProperty("permissionDecision");
      const event = (await log.text()).slice(before.length).trim();
      expect(JSON.parse(event)).toMatchObject({ toolName: create, decision: "warn" });
      expect(stdout + event).not.toContain("private-placeholder");
    });
  }

  it("does not apply the project policy to another owner's repository", async () => {
    const { stdout, exitCode } = await runHook({
      hook_event_name: "PreToolUse",
      tool_name: create,
      tool_input: { repository_full_name: "other/minsky", draft: true },
    });
    expect(exitCode).toBe(0);
    expect(stdout.trim()).toBe("");
  });
});
