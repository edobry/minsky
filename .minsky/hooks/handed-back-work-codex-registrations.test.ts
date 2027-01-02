/* eslint-disable custom/no-real-fs-in-tests -- run the generated Codex commands from hooks.json. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { matcherFits, registrationsIn } from "./test-support/registered-hooks";

const root = join(import.meta.dir, "..", "..");
const hooks = registrationsIn(JSON.parse(readFileSync(join(root, ".codex/hooks.json"), "utf8")));
const STEP = "Please open Terminal and run the installer.";
const ASK = "request_user_input_async";
const CHAT = "aaaaaaaa-bbbb-4ccc-dddd-eeeeeeeeeeee";
const TS = "2026-12-29T18:22:00.000Z";

function prepareCheckout(scratch: string): string {
  const bin = join(scratch, "bin");
  mkdirSync(bin);
  for (const name of ["bun", "git", "dirname"]) {
    const executable = Bun.which(name);
    if (!executable) throw new Error(`Missing fixture dependency: ${name}`);
    symlinkSync(executable, join(bin, name));
  }
  const checkout = join(scratch, "inert checkout");
  const init = Bun.spawnSync(["git", "init", "--quiet", "--template=", checkout], {
    cwd: scratch,
    env: { HOME: scratch, PATH: bin, GIT_CONFIG_NOSYSTEM: "1" },
    stderr: "pipe",
    timeout: 5_000,
  });
  if (init.exitCode !== 0) {
    throw new Error(`Fixture git init failed (${init.exitCode}): ${init.stderr.toString()}`);
  }
  symlinkSync(join(root, ".codex"), join(checkout, ".codex"), "dir");
  const nested = join(checkout, "nested");
  mkdirSync(nested);
  return nested;
}

function chatJsonl(): string {
  return [
    { type: "session_meta", payload: { id: CHAT, source: "vscode" } },
    {
      type: "response_item",
      timestamp: TS,
      payload: {
        type: "message",
        role: "user",
        id: "msg-user",
        content: [{ type: "input_text", text: "Set up the app." }],
        internal_chat_message_metadata_passthrough: {
          content_item_metadata: [{ provenance: { type: "user" } }],
        },
      },
    },
    {
      type: "response_item",
      timestamp: TS,
      payload: {
        type: "message",
        role: "assistant",
        phase: "final_answer",
        content: [{ type: "output_text", text: STEP }],
      },
    },
  ]
    .map((row) => JSON.stringify(row))
    .join("\n");
}

async function runCommand(
  command: string,
  input: Record<string, unknown>,
  cwd: string,
  scratch: string
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const child = Bun.spawn(["/bin/sh", "-c", command], {
    cwd,
    env: {
      PATH: join(scratch, "bin"),
      HOME: scratch,
      MINSKY_STATE_DIR: join(scratch, "state"),
      GIT_CEILING_DIRECTORIES: scratch,
      GIT_CONFIG_NOSYSTEM: "1",
    },
    stdin: new Blob([JSON.stringify(input)]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, stdout, stderr };
}

describe("generated Codex handed-back-work commands", () => {
  let scratch: string;
  let cwd: string;
  let transcript: string;
  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), "codex-handed-back-"));
    cwd = prepareCheckout(scratch);
    mkdirSync(join(scratch, "state"), { recursive: true });
    transcript = join(scratch, "chat.jsonl");
    writeFileSync(transcript, chatJsonl());
  });
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  test("the generated PreToolUse command refuses a step once", async () => {
    const registration = hooks.find(
      (entry) =>
        entry.event === "PreToolUse" &&
        entry.hook === 'handed-back-work-check.ts"' &&
        matcherFits(entry.matcher, ASK)
    );
    if (!registration) throw new Error("Missing generated PreToolUse registration");
    const payload = {
      session_id: CHAT,
      transcript_path: transcript,
      cwd,
      hook_event_name: "PreToolUse",
      tool_name: ASK,
      tool_input: { questions: [{ title: STEP }] },
    };
    const first = await runCommand(registration.command, payload, cwd, scratch);
    expect(first.exitCode).toBe(0);
    const denied = JSON.parse(first.stdout) as {
      hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
    };
    expect(denied.hookSpecificOutput?.permissionDecision).toBe("deny");
    expect(denied.hookSpecificOutput?.permissionDecisionReason).toContain(
      "Your message gives the person something to do."
    );
    const second = await runCommand(registration.command, payload, cwd, scratch);
    expect(second.exitCode).toBe(0);
    expect(second.stdout.trim()).toBe("");
  });

  test("the generated Stop command prints the Codex block shape", async () => {
    const registration = hooks.find(
      (entry) => entry.event === "Stop" && entry.hook === 'handed-back-work-check.ts"'
    );
    if (!registration) throw new Error("Missing generated Stop registration");
    const other = "bbbbbbbb-cccc-4ddd-eeee-ffffffffffff";
    const answer = await runCommand(
      registration.command,
      {
        session_id: other,
        transcript_path: transcript,
        cwd,
        hook_event_name: "Stop",
        last_assistant_message: STEP,
        stop_hook_active: false,
      },
      cwd,
      scratch
    );
    expect(answer.exitCode).toBe(0);
    expect(JSON.parse(answer.stdout)).toEqual({
      decision: "block",
      reason: expect.stringContaining("Your message gives the person something to do."),
    });
  });
});
