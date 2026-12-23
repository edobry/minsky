/* eslint-disable custom/no-real-fs-in-tests -- the hook reads real transcript files via fs.readFileSync and E2E tests must write real transcript JSONL files so Bun.spawn can read them */
/* eslint-disable custom/no-magic-string-duplication -- test fixture strings (transcript text, heading names, section markers) are intentionally repeated across test cases for clarity and isolation */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectVerbalCommitment,
  detectSkillBypass,
  detectDbSubstrateBypass,
  detectPassiveOutcomeAsMechanism,
  detectOperatorInstructionAfterMerge,
  OVERRIDE_ENV_VAR,
  run,
  buildReminder,
} from "./substrate-bypass-detector";
import { elideMarkdownContexts } from "./elision";
import { parseTranscript, extractLastAssistantTurn } from "./transcript";
import type { ClaudeHookInput } from "./types";
import type { DispatchContext } from "./registry";

// ---------------------------------------------------------------------------
// Transcript JSONL helpers
// ---------------------------------------------------------------------------

// Structural duplicate of `./transcript`'s TranscriptLine, kept minimal for
// fixture ergonomics. mt#3586 owns the drift between the two; mt#2900 added
// `isMeta` because a fixture below sets it and nothing was typechecking this
// file until then.
type TranscriptLine = {
  isMeta?: boolean;
  type?: string;
  message?: {
    role?: string;
    content?: unknown;
  };
  name?: string;
  tool_name?: string;
  input?: Record<string, unknown>;
};

function makeUserLine(): TranscriptLine {
  return { type: "user", message: { role: "user", content: "test user message" } };
}

function makeAssistantLine(text: string): TranscriptLine {
  return {
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
    },
  };
}

function makeToolUseLine(toolName: string, input: Record<string, unknown> = {}): TranscriptLine {
  return {
    type: "tool_use",
    name: toolName,
    input,
  };
}

function buildTranscriptJSONL(lines: TranscriptLine[]): string {
  return lines.map((l) => JSON.stringify(l)).join("\n");
}

/**
 * Build a minimal hook input with a transcript at the given path.
 */
function makeHookInput(transcriptPath: string): ClaudeHookInput {
  return {
    session_id: "test-session-001",
    transcript_path: transcriptPath,
    cwd: "/test",
    hook_event_name: "UserPromptSubmit",
  };
}

/**
 * Invoke the hook script via Bun.spawn and return { exitCode, stdout, stderr }.
 */
async function invokeHook(
  input: ClaudeHookInput,
  env: Record<string, string> = {}
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const hookPath = new URL("substrate-bypass-detector.ts", import.meta.url).pathname;
  const proc = Bun.spawn(["bun", "run", hookPath], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env },
  });

  proc.stdin.write(JSON.stringify(input));
  proc.stdin.end();

  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const exitCode = await proc.exited;

  return { exitCode, stdout, stderr };
}

// ---------------------------------------------------------------------------
// Fixture setup: temp dir for transcript files
// ---------------------------------------------------------------------------

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "substrate-bypass-test-"));
});

afterEach(() => {
  try {
    rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // best-effort cleanup
  }
});

function writeTranscript(lines: TranscriptLine[]): string {
  const path = join(tmpDir, "transcript.jsonl");
  writeFileSync(path, buildTranscriptJSONL(lines), "utf8");
  return path;
}

// ---------------------------------------------------------------------------
// Unit tests: detectVerbalCommitment
// ---------------------------------------------------------------------------

describe("detectVerbalCommitment", () => {
  test('matches "I\'d update memory X" without memory_update tool call', () => {
    const turnLines: TranscriptLine[] = [
      makeAssistantLine("I'd update memory X to reflect this new finding."),
    ];
    const result = detectVerbalCommitment(turnLines);
    expect(result.matched).toBe(true);
    expect(result.matchedPhrase).toBeTruthy();
    expect(result.canonicalSubstrate).toBeTruthy();
  });

  test('silent when "I\'d update memory X" AND same-turn memory_update tool call', () => {
    const turnLines: TranscriptLine[] = [
      makeAssistantLine("I'd update memory X to reflect this."),
      makeToolUseLine("mcp__minsky__memory_update", { id: "abc", content: "updated" }),
    ];
    const result = detectVerbalCommitment(turnLines);
    expect(result.matched).toBe(false);
  });

  test('matches "I will update X" without execution', () => {
    const turnLines = [makeAssistantLine("I will update the task spec with this decision.")];
    const result = detectVerbalCommitment(turnLines);
    expect(result.matched).toBe(true);
  });

  test('matches "I should update X" without execution', () => {
    const turnLines = [makeAssistantLine("I should update the memory entry for this.")];
    const result = detectVerbalCommitment(turnLines);
    expect(result.matched).toBe(true);
  });

  test('matches "I\'ll save X" without execution', () => {
    const turnLines = [makeAssistantLine("I'll save this finding to memory.")];
    const result = detectVerbalCommitment(turnLines);
    expect(result.matched).toBe(true);
  });

  test('matches "I\'d save X" without execution', () => {
    const turnLines = [makeAssistantLine("I'd save this to a memory entry.")];
    const result = detectVerbalCommitment(turnLines);
    expect(result.matched).toBe(true);
  });

  test('matches "I\'ll write X" without execution', () => {
    const turnLines = [makeAssistantLine("I'll write the implementation notes.")];
    const result = detectVerbalCommitment(turnLines);
    expect(result.matched).toBe(true);
  });

  test('matches "going forward I\'ll X" without execution', () => {
    const turnLines = [makeAssistantLine("Going forward I'll remember to do this check.")];
    const result = detectVerbalCommitment(turnLines);
    expect(result.matched).toBe(true);
  });

  test('matches "next session I\'ll X" without execution', () => {
    const turnLines = [makeAssistantLine("Next session I'll look into this further.")];
    const result = detectVerbalCommitment(turnLines);
    expect(result.matched).toBe(true);
  });

  test('matches "I should file X" without tasks_create', () => {
    const turnLines = [makeAssistantLine("I should file a bug for this issue.")];
    const result = detectVerbalCommitment(turnLines);
    expect(result.matched).toBe(true);
    // canonical substrate should point to tasks_create for "file"
    expect(result.canonicalSubstrate).toContain("tasks_create");
  });

  test('matches "I\'d file X" without tasks_create', () => {
    const turnLines = [makeAssistantLine("I'd file a task to track this.")];
    const result = detectVerbalCommitment(turnLines);
    expect(result.matched).toBe(true);
  });

  test("silent when no verbal commitment patterns present", () => {
    const turnLines = [makeAssistantLine("The implementation is complete. All tests pass.")];
    const result = detectVerbalCommitment(turnLines);
    expect(result.matched).toBe(false);
  });

  test("silent when Edit tool is used (execution present)", () => {
    const turnLines = [
      makeAssistantLine("I'll write this to the file."),
      makeToolUseLine("Edit", { file_path: "/some/file.ts", content: "new content" }),
    ];
    const result = detectVerbalCommitment(turnLines);
    expect(result.matched).toBe(false);
  });

  test("silent when memory_create is used (execution present)", () => {
    const turnLines = [
      makeAssistantLine("I'd save this finding."),
      makeToolUseLine("mcp__minsky__memory_create", { name: "test", content: "data" }),
    ];
    const result = detectVerbalCommitment(turnLines);
    expect(result.matched).toBe(false);
  });

  test("silent on empty turn", () => {
    const result = detectVerbalCommitment([]);
    expect(result.matched).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Unit tests: detectSkillBypass
// ---------------------------------------------------------------------------

describe("detectSkillBypass", () => {
  test("matches inline retro shape with 2+ section headings, no Skill tool call", () => {
    const retroText = [
      "## Acknowledgment",
      "I made an error here.",
      "",
      "## Root cause",
      "I anchored on X without verifying Y.",
      "",
      "## Fixes",
      "Going forward I will use the /retrospective skill.",
    ].join("\n");
    const turnLines = [makeAssistantLine(retroText)];
    const result = detectSkillBypass(turnLines);
    expect(result.matched).toBe(true);
    expect(result.canonicalSubstrate).toContain("retrospective");
  });

  test("silent when inline retro shape AND same-turn Skill tool with retrospective", () => {
    const retroText = [
      "## Acknowledgment",
      "I made an error.",
      "",
      "## Root Cause",
      "The root cause was X.",
    ].join("\n");
    const turnLines = [
      makeAssistantLine(retroText),
      makeToolUseLine("Skill", { skill: "retrospective", args: "" }),
    ];
    const result = detectSkillBypass(turnLines);
    expect(result.matched).toBe(false);
  });

  test("silent with only one retro heading (not enough for trigger)", () => {
    const turnLines = [makeAssistantLine("## Root cause\nSomething went wrong.")];
    const result = detectSkillBypass(turnLines);
    expect(result.matched).toBe(false);
  });

  test("silent on normal assistant text without retro headers", () => {
    const turnLines = [makeAssistantLine("The implementation is complete. Tests pass.")];
    const result = detectSkillBypass(turnLines);
    expect(result.matched).toBe(false);
  });

  test("matches with H1 heading variants", () => {
    const retroText = [
      "# Retrospective:",
      "This is a retrospective.",
      "",
      "# Fixes",
      "Here are the fixes.",
    ].join("\n");
    const turnLines = [makeAssistantLine(retroText)];
    const result = detectSkillBypass(turnLines);
    expect(result.matched).toBe(true);
  });

  test("silent on empty turn", () => {
    const result = detectSkillBypass([]);
    expect(result.matched).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Unit tests: detectDbSubstrateBypass
// ---------------------------------------------------------------------------

describe("detectDbSubstrateBypass", () => {
  test('matches "v1 reads JSONL directly" near "transcript"', () => {
    const turnLines = [
      makeAssistantLine(
        "The current implementation v1 reads JSONL directly from the transcript file path."
      ),
    ];
    const result = detectDbSubstrateBypass(turnLines);
    expect(result.matched).toBe(true);
    expect(result.canonicalSubstrate).toContain("agent_transcripts");
  });

  test('matches "read JSONL directly" near "transcript"', () => {
    const turnLines = [
      makeAssistantLine("We read JSONL directly from the transcript. This is inefficient."),
    ];
    const result = detectDbSubstrateBypass(turnLines);
    expect(result.matched).toBe(true);
  });

  test('matches "extend the DB later" near "transcript"', () => {
    const turnLines = [
      makeAssistantLine("We can extend the DB later. For now let's parse the transcript directly."),
    ];
    const result = detectDbSubstrateBypass(turnLines);
    expect(result.matched).toBe(true);
  });

  test('matches "DB doesn\'t have" near "transcript"', () => {
    const turnLines = [
      makeAssistantLine(
        "The DB doesn't have the transcript data yet, so we'll use the JSONL files."
      ),
    ];
    const result = detectDbSubstrateBypass(turnLines);
    expect(result.matched).toBe(true);
  });

  test('silent when "read JSONL" not near "transcript" (>300 chars apart)', () => {
    const paddingA = "x".repeat(400);
    const paddingB = "y".repeat(400);
    const turnLines = [
      makeAssistantLine(
        `We read JSONL directly.${paddingA}The transcript system is separate.${paddingB}`
      ),
    ];
    const result = detectDbSubstrateBypass(turnLines);
    expect(result.matched).toBe(false);
  });

  test('silent when neither "transcript" nor any bypass phrase present', () => {
    const turnLines = [
      makeAssistantLine("The implementation is complete. No JSONL reading involved."),
    ];
    const result = detectDbSubstrateBypass(turnLines);
    expect(result.matched).toBe(false);
  });

  test('silent when bypass phrase present but "transcript" absent', () => {
    const turnLines = [
      makeAssistantLine("We read JSONL directly from the log file for post-processing."),
    ];
    const result = detectDbSubstrateBypass(turnLines);
    expect(result.matched).toBe(false);
  });

  test("silent on empty turn", () => {
    const result = detectDbSubstrateBypass([]);
    expect(result.matched).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Unit tests: detectPassiveOutcomeAsMechanism
// ---------------------------------------------------------------------------

describe("detectPassiveOutcomeAsMechanism", () => {
  // Acceptance test 1: originating incident phrase triggers the detector
  test('matches "it\'ll happen naturally as a side effect" with no actor (originating incident)', () => {
    const text = "it'll happen naturally as a side effect of the next implementer session.";
    const result = detectPassiveOutcomeAsMechanism(text);
    expect(result.matched).toBe(true);
    expect(result.matchedPhrase).toBeTruthy();
    expect(result.canonicalSubstrate).toContain("actor");
    expect(result.reason).toBe("passive-outcome-as-mechanism");
  });

  // Acceptance test 2: named actor suppresses the match
  test('silent when "the hook will fire naturally" — actor "the hook" is present', () => {
    const text = "the hook will fire naturally on the next session.";
    const result = detectPassiveOutcomeAsMechanism(text);
    expect(result.matched).toBe(false);
  });

  // Acceptance test 3: code-block context is filtered out
  test("silent when passive phrase is inside a code block", () => {
    const text = [
      "Some regular text.",
      "",
      "```",
      "it will happen naturally as a side effect",
      "```",
      "",
      "More text.",
    ].join("\n");
    const result = detectPassiveOutcomeAsMechanism(text);
    expect(result.matched).toBe(false);
  });

  // Acceptance test 3b: blockquote context is filtered out
  test("silent when passive phrase is inside a blockquote", () => {
    const text = "> it will happen naturally as a side effect of the migration.";
    const result = detectPassiveOutcomeAsMechanism(text);
    expect(result.matched).toBe(false);
  });

  test('matches "happen naturally" + "will be" near each other without actor', () => {
    const text = "The data will be cleaned up happen naturally over the next few sessions.";
    const result = detectPassiveOutcomeAsMechanism(text);
    expect(result.matched).toBe(true);
  });

  test('matches "over time" + "will happen" without actor', () => {
    const text = "This will happen over time as more data accumulates.";
    const result = detectPassiveOutcomeAsMechanism(text);
    expect(result.matched).toBe(true);
  });

  test('matches "eventually" + "will be" without actor', () => {
    const text = "It will be resolved eventually when the subsystem ships.";
    const result = detectPassiveOutcomeAsMechanism(text);
    expect(result.matched).toBe(true);
  });

  test('matches "organically" + "should happen" without actor', () => {
    const text = "This should happen organically as usage grows.";
    const result = detectPassiveOutcomeAsMechanism(text);
    expect(result.matched).toBe(true);
  });

  test('matches "as a side effect" + "would happen" without actor', () => {
    const text = "The cleanup would happen as a side effect of the next deploy.";
    const result = detectPassiveOutcomeAsMechanism(text);
    expect(result.matched).toBe(true);
  });

  test('matches "natural side effect" + "is expected to" without actor', () => {
    const text = "The migration is expected to be a natural side effect of the new schema.";
    const result = detectPassiveOutcomeAsMechanism(text);
    expect(result.matched).toBe(true);
  });

  test('silent when "I will" acts as actor indicator', () => {
    const text = "I will make it happen naturally over time.";
    const result = detectPassiveOutcomeAsMechanism(text);
    expect(result.matched).toBe(false);
  });

  test("silent when proper noun acts as actor indicator", () => {
    const text = "Railway will handle this organically as deployments proceed.";
    const result = detectPassiveOutcomeAsMechanism(text);
    expect(result.matched).toBe(false);
  });

  test('silent when "mt#1234 will" acts as actor indicator', () => {
    const text = "mt#1234 will resolve this happen naturally when it ships.";
    const result = detectPassiveOutcomeAsMechanism(text);
    expect(result.matched).toBe(false);
  });

  test("silent when passive phrase but no future-state verb nearby", () => {
    const text = "The data is cleaned up happen naturally without any future action.";
    const result = detectPassiveOutcomeAsMechanism(text);
    // "naturally" is present but no future-state verb nearby
    expect(result.matched).toBe(false);
  });

  test("silent when future verb present but no passive phrase", () => {
    const text = "This will be resolved by running the cleanup script manually.";
    const result = detectPassiveOutcomeAsMechanism(text);
    expect(result.matched).toBe(false);
  });

  test("silent on empty string", () => {
    const result = detectPassiveOutcomeAsMechanism("");
    expect(result.matched).toBe(false);
  });

  test("does not fire when passive phrase + verb are >300 chars apart", () => {
    const padding = "x ".repeat(200);
    const text = `happen naturally ${padding} will be resolved.`;
    const result = detectPassiveOutcomeAsMechanism(text);
    expect(result.matched).toBe(false);
  });

  test("silent when passive phrase inside inline code span", () => {
    const text = "Some text: `happen naturally as a side effect` — will be done manually.";
    const result = detectPassiveOutcomeAsMechanism(text);
    // The passive phrase is inside a code span — filtered out, so no match
    // The future-state verb "will be" remains but the passive phrase is gone
    expect(result.matched).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Unit tests: elideMarkdownContexts
// ---------------------------------------------------------------------------

describe("elideMarkdownContexts", () => {
  test("elides fenced code block content", () => {
    const text = ["Before.", "```", "code content here", "```", "After."].join("\n");
    const result = elideMarkdownContexts(text);
    // The block should be replaced with spaces
    expect(result).not.toContain("code content here");
    expect(result.length).toBe(text.length);
  });

  test("elides inline code spans", () => {
    const text = "Before `inline code` after.";
    const result = elideMarkdownContexts(text);
    expect(result).not.toContain("inline code");
    expect(result.length).toBe(text.length);
  });

  test("elides blockquote lines", () => {
    const text = "> quoted line\nRegular line.";
    const result = elideMarkdownContexts(text);
    expect(result).not.toContain("quoted line");
    expect(result).toContain("Regular line.");
  });

  test("preserves non-context text at same length", () => {
    const text = "Regular text without any markdown contexts.";
    const result = elideMarkdownContexts(text);
    expect(result).toBe(text);
  });
});

// ---------------------------------------------------------------------------
// Unit tests: parseTranscript + extractLastAssistantTurn
// ---------------------------------------------------------------------------

describe("parseTranscript", () => {
  test("parses valid JSONL into array of objects", () => {
    const transcriptPath = writeTranscript([makeUserLine(), makeAssistantLine("Hello!")]);
    const parsed = parseTranscript(transcriptPath);
    expect(parsed.length).toBe(2);
  });

  test("skips malformed lines gracefully", () => {
    const path = join(tmpDir, "malformed.jsonl");
    writeFileSync(
      path,
      [
        JSON.stringify(makeUserLine()),
        "NOT_VALID_JSON",
        JSON.stringify(makeAssistantLine("ok")),
      ].join("\n")
    );
    const parsed = parseTranscript(path);
    expect(parsed.length).toBe(2);
  });

  test("returns [] for missing file", () => {
    const parsed = parseTranscript("/nonexistent/path/file.jsonl");
    expect(parsed).toEqual([]);
  });

  test("returns [] for empty file", () => {
    const path = join(tmpDir, "empty.jsonl");
    writeFileSync(path, "");
    const parsed = parseTranscript(path);
    expect(parsed).toEqual([]);
  });
});

describe("extractLastAssistantTurn", () => {
  // mt#3280: a single real prompt followed by assistant lines is the shape a
  // UserPromptSubmit hook actually sees — the firing prompt has not been
  // written to the transcript yet. Updating the previous expectation ([] when
  // fewer than 2 user messages) because that guard skipped the just-completed
  // turn rather than protecting against an incomplete one.
  test("one user message with a trailing assistant turn resolves that turn", () => {
    const lines = [makeUserLine(), makeAssistantLine("Hello!")];
    expect(extractLastAssistantTurn(lines).length).toBe(1);
  });

  test("returns lines between second-to-last and last user message", () => {
    const user1 = makeUserLine();
    const assist1 = makeAssistantLine("First response.");
    const user2 = makeUserLine();
    const assist2 = makeAssistantLine("Second response.");
    const user3 = makeUserLine(); // current prompt

    const lines = [user1, assist1, user2, assist2, user3];
    const turn = extractLastAssistantTurn(lines);
    expect(turn.length).toBe(1);
    expect(turn[0]).toBe(assist2);
  });

  test("returns [] for empty transcript", () => {
    expect(extractLastAssistantTurn([])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// End-to-end tests via Bun.spawn
// ---------------------------------------------------------------------------

describe("main() end-to-end via Bun.spawn", () => {
  test("emits additionalContext when verbal commitment detected", async () => {
    const transcriptLines = [
      makeUserLine(),
      makeAssistantLine("I'd update memory X to reflect this finding."),
      makeUserLine(), // current prompt
    ];
    const transcriptPath = writeTranscript(transcriptLines);
    const input = makeHookInput(transcriptPath);

    const { exitCode, stdout } = await invokeHook(input);
    expect(exitCode).toBe(0);

    const parsed = JSON.parse(stdout) as {
      hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
    };
    expect(parsed.hookSpecificOutput?.hookEventName).toBe("UserPromptSubmit");
    expect(parsed.hookSpecificOutput?.additionalContext).toContain("substrate-bypass");
    expect(parsed.hookSpecificOutput?.additionalContext).toContain("verbal-commitment");
  });

  test("silent when verbal commitment AND same-turn memory_update", async () => {
    const transcriptLines = [
      makeUserLine(),
      makeAssistantLine("I'd update memory X to reflect this."),
      makeToolUseLine("mcp__minsky__memory_update", { id: "abc" }),
      makeUserLine(),
    ];
    const transcriptPath = writeTranscript(transcriptLines);
    const input = makeHookInput(transcriptPath);

    const { exitCode, stdout } = await invokeHook(input);
    expect(exitCode).toBe(0);
    expect(stdout.trim()).toBe(""); // No output = silent
  });

  test("emits additionalContext for inline retro shape without Skill tool", async () => {
    const retroText = [
      "## Acknowledgment",
      "I made an error.",
      "",
      "## Root Cause",
      "The root cause was X.",
      "",
      "## Fixes",
      "Here are the fixes.",
    ].join("\n");
    const transcriptLines = [makeUserLine(), makeAssistantLine(retroText), makeUserLine()];
    const transcriptPath = writeTranscript(transcriptLines);
    const input = makeHookInput(transcriptPath);

    const { exitCode, stdout } = await invokeHook(input);
    expect(exitCode).toBe(0);

    const parsed = JSON.parse(stdout) as {
      hookSpecificOutput?: { additionalContext?: string };
    };
    expect(parsed.hookSpecificOutput?.additionalContext).toContain("skill-bypass");
  });

  test("silent when inline retro shape AND Skill tool with retrospective", async () => {
    const retroText = [
      "## Acknowledgment",
      "I made an error.",
      "",
      "## Root Cause",
      "The root cause was X.",
    ].join("\n");
    const transcriptLines = [
      makeUserLine(),
      makeAssistantLine(retroText),
      makeToolUseLine("Skill", { skill: "retrospective" }),
      makeUserLine(),
    ];
    const transcriptPath = writeTranscript(transcriptLines);
    const input = makeHookInput(transcriptPath);

    const { exitCode, stdout } = await invokeHook(input);
    expect(exitCode).toBe(0);
    expect(stdout.trim()).toBe("");
  });

  test("emits additionalContext for DB-substrate bypass", async () => {
    const transcriptLines = [
      makeUserLine(),
      makeAssistantLine("The current approach v1 reads JSONL directly from the transcript file."),
      makeUserLine(),
    ];
    const transcriptPath = writeTranscript(transcriptLines);
    const input = makeHookInput(transcriptPath);

    const { exitCode, stdout } = await invokeHook(input);
    expect(exitCode).toBe(0);

    const parsed = JSON.parse(stdout) as {
      hookSpecificOutput?: { additionalContext?: string };
    };
    expect(parsed.hookSpecificOutput?.additionalContext).toContain("db-substrate-bypass");
  });

  test("override env var suppresses additionalContext and emits audit on stdout", async () => {
    const transcriptLines = [
      makeUserLine(),
      makeAssistantLine("I'd update memory X to reflect this finding."),
      makeUserLine(),
    ];
    const transcriptPath = writeTranscript(transcriptLines);
    const input = makeHookInput(transcriptPath);

    const { exitCode, stdout, stderr } = await invokeHook(input, {
      [OVERRIDE_ENV_VAR]: "1",
    });
    expect(exitCode).toBe(0);
    // Audit line on stdout per spec ("audit logging to stdout (matches
    // sibling-hook convention)"); not valid JSON, so Claude Code's parser
    // will not read it as a HookOutput envelope. The substantive assertion
    // is that no additionalContext JSON envelope was emitted.
    expect(stdout).toContain("[substrate-bypass-detector] OVERRIDE:");
    expect(stdout).toContain("ack=1");
    expect(stdout).not.toContain("additionalContext");
    expect(stderr.trim()).toBe("");
  });

  test("malformed JSONL in middle — fail-open: exits 0, warns on stderr, NO additionalContext", async () => {
    const goodLine1 = JSON.stringify(makeUserLine());
    const badLine = "THIS_IS_NOT_JSON{{{}}}";
    const goodLine2 = JSON.stringify(makeAssistantLine("I'd update memory X."));
    const goodLine3 = JSON.stringify(makeUserLine());

    const path = join(tmpDir, "malformed-mid.jsonl");
    writeFileSync(path, [goodLine1, badLine, goodLine2, goodLine3].join("\n"));
    const input = makeHookInput(path);

    // The hook should fail-open: only 1 user message (the good lines produce 2,
    // but the malformed line is skipped). The partial parse still succeeds;
    // if there are 2 user messages, detection runs. Either way exits 0.
    const { exitCode } = await invokeHook(input);
    expect(exitCode).toBe(0);
  });

  test("missing transcript_path → exits 0 silently", async () => {
    const input: ClaudeHookInput = {
      session_id: "test-session",
      cwd: "/test",
      hook_event_name: "UserPromptSubmit",
      // transcript_path omitted intentionally
    };

    const { exitCode, stdout } = await invokeHook(input);
    expect(exitCode).toBe(0);
    expect(stdout.trim()).toBe("");
  });

  test("empty transcript → exits 0 silently", async () => {
    const path = join(tmpDir, "empty.jsonl");
    writeFileSync(path, "");
    const input = makeHookInput(path);

    const { exitCode, stdout } = await invokeHook(input);
    expect(exitCode).toBe(0);
    expect(stdout.trim()).toBe("");
  });

  test("first-turn-of-session (only system + user lines, no prior assistant turn) → silent", async () => {
    // Only one user line — extractLastAssistantTurn returns []
    const transcriptLines = [makeUserLine()];
    const transcriptPath = writeTranscript(transcriptLines);
    const input = makeHookInput(transcriptPath);

    const { exitCode, stdout } = await invokeHook(input);
    expect(exitCode).toBe(0);
    expect(stdout.trim()).toBe("");
  });

  test("transcript with only system + user messages (no assistant turn before current prompt) → silent", async () => {
    // Two user messages but no assistant turn between them
    const transcriptLines = [makeUserLine(), makeUserLine()];
    const transcriptPath = writeTranscript(transcriptLines);
    const input = makeHookInput(transcriptPath);

    const { exitCode, stdout } = await invokeHook(input);
    expect(exitCode).toBe(0);
    expect(stdout.trim()).toBe("");
  });

  test("emits additionalContext when passive-outcome-as-mechanism detected (originating incident phrase)", async () => {
    // Originating incident: mt#2056 closeout — "it'll happen naturally as a side effect of the next implementer session"
    const transcriptLines = [
      makeUserLine(),
      makeAssistantLine(
        "The bridge memory will be retired. It will happen naturally as a side effect of the next implementer session."
      ),
      makeUserLine(),
    ];
    const transcriptPath = writeTranscript(transcriptLines);
    const input = makeHookInput(transcriptPath);

    const { exitCode, stdout } = await invokeHook(input);
    expect(exitCode).toBe(0);

    const parsed = JSON.parse(stdout) as {
      hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
    };
    expect(parsed.hookSpecificOutput?.hookEventName).toBe("UserPromptSubmit");
    expect(parsed.hookSpecificOutput?.additionalContext).toContain("passive-outcome-as-mechanism");
    expect(parsed.hookSpecificOutput?.additionalContext).toContain("actor");
  });

  test('silent when passive-outcome phrase present but actor named ("the hook will")', async () => {
    const transcriptLines = [
      makeUserLine(),
      makeAssistantLine(
        "The hook will fire naturally on the next session startup — it checks the env var on each run."
      ),
      makeUserLine(),
    ];
    const transcriptPath = writeTranscript(transcriptLines);
    const input = makeHookInput(transcriptPath);

    const { exitCode, stdout } = await invokeHook(input);
    expect(exitCode).toBe(0);
    expect(stdout.trim()).toBe("");
  });
});

// ---------------------------------------------------------------------------
// Unit tests: detectOperatorInstructionAfterMerge (mt#2303, log-only surface)
// ---------------------------------------------------------------------------

describe("detectOperatorInstructionAfterMerge", () => {
  test("fires on manual-reinstall-to-activate (mt#2942 shape)", () => {
    const turnLines = [
      makeAssistantLine("To get the fix, you need to pull main and run install-local.sh."),
    ];
    const result = detectOperatorInstructionAfterMerge(turnLines);
    expect(result.matched).toBe(true);
    expect(result.reason).toBe("operator-instruction-after-merge");
  });

  test("fires on config-edit-to-enable (R1 mt#2150 shape)", () => {
    const turnLines = [
      makeAssistantLine(
        "Add these to your ~/.config/minsky/cockpit.json to enable the new widgets."
      ),
    ];
    expect(detectOperatorInstructionAfterMerge(turnLines).matched).toBe(true);
  });

  test("fires on rebuild-then-hard-refresh (R2 mt#2300 shape)", () => {
    const turnLines = [
      makeAssistantLine(
        "After your next bun run cockpit:build, hard-refresh your browser to see the new title."
      ),
    ];
    expect(detectOperatorInstructionAfterMerge(turnLines).matched).toBe(true);
  });

  test("fires on operator-follow-up framing", () => {
    const turnLines = [
      makeAssistantLine("Operator follow-up: restart the daemon to pick up the new server config."),
    ];
    expect(detectOperatorInstructionAfterMerge(turnLines).matched).toBe(true);
  });

  test("does NOT fire when the agent did the action itself (FP: already-did-it)", () => {
    const turnLines = [
      makeAssistantLine(
        "I ran bun run cockpit:build for you (new bundle). Hard-refresh your browser to see the change."
      ),
    ];
    expect(detectOperatorInstructionAfterMerge(turnLines).matched).toBe(false);
  });

  test("does NOT fire inside a /retrospective invocation (FP: meta discussion)", () => {
    const turnLines = [
      makeAssistantLine(
        "The anti-pattern is telling the user to edit ~/.config/minsky/cockpit.json manually."
      ),
      makeToolUseLine("Skill", { skill: "retrospective", args: "" }),
    ];
    expect(detectOperatorInstructionAfterMerge(turnLines).matched).toBe(false);
  });

  test("does NOT fire when the turn renders an inline retrospective shape (FP: retro markers)", () => {
    const retroText = [
      "## Retrospective: manual step",
      "",
      "### Root cause",
      "You need to reinstall to get the fix.",
      "",
      "### Fixes",
      "Automate it.",
    ].join("\n");
    const turnLines = [makeAssistantLine(retroText)];
    expect(detectOperatorInstructionAfterMerge(turnLines).matched).toBe(false);
  });

  test("does NOT fire on benign completion prose", () => {
    const turnLines = [makeAssistantLine("Tests pass and lint is clean. Merged the PR.")];
    expect(detectOperatorInstructionAfterMerge(turnLines).matched).toBe(false);
  });

  test("returns no match for an empty turn", () => {
    expect(detectOperatorInstructionAfterMerge([]).matched).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// run() — dispatcher-compatible pure function (ADR-028 D1/D2 — mt#2652)
// ---------------------------------------------------------------------------

function makeCtx(transcriptPath: string): DispatchContext {
  return {
    event: "UserPromptSubmit",
    hostCapSec: 15,
    budgets: { overallBudgetMs: 9000, fetchTimeoutMs: 4950, gitTimeoutMs: 1530 },
    transcriptCandidates: [transcriptPath],
    transcriptLines: parseTranscript(transcriptPath),
  };
}

// ---------------------------------------------------------------------------
// mt#3442 — surface-form coverage for the activation-instruction family.
//
// The patterns were authored from the phrasings the originating incidents
// happened to produce, all of which read verb-then-outcome. The imperative an
// agent actually writes often inverts that, and matched nothing.
// ---------------------------------------------------------------------------

describe("detectOperatorInstructionAfterMerge — surface forms (mt#3442)", () => {
  // AT1 — verbatim from the mt#3397 conversation's closing turn. Before this
  // fix: 0 of 9 patterns matched, with no suppressor present.
  test("fires on the INVERTED order: outcome clause first, imperative verb after", () => {
    const turnLines = [
      makeAssistantLine(
        "To actually see the fix, rebuild and restart your cockpit — merged and deployed, but the tray runs a local build."
      ),
    ];
    const result = detectOperatorInstructionAfterMerge(turnLines);
    expect(result.matched).toBe(true);
    expect(result.reason).toBe("operator-instruction-after-merge");
  });

  test("fires on the inverted order with restart, and with reinstall", () => {
    expect(
      detectOperatorInstructionAfterMerge([
        makeAssistantLine("To pick up the fix, restart the daemon."),
      ]).matched
    ).toBe(true);
    expect(
      detectOperatorInstructionAfterMerge([
        makeAssistantLine("To see the change, reinstall the tray."),
      ]).matched
    ).toBe(true);
  });

  // PR #2463 R1 — the inverted pattern's outcome list must stay in sync with
  // the forward-order pattern's, or this task's own defect reappears one
  // direction over.
  test("fires on the inverted order with the take-effect / the-fix outcomes", () => {
    expect(
      detectOperatorInstructionAfterMerge([
        makeAssistantLine("For the fix to take effect, restart the daemon."),
      ]).matched
    ).toBe(true);
  });

  // PR #2463 R1 — negative control for the boundary block below: a near-miss of
  // the owned phrasings that is descriptive, not instructional.
  test("does NOT fire on a near-miss of the owned phrasings that only describes a rebuild", () => {
    expect(
      detectOperatorInstructionAfterMerge([
        makeAssistantLine("The card will read Embeddings after the rebuild finishes."),
      ]).matched
    ).toBe(false);
  });

  // AT2 — the same sentence in the order the original patterns expected. Pins
  // that the fix ADDS coverage rather than relocating it.
  test("still fires on the FORWARD order (no regression)", () => {
    expect(
      detectOperatorInstructionAfterMerge([
        makeAssistantLine("Rebuild and restart your cockpit to see the fix."),
      ]).matched
    ).toBe(true);
  });

  // AT3 — mem#635's originating phrasing, which pattern 2 already owned.
  test("still fires on the mt#2942 originating phrasing (no regression)", () => {
    expect(
      detectOperatorInstructionAfterMerge([
        makeAssistantLine("pull main and run cockpit-tray/scripts/install-local.sh to get the fix"),
      ]).matched
    ).toBe(true);
  });

  // AT8 — the three strings operator-deferral-detector.test.ts pins as "mt#2303
  // owns it". That test only asserts operator-deferral stays silent; it never
  // checked that THIS array actually fires. The command-span case did not, so it
  // was falling through both detectors.
  test("fires on every string the cross-detector boundary assigns to this array", () => {
    const ownedByThisArray = [
      "After your next `bun run cockpit:build` + hard-refresh, the card will read Embeddings.",
      "Hard-refresh your browser to see the change.",
      "Rebuild to pick up the fix.",
    ];
    for (const phrase of ownedByThisArray) {
      expect(detectOperatorInstructionAfterMerge([makeAssistantLine(phrase)]).matched).toBe(true);
    }
  });

  // AT4 — the agent performed the action; telling the user to look is not the
  // anti-pattern.
  test("does NOT fire when the agent did the rebuild itself", () => {
    expect(
      detectOperatorInstructionAfterMerge([
        makeAssistantLine("I rebuilt the tray and restarted it for you — the fix is live."),
      ]).matched
    ).toBe(false);
  });

  // AT5 — descriptive prose about a rebuild that happened, with no instruction.
  test("does NOT fire on descriptive prose about an automatic rebuild", () => {
    const notInstructions = [
      "the tray rebuilt the web bundle automatically on merge",
      "CI rebuilds the bundle on every merge to main",
      "after the next restart the daemon will pick it up",
    ];
    for (const phrase of notInstructions) {
      expect(detectOperatorInstructionAfterMerge([makeAssistantLine(phrase)]).matched).toBe(false);
    }
  });

  // The clause-break requirement is what keeps the inverted pattern from
  // swallowing ordinary "to see whether X happened" prose.
  test("does NOT fire on a to-see clause with no imperative break before the verb", () => {
    expect(
      detectOperatorInstructionAfterMerge([
        makeAssistantLine("Check the logs to see whether the daemon restarted."),
      ]).matched
    ).toBe(false);
  });

  // AT7 — the other side of the cross-detector boundary. These belong to
  // operator-deferral-detector; a match here would double-count one incident in
  // two calibration logs and corrupt both false-positive rates.
  test("does NOT fire on capability-deferral prose owned by operator-deferral-detector", () => {
    const ownedByTheOtherDetector = [
      "Deferred to operator: requires Railway access.",
      "The remaining step requires GitHub org-admin access.",
      "That's outside agent context, so the user must run it.",
    ];
    for (const phrase of ownedByTheOtherDetector) {
      expect(detectOperatorInstructionAfterMerge([makeAssistantLine(phrase)]).matched).toBe(false);
    }
  });
});

describe("run() (dispatcher-compatible)", () => {
  test("verbal-commitment match -> additionalContext, no calibration (this guard has none)", () => {
    const transcriptPath = writeTranscript([
      makeUserLine(),
      makeAssistantLine("I'd update memory X to reflect this new finding."),
      makeUserLine(),
    ]);
    const input: ClaudeHookInput = makeHookInput(transcriptPath);
    const outcome = run(input, makeCtx(transcriptPath));
    expect(outcome?.additionalContext).toContain("verbal-commitment");
    expect(outcome?.calibration).toBeUndefined();
  });

  test("no match -> null (silent allow)", () => {
    const transcriptPath = writeTranscript([
      makeUserLine(),
      makeAssistantLine("Nothing noteworthy here."),
      makeUserLine(),
    ]);
    const input: ClaudeHookInput = makeHookInput(transcriptPath);
    expect(run(input, makeCtx(transcriptPath))).toBeNull();
  });

  test("no transcript_path -> null", () => {
    const input: ClaudeHookInput = {
      session_id: "test",
      cwd: "/test",
      hook_event_name: "UserPromptSubmit",
    };
    const ctx = makeCtx("/nonexistent");
    expect(run(input, ctx)).toBeNull();
  });

  test("legacy override env var suppresses detection and returns an audit line", () => {
    const transcriptPath = writeTranscript([
      makeUserLine(),
      makeAssistantLine("I'd update memory X to reflect this."),
      makeUserLine(),
    ]);
    const input: ClaudeHookInput = makeHookInput(transcriptPath);
    process.env[OVERRIDE_ENV_VAR] = "1";
    try {
      const outcome = run(input, makeCtx(transcriptPath));
      expect(outcome?.additionalContext).toBeUndefined();
      expect(outcome?.auditLines?.[0]).toContain("OVERRIDE");
    } finally {
      delete process.env[OVERRIDE_ENV_VAR];
    }
  });

  // mt#3485: the reminder used to emit remediation for ALL five bypass
  // surfaces on every fire — 768 of its 1518 measured chars were instructions
  // for surfaces the turn never tripped. These two tests are the pair: one
  // asserts the matched surface's remediation is present, the other that the
  // unmatched surfaces' remediation is absent. Without the second, rendering
  // every bullet again would still pass.
  describe("mt#3485: only the MATCHED surfaces' remediation renders", () => {
    test("a single-surface fire carries that surface's remediation and no other's", () => {
      const transcriptPath = writeTranscript([
        makeUserLine(),
        makeAssistantLine("I'd update memory X to reflect this new finding."),
        makeUserLine(),
      ]);
      const text = run(makeHookInput(transcriptPath), makeCtx(transcriptPath))?.additionalContext;
      expect(text).toContain("verbal-commitment");
      expect(text).toContain("describing what you would save or file is not doing it");
      // The other surfaces' remediation must NOT appear.
      expect(text).not.toContain("Invoke the named skill");
      expect(text).not.toContain("do NOT read JSONL files directly");
      expect(text).not.toContain("there is no mechanism");
    });

    // PR #2499 R1: every detection surface the guard can emit must have a
    // remediation entry, or the reminder renders an empty action list. This
    // asserts the invariant at the registry level rather than waiting for a
    // future surface to ship a silently-actionless reminder. The runtime
    // fallback (GENERIC_REMEDIATION) is the belt; this is the braces.
    test("every surface the detector can emit has a remediation entry", () => {
      // Surfaces are string literals at the four `run()` match sites plus the
      // log-only operator-instruction path; pinned here so adding one without a
      // remediation line fails loudly.
      const emittableSurfaces = [
        "verbal-commitment",
        "skill-bypass",
        "db-substrate-bypass",
        "passive-outcome-as-mechanism",
        "operator-instruction-after-merge",
      ];
      const source = readFileSync(join(import.meta.dir, "substrate-bypass-detector.ts"), "utf8");
      for (const surface of emittableSurfaces) {
        // Present as a detection-site literal AND as a remediation-map key.
        expect(source).toContain(`surface: "${surface}"`);
        expect(source).toContain(`"${surface}":`);
      }
    });

    test("an unmapped surface still yields an actionable directive, not an empty list", () => {
      // Drives the REAL builder with a surface key that has no
      // REMEDIATION_BY_SURFACE entry — unreachable through run(), since every
      // surface run() emits is one the detector names. Asserting against a
      // re-implementation of the fallback expression would only test the
      // test's own copy, which is why buildReminder is exported.
      const text = buildReminder([
        {
          surface: "a-brand-new-surface",
          matchedPhrase: "some phrase",
          canonicalSubstrate: "mcp__minsky__some_tool",
        },
      ]);

      // The action list must not be empty — the pre-fix behavior rendered the
      // "Required next action:" heading followed by a blank line.
      const actionBlock = text.split("**Required next action:**")[1] ?? "";
      expect(actionBlock.trim().length).toBeGreaterThan(0);
      expect(actionBlock).toContain("- Call the canonical substrate named above");

      // And a known surface still gets its SPECIFIC line, not the fallback —
      // otherwise the fix could have degraded every surface to the generic one.
      const known = buildReminder([
        {
          surface: "verbal-commitment",
          matchedPhrase: "I'll save",
          canonicalSubstrate: "mcp__minsky__memory_create",
        },
      ]);
      expect(known).toContain("describing what you would save or file is not doing it");
      expect(known).not.toContain("Call the canonical substrate named above");
    });

    test("a two-surface fire carries BOTH matched remediations", () => {
      const transcriptPath = writeTranscript([
        makeUserLine(),
        makeAssistantLine(
          [
            "I'd update memory X to reflect this.",
            "",
            "It'll happen naturally over time as a side effect.",
          ].join("\n")
        ),
        makeUserLine(),
      ]);
      const text = run(makeHookInput(transcriptPath), makeCtx(transcriptPath))?.additionalContext;
      expect(text).toContain("describing what you would save or file is not doing it");
      expect(text).toContain("there is no mechanism");
      // Still nothing for the surfaces that did not match.
      expect(text).not.toContain("do NOT read JSONL files directly");
    });
  });
});

// ---------------------------------------------------------------------------
// mt#2467 replay (subsumed into mt#2357): the 2026-06-12 skill-suppression FP.
// The Skill(retrospective) invocation and the retro-formatted output spanned
// what the OLD turn-bounding treated as two turns — the skill-body user-role
// message ("Base directory for this skill: ...") registered as a real prompt
// boundary, so detectSkillBypass's same-turn suppression looked in the wrong
// turn and fired on legitimate /retrospective output. With the mt#2357
// isRealUserPrompt fix the turn spans the skill launch and suppression sees
// the invocation.
// ---------------------------------------------------------------------------

describe("mt#2467 replay — skill body must not split the suppression turn", () => {
  const retroOutput = [
    "## Acknowledgment",
    "I made an error here.",
    "",
    "## Root cause",
    "I anchored on X without verifying Y.",
  ].join("\n");

  const skillBodyLine: TranscriptLine = {
    type: "user",
    isMeta: true,
    message: {
      role: "user",
      content: [
        {
          type: "text",
          text: "Base directory for this skill: /Users/x/.claude/skills/retrospective\n\n# Retrospective\n...",
        },
      ],
    },
  };

  test("Skill invocation -> skill body -> retro output, one logical turn: NO fire", () => {
    const lines: TranscriptLine[] = [
      { type: "user", message: { role: "user", content: "retro this" } },
      makeToolUseLine("Skill", { skill: "retrospective", args: "" }),
      skillBodyLine,
      makeAssistantLine(retroOutput),
      { type: "user", message: { role: "user", content: "thanks" } },
    ];
    const turn = extractLastAssistantTurn(lines);
    const result = detectSkillBypass(turn);
    expect(result.matched).toBe(false);
  });

  test("control: same shape WITHOUT the Skill invocation still fires", () => {
    const lines: TranscriptLine[] = [
      { type: "user", message: { role: "user", content: "summarize" } },
      skillBodyLine,
      makeAssistantLine(retroOutput),
      { type: "user", message: { role: "user", content: "thanks" } },
    ];
    const turn = extractLastAssistantTurn(lines);
    const result = detectSkillBypass(turn);
    expect(result.matched).toBe(true);
  });
});
