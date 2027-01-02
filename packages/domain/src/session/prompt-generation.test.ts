/**
 * Prompt-generation `intent` variant tests (mt#2865, PR #2033 R1 BLOCKING #3)
 *
 * Pins what each generated prompt contains/omits across the three `intent`
 * states — absent (default), explicit `"implementation"`, and
 * `"read-only"` — closing the review finding that the read-only intent's
 * SILENT suppression of commit/PR instructions was underdocumented and
 * untested. `harness: "claude-code"` is passed throughout to skip the
 * standalone skill-loading path entirely (no filesystem access needed —
 * `planSkillSection` returns an empty section for the native harness).
 */

import { describe, test, expect } from "bun:test";
import {
  generateSubagentPrompt,
  ENVELOPE_HEADER,
  type GeneratePromptParams,
} from "./prompt-generation";
import { SCOPED_RULES_HEADER } from "./scoped-rules";
import { extractScopeConstraintsFiles } from "../../../../.minsky/hooks/parallel-work-guard";
import { splitDispatchBrief } from "../../../../src/cockpit/web/lib/dispatch-brief";
import { DEFAULT_DISPATCH_MODEL_ID } from "../ai/dispatch-models";

const BASE_PARAMS: Omit<GeneratePromptParams, "type" | "intent"> = {
  sessionDir: "/Users/edobry/.local/state/minsky/sessions/mock-session-id",
  sessionId: "mock-session-id",
  taskId: "2865",
  instructions: "Search memory for X and report back under 300 words.",
  harness: "claude-code",
};

const COMMIT_SECTION_MARKER = "## Committing Your Work";
const CREATE_PR_SECTION_MARKER = "## Creating a Pull Request";
const READ_ONLY_BOUND_MARKER = "## Read-Only Dispatch Bound";
/** Distinguishing phrase unique to the readOnly=true Operating Envelope variant. */
const READ_ONLY_ENVELOPE_MARKER = "stop investigating new areas";
/** Distinguishing phrase unique to the readOnly=false (implementation) Operating Envelope variant. */
const IMPLEMENTATION_ENVELOPE_MARKER = "stop starting new work";

describe("generateSubagentPrompt — model threading (mt#3043)", () => {
  test("an explicit model is returned as suggestedModel", () => {
    const result = generateSubagentPrompt({
      ...BASE_PARAMS,
      type: "implementation",
      model: "fable",
    });
    expect(result.suggestedModel).toBe("fable");
  });

  test("omitting model falls back to the registry default, not a hardcoded literal", () => {
    const result = generateSubagentPrompt({ ...BASE_PARAMS, type: "implementation" });
    expect(result.suggestedModel).toBe(DEFAULT_DISPATCH_MODEL_ID);
  });

  test("the model is dispatch metadata only — it does not alter the prompt text", () => {
    const withFable = generateSubagentPrompt({
      ...BASE_PARAMS,
      type: "implementation",
      model: "fable",
    });
    const withoutModel = generateSubagentPrompt({ ...BASE_PARAMS, type: "implementation" });
    expect(withFable.prompt).toBe(withoutModel.prompt);
  });
});

describe("generateSubagentPrompt — intent absent vs explicit 'implementation'", () => {
  test("omitting intent produces a byte-identical prompt to explicit intent: 'implementation'", () => {
    const withoutIntent = generateSubagentPrompt({ ...BASE_PARAMS, type: "implementation" });
    const withExplicitImplementation = generateSubagentPrompt({
      ...BASE_PARAMS,
      type: "implementation",
      intent: "implementation",
    });
    expect(withoutIntent.prompt).toBe(withExplicitImplementation.prompt);
  });

  test("intent 'implementation' (type implementation): contains commit/PR instructions and the implementation envelope, omits the read-only-bound section", () => {
    const result = generateSubagentPrompt({
      ...BASE_PARAMS,
      type: "implementation",
      intent: "implementation",
    });
    expect(result.prompt).toContain(COMMIT_SECTION_MARKER);
    expect(result.prompt).toContain(CREATE_PR_SECTION_MARKER);
    expect(result.prompt).toContain(ENVELOPE_HEADER);
    expect(result.prompt).toContain(IMPLEMENTATION_ENVELOPE_MARKER);
    expect(result.prompt).not.toContain(READ_ONLY_ENVELOPE_MARKER);
    expect(result.prompt).not.toContain(READ_ONLY_BOUND_MARKER);
    expect(result.prompt).toMatch(/<!-- minsky:prompt:v1 sha256=[a-f0-9]{16} -->$/);
  });
});

describe("generateSubagentPrompt — intent 'read-only'", () => {
  test("type implementation + intent read-only: adds the read-only-bound section, OMITS commit/PR instructions, forces the read-only envelope", () => {
    const result = generateSubagentPrompt({
      ...BASE_PARAMS,
      type: "implementation",
      intent: "read-only",
    });
    expect(result.prompt).toContain(READ_ONLY_BOUND_MARKER);
    expect(result.prompt).not.toContain(COMMIT_SECTION_MARKER);
    expect(result.prompt).not.toContain(CREATE_PR_SECTION_MARKER);
    expect(result.prompt).toContain(READ_ONLY_ENVELOPE_MARKER);
    expect(result.prompt).not.toContain(IMPLEMENTATION_ENVELOPE_MARKER);
  });

  test("the read-only-bound section covers every changing session tool and allows a review", () => {
    const { prompt } = generateSubagentPrompt({
      ...BASE_PARAMS,
      type: "review",
      intent: "read-only",
    });
    expect(prompt).toContain(
      "DENIES every session tool that changes files, commits, this session or its pull request"
    );
    expect(prompt).toContain("Posting a review with `session_pr_review_submit` stays allowed.");
  });

  test("type refactor + intent read-only: still omits commit/PR instructions and adds the read-only-bound section", () => {
    const result = generateSubagentPrompt({
      ...BASE_PARAMS,
      type: "refactor",
      intent: "read-only",
    });
    expect(result.prompt).toContain(READ_ONLY_BOUND_MARKER);
    expect(result.prompt).not.toContain(COMMIT_SECTION_MARKER);
    expect(result.prompt).not.toContain(CREATE_PR_SECTION_MARKER);
    expect(result.prompt).toContain(READ_ONLY_ENVELOPE_MARKER);
  });

  test("type cleanup + intent read-only: still omits commit/PR instructions and adds the read-only-bound section", () => {
    const result = generateSubagentPrompt({
      ...BASE_PARAMS,
      type: "cleanup",
      intent: "read-only",
    });
    expect(result.prompt).toContain(READ_ONLY_BOUND_MARKER);
    expect(result.prompt).not.toContain(COMMIT_SECTION_MARKER);
    expect(result.prompt).not.toContain(CREATE_PR_SECTION_MARKER);
  });

  test("type review + intent read-only: additive — read-only-bound section appears alongside the existing review-only shape (which never had commit/PR instructions)", () => {
    const withoutIntent = generateSubagentPrompt({ ...BASE_PARAMS, type: "review" });
    const withReadOnlyIntent = generateSubagentPrompt({
      ...BASE_PARAMS,
      type: "review",
      intent: "read-only",
    });
    // Baseline: type "review" never had commit/PR instructions, with or without intent.
    expect(withoutIntent.prompt).not.toContain(COMMIT_SECTION_MARKER);
    expect(withReadOnlyIntent.prompt).not.toContain(COMMIT_SECTION_MARKER);
    // The read-only-bound section is a NEW addition only present when intent is explicitly declared.
    expect(withoutIntent.prompt).not.toContain(READ_ONLY_BOUND_MARKER);
    expect(withReadOnlyIntent.prompt).toContain(READ_ONLY_BOUND_MARKER);
  });

  test("omitOperatingEnvelope: true + intent read-only: no envelope of either shape, but the read-only-bound section still appears", () => {
    const result = generateSubagentPrompt({
      ...BASE_PARAMS,
      type: "implementation",
      intent: "read-only",
      omitOperatingEnvelope: true,
    });
    expect(result.prompt).toContain(READ_ONLY_BOUND_MARKER);
    expect(result.prompt).not.toContain(ENVELOPE_HEADER);
    expect(result.prompt).not.toContain(COMMIT_SECTION_MARKER);
  });
});

describe("generateSubagentPrompt — scoped rules section (mt#5784)", () => {
  const root = BASE_PARAMS.sessionDir;
  const HOOK_RULE = "guard-feedback-authoring.md";
  const MIGRATION_RULE = "migration-authoring.md";
  const rulePaths: Record<string, string> = {
    "testing-standards.md": "**/*.test.ts",
    [HOOK_RULE]: ".minsky/hooks/**",
    [MIGRATION_RULE]: "packages/domain/src/storage/migrations/**",
  };
  const params = {
    ...BASE_PARAMS,
    type: "implementation" as const,
    scopedRuleLoader: {
      listRuleFiles: () => Object.keys(rulePaths),
      readRuleFile: (_dir: string, name: string) => `---\npaths: ['${rulePaths[name]}']\n---\n`,
      fileExists: () => false,
    },
  };
  const testFile = `${root}/packages/domain/src/session/presence-activity.test.ts`;

  test("a scope with a test file names the matching rules", () => {
    const { prompt } = generateSubagentPrompt({ ...params, scope: [testFile] });
    expect(prompt).toContain(SCOPED_RULES_HEADER);
    expect(prompt).toContain("- .claude/rules/testing-standards.md");
  });

  test("a scope with only a docs file names no rule", () => {
    const { prompt } = generateSubagentPrompt({ ...params, scope: [`${root}/docs/a.md`] });
    expect(prompt).toContain(SCOPED_RULES_HEADER);
    expect(prompt).not.toContain("- .claude/rules/");
  });

  test("no scope: says rules do not load and names none", () => {
    const { prompt } = generateSubagentPrompt(params);
    expect(prompt).toContain(SCOPED_RULES_HEADER);
    expect(prompt).not.toContain("testing-standards");
  });

  test("every prompt type gets the section, including read-only ones", () => {
    for (const type of ["refactor", "review", "cleanup", "audit"] as const) {
      const { prompt } = generateSubagentPrompt({ ...params, type, scope: [testFile] });
      expect(prompt).toContain(SCOPED_RULES_HEADER);
    }
    const readOnly = generateSubagentPrompt({ ...params, intent: "read-only", scope: [testFile] });
    expect(readOnly.prompt).toContain("Read these before reviewing");
  });

  test("other harnesses get no section", () => {
    for (const harness of ["cursor", "standalone"] as const) {
      const { prompt } = generateSubagentPrompt({
        ...params,
        harness,
        scope: [testFile],
        skillLoader: { loadAgentSkillNames: () => null, loadSkillBody: () => null },
      });
      expect(prompt).not.toContain(SCOPED_RULES_HEADER);
      expect(prompt).not.toContain(".claude/rules/");
    }
  });

  test("batched prompts list only the rules for their own files", () => {
    const hooks = Array.from({ length: 30 }, (_, i) => `${root}/.minsky/hooks/h${i}.ts`);
    const sql = Array.from(
      { length: 15 },
      (_, i) => `${root}/packages/domain/src/storage/migrations/pg/${i}.sql`
    );
    const { batches } = generateSubagentPrompt({ ...params, scope: [...hooks, ...sql] });
    expect(batches?.[0]?.prompt).toContain(HOOK_RULE);
    expect(batches?.[0]?.prompt).not.toContain(MIGRATION_RULE);
    expect(batches?.[1]?.prompt).toContain(MIGRATION_RULE);
    expect(batches?.[1]?.prompt).not.toContain(HOOK_RULE);
  });

  test("the scope-section reader still returns only the scope files", () => {
    const { prompt } = generateSubagentPrompt({ ...params, scope: [testFile] });
    expect(extractScopeConstraintsFiles(prompt)).toEqual([testFile]);
    expect(extractScopeConstraintsFiles(generateSubagentPrompt(params).prompt)).toEqual([]);
  });

  test("the cockpit keeps the section in the body and still folds the envelope", () => {
    const parts = splitDispatchBrief(
      generateSubagentPrompt({ ...params, scope: [testFile] }).prompt
    );
    expect(parts.body).toContain(SCOPED_RULES_HEADER);
    expect(parts.sections.map((s) => s.heading)).toEqual([ENVELOPE_HEADER]);
    expect(parts.facts).toEqual({
      sessionId: BASE_PARAMS.sessionId,
      taskId: "mt#2865",
      readOnly: false,
    });
  });
});

describe("generateSubagentPrompt — where a read-only worker hands off (mt#5870)", () => {
  const readOnly: GeneratePromptParams[] = [
    { ...BASE_PARAMS, type: "implementation", intent: "read-only" },
    { ...BASE_PARAMS, type: "review" },
    { ...BASE_PARAMS, type: "audit" },
  ];

  test.each(readOnly)("$type: in its final message, not in a file", (params) => {
    const { prompt } = generateSubagentPrompt(params);
    expect(prompt).toContain("Put a handoff into your final message");
    expect(prompt).not.toContain("handoff.md");
  });

  test("a worker that may write keeps the handoff file", () => {
    const { prompt } = generateSubagentPrompt({ ...BASE_PARAMS, type: "implementation" });
    expect(prompt).toContain("handoff.md");
  });
});

describe("generateSubagentPrompt — a worker starts in the workspace (mt#6159)", () => {
  const WORKSPACE = "/tmp/worker-start-workspace";
  const startsFor = (scope?: string[]) => {
    const started: string[] = [];
    generateSubagentPrompt({
      sessionDir: WORKSPACE,
      sessionId: "sess-1",
      taskId: "6159",
      type: "implementation",
      instructions: "do the thing",
      harness: "claude-code",
      scope,
      workerStarting: (dir) => started.push(dir),
    });
    return started;
  };

  test("the workspace is signalled once", () => {
    expect(startsFor()).toEqual([WORKSPACE]);
  });

  test("a scope split into batches signals once", () => {
    const scope = Array.from({ length: 40 }, (_, i) => `src/file-${i}.ts`);
    expect(startsFor(scope)).toEqual([WORKSPACE]);
  });
});

describe("generateSubagentPrompt — waiting for a review (mt#6293)", () => {
  test("a worker is asked to hand back waitCommand and is not told to wait for the review", () => {
    const { prompt } = generateSubagentPrompt({ ...BASE_PARAMS, type: "implementation" });

    expect(prompt).toContain("When a result carries `waitCommand`, include it in your report.");
    expect(prompt).not.toContain("To wait for a pull request review");
    expect(prompt).not.toContain("session_pr_wait-for-review");
  });
});

describe("generateSubagentPrompt — implementation holds on commit or PR (mt#6886)", () => {
  const HOLD = "Do not commit, push, or open a pull request. Leave the workspace dirty.";
  const HOLD_QUOTE =
    "Do not commit, push, or open a pull request. Leave the workspace dirty until I review.";
  const PUBLICATION_KEEP = "Keep the generated commit, push, and pull-request steps.";

  test("implementation instructions that withhold commit, push, or a pull request are refused", () => {
    expect(() =>
      generateSubagentPrompt({
        ...BASE_PARAMS,
        type: "implementation",
        intent: "implementation",
        instructions: HOLD,
      })
    ).toThrow(/commit|push|pull request/i);
  });

  test("ordinary alternative hold phrasings are refused", () => {
    for (const instructions of [
      "Never commit.",
      "do not create a PR",
      "do not ever push",
      "do not commit or push",
    ]) {
      expect(() =>
        generateSubagentPrompt({
          ...BASE_PARAMS,
          type: "implementation",
          intent: "implementation",
          instructions,
        })
      ).toThrow(/commit|push|pull request/i);
    }
  });

  test("ordinary coordination notes still include session_commit and pull-request instructions", () => {
    const { prompt } = generateSubagentPrompt({
      ...BASE_PARAMS,
      type: "implementation",
      instructions: "Keep the change inside prompt-generation.ts and report the files you touched.",
    });
    expect(prompt).toContain(COMMIT_SECTION_MARKER);
    expect(prompt).toContain(CREATE_PR_SECTION_MARKER);
    expect(prompt).toContain("session_commit");
    expect(prompt).toContain(PUBLICATION_KEEP);
    expect(prompt).not.toContain(
      "Respect any narrower limits in the instructions above, including who runs checks, commits, or opens a pull request."
    );
  });

  test("a read-only intent prompt still omits commit and pull-request instructions", () => {
    const { prompt } = generateSubagentPrompt({
      ...BASE_PARAMS,
      type: "implementation",
      intent: "read-only",
      instructions: HOLD,
    });
    expect(prompt).not.toContain(COMMIT_SECTION_MARKER);
    expect(prompt).not.toContain(CREATE_PR_SECTION_MARKER);
    expect(prompt).not.toContain(PUBLICATION_KEEP);
  });

  test("review and audit prompts do not receive publication-keep guidance", () => {
    for (const type of ["review", "audit"] as const) {
      const { prompt } = generateSubagentPrompt({
        ...BASE_PARAMS,
        type,
        instructions: "Report findings only.",
      });
      expect(prompt).not.toContain(PUBLICATION_KEEP);
      expect(prompt).not.toContain(COMMIT_SECTION_MARKER);
    }
  });

  test("a principal-quoted hold is allowed on an implementation prompt", () => {
    const { prompt } = generateSubagentPrompt({
      ...BASE_PARAMS,
      type: "implementation",
      intent: "implementation",
      instructions: HOLD,
      principalHoldQuote: HOLD_QUOTE,
    });
    expect(prompt).toContain(HOLD_QUOTE);
    expect(prompt).toContain("Principal-authorized hold");
    expect(prompt).not.toContain(COMMIT_SECTION_MARKER);
    expect(prompt).not.toContain(CREATE_PR_SECTION_MARKER);
    expect(prompt).not.toContain(PUBLICATION_KEEP);
  });

  test("an affirmative principal quote does not authorize withholding publication", () => {
    expect(() =>
      generateSubagentPrompt({
        ...BASE_PARAMS,
        type: "implementation",
        intent: "implementation",
        instructions: "Do not commit.",
        principalHoldQuote: "Please commit the changes",
      })
    ).toThrow(/principal-quoted authorization/i);
  });

  test("an authorized push hold does not instruct session_commit", () => {
    const { prompt } = generateSubagentPrompt({
      ...BASE_PARAMS,
      type: "implementation",
      intent: "implementation",
      instructions: "Do not push.",
      principalHoldQuote: "Do not push.",
    });
    expect(prompt).toContain("Do not call `session_commit`");
    expect(prompt).not.toContain("mcp__minsky__session_commit");
  });

  test("a multi-batch authorized push hold does not instruct session_commit", () => {
    const scope = Array.from({ length: 41 }, (_, i) => `src/file-${i}.ts`);
    const result = generateSubagentPrompt({
      ...BASE_PARAMS,
      type: "implementation",
      intent: "implementation",
      instructions: "Do not push.",
      principalHoldQuote: "Do not push.",
      scope,
    });
    expect(result.batches?.length).toBeGreaterThan(1);
    const firstBatch = result.batches?.[0]?.prompt ?? "";
    expect(firstBatch).toContain("## Intermediate Commit");
    expect(firstBatch).toContain("Do not call `session_commit`");
    expect(firstBatch).not.toContain("mcp__minsky__session_commit");
  });

  test("an authorized commit hold does not leave checkpoint commit instructions", () => {
    const { prompt } = generateSubagentPrompt({
      ...BASE_PARAMS,
      type: "implementation",
      intent: "implementation",
      instructions: "Do not commit.",
      principalHoldQuote: "Do not commit.",
    });
    expect(prompt).toContain("Do not commit or push");
    expect(prompt).not.toContain("via `mcp__minsky__session_commit`");
  });

  test("an unrelated or incomplete principal quote does not authorize a hold", () => {
    expect(() =>
      generateSubagentPrompt({
        ...BASE_PARAMS,
        type: "implementation",
        intent: "implementation",
        instructions: HOLD,
        principalHoldQuote: "hello",
      })
    ).toThrow(/principal-quoted authorization/i);
    expect(() =>
      generateSubagentPrompt({
        ...BASE_PARAMS,
        type: "implementation",
        intent: "implementation",
        instructions: HOLD,
        principalHoldQuote: "Do not commit yet; I will review the diff first.",
      })
    ).toThrow(/push|pull request/i);
  });
});
