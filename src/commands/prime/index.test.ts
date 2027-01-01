/* eslint-disable custom/no-real-fs-in-tests -- CLI integration tests spawn the real src/cli.ts process against a per-test mkdtemp directory so no fixed-path race can occur. */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createPrimeCommand } from "./index";

const CLI_ENTRY = join(import.meta.dir, "..", "..", "cli.ts");
const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
const CLAUDE_HEADING = "## On Claude Code";
const CODEX_HEADING = "## On Codex";
const ANTIGRAVITY_HEADING = "## On Antigravity";

function runPrimeCli(
  args: string[],
  stdin = ""
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ["--no-env-file", CLI_ENTRY, "prime", ...args], {
    cwd: REPO_ROOT,
    input: stdin,
    encoding: "utf8",
    timeout: 15000,
    env: { ...process.env, HOME: "/nonexistent" },
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

describe("createPrimeCommand", () => {
  test("creates a Commander command named prime with expected options", () => {
    const cmd = createPrimeCommand();
    expect(cmd.name()).toBe("prime");
    const optionFlags = cmd.options.map((opt) => opt.long);
    expect(optionFlags).toContain("--harness");
    expect(optionFlags).toContain("--part");
    expect(optionFlags).toContain("--max-chars");
    expect(optionFlags).toContain("--event");
    expect(optionFlags).toContain("--format");
    expect(optionFlags).toContain("--workspace");
  });
});

describe("minsky prime CLI acceptance tests (mt#7171)", () => {
  test("claude --part 1/4 through 4/4 fit <= 10,000 chars and cover all sections", () => {
    const parts: string[] = [];
    for (let k = 1; k <= 4; k++) {
      const res = runPrimeCli(["--harness", "claude", "--part", `${k}/4`]);
      expect(res.status).toBe(0);
      expect(res.stderr).toBe("");
      const parsed = JSON.parse(res.stdout) as {
        hookSpecificOutput: { hookEventName: string; additionalContext: string };
      };
      expect(parsed.hookSpecificOutput.hookEventName).toBe("SessionStart");
      expect(parsed.hookSpecificOutput.additionalContext.length).toBeLessThanOrEqual(10_000);
      parts.push(parsed.hookSpecificOutput.additionalContext);
    }
    const combined = parts.join("\n");
    expect(combined).toContain("## 1. What you may do, and what is his");
    expect(combined).toContain("## 8. Read this first when you are about to");
    expect(combined).toContain(CLAUDE_HEADING);
    expect(combined).not.toContain(CODEX_HEADING);
  });

  test("codex emits {} on resume and full payload on startup", () => {
    const resume = runPrimeCli(["--harness", "codex"], JSON.stringify({ source: "resume" }));
    expect(resume.status).toBe(0);
    expect(resume.stdout.trim()).toBe("{}");

    const startup = runPrimeCli(["--harness", "codex"], JSON.stringify({ source: "startup" }));
    expect(startup.status).toBe(0);
    const parsed = JSON.parse(startup.stdout) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    expect(parsed.hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(parsed.hookSpecificOutput.additionalContext).toContain(CODEX_HEADING);
    expect(parsed.hookSpecificOutput.additionalContext).not.toContain(CLAUDE_HEADING);
  });

  test("antigravity session-start emits injectSteps under 48,000 bytes", () => {
    const res = runPrimeCli(["--harness", "antigravity", "--event", "session-start"]);
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout) as { injectSteps: Array<{ systemMessage: string }> };
    expect(parsed.injectSteps).toHaveLength(1);
    const msg = parsed.injectSteps[0]?.systemMessage ?? "";
    expect(Buffer.byteLength(msg, "utf8")).toBeLessThanOrEqual(48_000);
    expect(msg).toContain(ANTIGRAVITY_HEADING);
  });

  test("antigravity pre-invocation re-injects once on new CHECKPOINT and returns {} on repeat", () => {
    const dir = mkdtempSync(join(tmpdir(), "mt7171-prime-"));
    try {
      const transcript = join(dir, "transcript.jsonl");
      mkdirSync(join(dir, "scratch"), { recursive: true });
      writeFileSync(transcript, `${JSON.stringify({ type: "USER_INPUT" })}\n`, "utf8");

      const baseInput = {
        invocationNum: 0,
        transcriptPath: transcript,
        artifactDirectoryPath: dir,
      };
      const before = runPrimeCli(
        ["--harness", "antigravity", "--event", "pre-invocation"],
        JSON.stringify(baseInput)
      );
      expect(before.status).toBe(0);
      expect(before.stdout.trim()).toBe("{}");

      writeFileSync(
        transcript,
        `${JSON.stringify({ type: "USER_INPUT" })}\n${JSON.stringify({ type: "CHECKPOINT", created_at: "2027-01-01T00:01:00Z" })}\n`,
        "utf8"
      );
      const after = runPrimeCli(
        ["--harness", "antigravity", "--event", "pre-invocation"],
        JSON.stringify(baseInput)
      );
      expect(after.status).toBe(0);
      const parsed = JSON.parse(after.stdout) as { injectSteps: Array<{ systemMessage: string }> };
      expect(parsed.injectSteps).toHaveLength(1);
      expect(parsed.injectSteps[0]?.systemMessage).toContain(ANTIGRAVITY_HEADING);

      const repeat = runPrimeCli(
        ["--harness", "antigravity", "--event", "pre-invocation"],
        JSON.stringify(baseInput)
      );
      expect(repeat.status).toBe(0);
      expect(repeat.stdout.trim()).toBe("{}");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("exits non-zero with error on stderr and empty stdout for invalid part or harness", () => {
    const badPart = runPrimeCli(["--harness", "claude", "--part", "9/4"]);
    expect(badPart.status).not.toBe(0);
    expect(badPart.stdout).toBe("");
    expect(badPart.stderr.length).toBeGreaterThan(0);

    const badHarness = runPrimeCli(["--harness", "invalid"]);
    expect(badHarness.status).not.toBe(0);
    expect(badHarness.stdout).toBe("");
    expect(badHarness.stderr.length).toBeGreaterThan(0);
  });
});
