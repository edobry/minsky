import { describe, it, expect } from "bun:test";
import { dirname, basename } from "path";
import { shouldDeny } from "../../../.minsky/hooks/check-prompt-watermark";
import { splitDispatchBrief } from "../../../src/cockpit/web/lib/dispatch-brief";
import { extractMinskySessionIdFromPrompt } from "@minsky/domain/transcripts/spawn-link-writer";
import {
  generateSubagentPrompt,
  ENVELOPE_HEADER,
  PROMPT_TYPE_TO_AGENT_TYPE,
  RECOMMENDED_SKILLS_HEADER,
  EMBEDDED_SKILLS_HEADER,
  SCOPE_NOTES_HEADER,
  SCOPE_CONSTRAINTS_HEADER,
  isPathShapedScopeChunk,
  parseScopeFileList,
  type GeneratePromptParams,
  type PromptType,
  type SkillLoader,
} from "@minsky/domain/session/prompt-generation";

// Check that each branch binds its own final body, including each individual batch.
function checkWatermark(prompt: string): void {
  const body = prompt.slice(0, prompt.lastIndexOf("<!--"));
  const hash = new Bun.CryptoHasher("sha256").update(body).digest("hex").slice(0, 16);
  expect(prompt).toBe(`${body}<!-- minsky:prompt:v1 sha256=${hash} -->`);
}

const MCP_SESSION_COMMIT = "mcp__minsky__session_commit";
const MCP_SESSION_PR_CREATE = "mcp__minsky__session_pr_create";
const EXPECTED_MODEL = "sonnet";

// Default to claude-code (lean path) for the bulk of legacy tests so the
// skills are NOT embedded inline. Standalone-path tests opt in explicitly.
const baseParams: GeneratePromptParams = {
  sessionDir: "/Users/test/.local/state/minsky/sessions/abc-123",
  sessionId: "abc-123",
  taskId: "456",
  type: "implementation",
  instructions: "Add a new feature to do X.",
  harness: "claude-code",
};

describe("generated dispatches", () => {
  const generate = () => generateSubagentPrompt({ ...baseParams, type: "implementation" }).prompt;
  const denied = (prompt: string) => shouldDeny(prompt, "implementer");

  it("accepts the generated text alone or followed by the historical hook stamp", () => {
    const prompt = generate();
    expect(denied(prompt)).toBe(false);
    expect(denied(`${prompt}\n<!-- minsky:dispatch:v1 parent=x tool_use=y -->`)).toBe(false);
    expect(splitDispatchBrief(prompt).body).not.toContain("minsky:prompt:v1");
  });

  it("rejects edits before or after the marker, including duplicate markers", () => {
    const prompt = generate();
    const marker = prompt.slice(prompt.lastIndexOf("<!--"));
    for (const changed of [
      prompt.replace(baseParams.instructions, "Do something else."),
      ` ${prompt}`,
      `${prompt}\nChanged instructions`,
      `${prompt}\n${marker}`,
      `${prompt}\n<!-- minsky:dispatch:v1 parent=x tool_use=y -->\nAlso do this.`,
    ]) {
      expect(denied(changed)).toBe(true);
    }
  });
});

/** Build an in-memory SkillLoader from a fixture map. */
function makeMemoryLoader(fixture: {
  agents?: Record<string, string[]>; // agentName -> declared skill names
  skills?: Record<string, string>; // skillName -> body
}): SkillLoader {
  return {
    loadAgentSkillNames(agentType) {
      const declared = fixture.agents?.[agentType];
      return declared === undefined ? null : declared;
    },
    loadSkillBody(skillName) {
      const body = fixture.skills?.[skillName];
      return body === undefined ? null : body;
    },
  };
}

/** Loader that always returns null (simulates an empty workspace). */
const emptyLoader: SkillLoader = makeMemoryLoader({});

describe("generateSubagentPrompt", () => {
  describe("common sections", () => {
    it("includes the session directory in the prompt", () => {
      const result = generateSubagentPrompt(baseParams);
      expect(result.prompt).toContain(baseParams.sessionDir);
    });

    it("includes the task ID in the prompt header", () => {
      const result = generateSubagentPrompt(baseParams);
      expect(result.prompt).toContain("mt#456");
    });

    it("includes the caller's instructions in the prompt", () => {
      const result = generateSubagentPrompt(baseParams);
      expect(result.prompt).toContain("Add a new feature to do X.");
    });

    it("prescribes the session-scoped file tools, not absolute paths (mt#593)", () => {
      const result = generateSubagentPrompt(baseParams);
      expect(result.prompt).toContain("session_read_file");
      expect(result.prompt).toContain("session_search_replace");
      expect(result.prompt).toContain("session_write_file");
      // The fast-apply tool must be named as the non-default, not omitted —
      // omitting it invites a subagent to pick it as "the session edit tool".
      expect(result.prompt).toContain("session_edit_file");
      expect(result.prompt).toContain("NOT the default");
      // mt#6316: a worker is told the tool depends on the model provider.
      expect(result.prompt).toContain("fails when the model provider refuses or lacks its key");
      expect(result.prompt).not.toContain("MUST be absolute");
    });

    it("names the session id, so file tools can be addressed by it", () => {
      const result = generateSubagentPrompt(baseParams);
      expect(result.prompt).toContain(baseParams.sessionId);
    });

    it("keeps the session dir extractable for spawn-link writing (mt#593 regression)", () => {
      // `extractMinskySessionIdFromPrompt` recovers the Minsky session id by
      // matching `<sessionsDir>/<id>` in the dispatch prompt — the spawn-link
      // writer depends on it. The existing extraction tests use hand-written
      // prompt FIXTURES, so a change to the real header (as mt#593 made) could
      // break extraction without failing any of them. Assert against the
      // genuine generated prompt instead.
      const sessionsDir = dirname(baseParams.sessionDir);
      const result = generateSubagentPrompt(baseParams);
      expect(extractMinskySessionIdFromPrompt(result.prompt, sessionsDir)).toBe(
        basename(baseParams.sessionDir)
      );
    });
  });

  describe("implementation type", () => {
    it("includes commit instructions with sessionId", () => {
      const result = generateSubagentPrompt({ ...baseParams, type: "implementation" });
      expect(result.prompt).toContain(MCP_SESSION_COMMIT);
      expect(result.prompt).toContain(`sessionId: "${baseParams.sessionId}"`);
      expect(result.prompt).toContain("all: true");
    });

    it("includes PR instructions with task", () => {
      const result = generateSubagentPrompt({ ...baseParams, type: "implementation" });
      expect(result.prompt).toContain(MCP_SESSION_PR_CREATE);
      expect(result.prompt).toContain(`task: "mt#${baseParams.taskId}"`);
    });

    it("includes 'Do NOT merge' instruction", () => {
      const result = generateSubagentPrompt({ ...baseParams, type: "implementation" });
      expect(result.prompt).toContain("Do NOT merge the PR");
    });

    it("routes requested tests through the workspace instead of forbidding them", () => {
      const result = generateSubagentPrompt({ ...baseParams, type: "implementation" });
      expect(result.prompt).toContain("Run requested tests through mcp__minsky__session_exec");
      expect(result.prompt).not.toContain("Do NOT run Bash commands for formatting");
    });

    it("suggests sonnet as the model for implementation", () => {
      const result = generateSubagentPrompt({ ...baseParams, type: "implementation" });
      expect(result.suggestedModel).toBe(EXPECTED_MODEL);
    });

    it("emits implementer agentType for implementation", () => {
      const result = generateSubagentPrompt({ ...baseParams, type: "implementation" });
      expect(result.agentType).toBe("implementer");
    });
  });

  describe("refactor type", () => {
    it("includes coherence verification reminder", () => {
      const result = generateSubagentPrompt({ ...baseParams, type: "refactor" });
      expect(result.prompt).toContain("re-read each modified file end-to-end");
      expect(result.prompt).toContain("no stale comments, no dead exports, no orphan code");
    });

    it("includes commit and PR instructions", () => {
      const result = generateSubagentPrompt({ ...baseParams, type: "refactor" });
      expect(result.prompt).toContain(MCP_SESSION_COMMIT);
      expect(result.prompt).toContain(MCP_SESSION_PR_CREATE);
    });

    it("suggests refactorer agentType", () => {
      const result = generateSubagentPrompt({ ...baseParams, type: "refactor" });
      expect(result.agentType).toBe("refactorer");
    });

    it("suggests sonnet as the model for refactor", () => {
      const result = generateSubagentPrompt({ ...baseParams, type: "refactor" });
      expect(result.suggestedModel).toBe(EXPECTED_MODEL);
    });
  });

  describe("review type", () => {
    it("omits commit instructions", () => {
      const result = generateSubagentPrompt({ ...baseParams, type: "review" });
      expect(result.prompt).not.toContain(MCP_SESSION_COMMIT);
    });

    it("omits PR instructions", () => {
      const result = generateSubagentPrompt({ ...baseParams, type: "review" });
      expect(result.prompt).not.toContain(MCP_SESSION_PR_CREATE);
    });

    it("includes 'Report findings' instruction", () => {
      const result = generateSubagentPrompt({ ...baseParams, type: "review" });
      expect(result.prompt).toContain("Report findings as structured output");
    });

    it("includes 'Do NOT make any changes' instruction", () => {
      const result = generateSubagentPrompt({ ...baseParams, type: "review" });
      expect(result.prompt).toContain("Do NOT make any changes");
    });

    it("suggests sonnet as the model for review", () => {
      const result = generateSubagentPrompt({ ...baseParams, type: "review" });
      expect(result.suggestedModel).toBe(EXPECTED_MODEL);
    });

    it("emits reviewer agentType for review", () => {
      const result = generateSubagentPrompt({ ...baseParams, type: "review" });
      expect(result.agentType).toBe("reviewer");
    });
  });

  describe("cleanup type", () => {
    it("includes batching guidance", () => {
      const result = generateSubagentPrompt({ ...baseParams, type: "cleanup" });
      expect(result.prompt).toContain("commit after each batch of ~10 files");
    });

    it("includes commit and PR instructions", () => {
      const result = generateSubagentPrompt({ ...baseParams, type: "cleanup" });
      expect(result.prompt).toContain(MCP_SESSION_COMMIT);
      expect(result.prompt).toContain(MCP_SESSION_PR_CREATE);
    });

    it("suggests sonnet as the model for cleanup", () => {
      const result = generateSubagentPrompt({ ...baseParams, type: "cleanup" });
      expect(result.suggestedModel).toBe(EXPECTED_MODEL);
    });

    it("emits cleaner agentType for cleanup", () => {
      const result = generateSubagentPrompt({ ...baseParams, type: "cleanup" });
      expect(result.agentType).toBe("cleaner");
    });
  });

  describe("audit type", () => {
    it("omits commit instructions", () => {
      const result = generateSubagentPrompt({ ...baseParams, type: "audit" });
      expect(result.prompt).not.toContain(MCP_SESSION_COMMIT);
    });

    it("omits PR instructions", () => {
      const result = generateSubagentPrompt({ ...baseParams, type: "audit" });
      expect(result.prompt).not.toContain(MCP_SESSION_PR_CREATE);
    });

    it("includes audit instructions with Met/Not met/Not applicable format", () => {
      const result = generateSubagentPrompt({ ...baseParams, type: "audit" });
      expect(result.prompt).toContain("Audit Instructions");
      expect(result.prompt).toContain("**Met**");
      expect(result.prompt).toContain("**Not met**");
      expect(result.prompt).toContain("**Not applicable**");
    });

    it("suggests auditor agentType", () => {
      const result = generateSubagentPrompt({ ...baseParams, type: "audit" });
      expect(result.agentType).toBe("auditor");
    });

    it("suggests sonnet as the model for audit", () => {
      const result = generateSubagentPrompt({ ...baseParams, type: "audit" });
      expect(result.suggestedModel).toBe(EXPECTED_MODEL);
    });
  });

  describe("scope handling", () => {
    it("lists files in the prompt when scope is provided", () => {
      const scope = ["src/foo.ts", "src/bar.ts"];
      const result = generateSubagentPrompt({ ...baseParams, scope });
      expect(result.prompt).toContain("src/foo.ts");
      expect(result.prompt).toContain("src/bar.ts");
    });

    it("does not include scope section when scope is not provided", () => {
      const result = generateSubagentPrompt({ ...baseParams, scope: undefined });
      expect(result.prompt).not.toContain("Scope Constraints");
    });

    it("does not produce a scope warning for 40 files", () => {
      const scope = Array.from({ length: 40 }, (_, i) => `src/file${i}.ts`);
      const result = generateSubagentPrompt({ ...baseParams, scope });
      expect(result.scopeWarning).toBeUndefined();
    });

    it("produces a scope warning for more than 40 files", () => {
      const scope = Array.from({ length: 41 }, (_, i) => `src/file${i}.ts`);
      const result = generateSubagentPrompt({ ...baseParams, scope });
      expect(result.scopeWarning).toBeDefined();
      expect(result.scopeWarning).toContain("41");
    });

    it("scope warning mentions batching", () => {
      const scope = Array.from({ length: 50 }, (_, i) => `src/file${i}.ts`);
      const result = generateSubagentPrompt({ ...baseParams, scope });
      expect(result.scopeWarning).toContain("batching");
    });
  });

  describe("scope batching (>40 files)", () => {
    it("does not batch when scope is exactly 40 files", () => {
      const scope = Array.from({ length: 40 }, (_, i) => `src/file${i}.ts`);
      const result = generateSubagentPrompt({ ...baseParams, scope });
      expect(result.batches).toBeUndefined();
      expect(result.scopeWarning).toBeUndefined();
    });

    it("batches 41 files into 2 batches (30 + 11)", () => {
      const scope = Array.from({ length: 41 }, (_, i) => `src/file${i}.ts`);
      const result = generateSubagentPrompt({ ...baseParams, scope });
      expect(result.batches).toBeDefined();
      expect(result.batches?.length).toBe(2);
    });

    it("batches 90 files into 3 batches (30 + 30 + 30)", () => {
      const scope = Array.from({ length: 90 }, (_, i) => `src/file${i}.ts`);
      const result = generateSubagentPrompt({ ...baseParams, scope });
      expect(result.batches).toBeDefined();
      expect(result.batches?.length).toBe(3);
    });

    it("each batch prompt contains the correct batch number", () => {
      const scope = Array.from({ length: 41 }, (_, i) => `src/file${i}.ts`);
      const result = generateSubagentPrompt({ ...baseParams, scope });
      expect(result.batches?.[0]?.prompt).toContain("Batch 1 of 2");
      expect(result.batches?.[1]?.prompt).toContain("Batch 2 of 2");
    });

    it("each batch prompt contains only its own files in the scope section", () => {
      const scope = Array.from({ length: 41 }, (_, i) => `src/file${i}.ts`);
      const result = generateSubagentPrompt({ ...baseParams, scope });
      // Batch 1: files 0-29
      expect(result.batches?.[0]?.prompt).toContain("src/file0.ts");
      expect(result.batches?.[0]?.prompt).toContain("src/file29.ts");
      expect(result.batches?.[0]?.prompt).not.toContain("src/file30.ts");
      // Batch 2: files 30-40
      expect(result.batches?.[1]?.prompt).toContain("src/file30.ts");
      expect(result.batches?.[1]?.prompt).toContain("src/file40.ts");
      expect(result.batches?.[1]?.prompt).not.toContain("src/file0.ts");
    });

    it("non-final batches include intermediate commit instructions", () => {
      const scope = Array.from({ length: 41 }, (_, i) => `src/file${i}.ts`);
      const result = generateSubagentPrompt({ ...baseParams, scope });
      expect(result.batches?.[0]?.prompt).toContain(
        "Commit this batch before proceeding to the next"
      );
    });

    it("final batch includes full commit and PR instructions instead of intermediate", () => {
      const scope = Array.from({ length: 41 }, (_, i) => `src/file${i}.ts`);
      const result = generateSubagentPrompt({ ...baseParams, scope });
      const lastBatch = result.batches?.[result.batches.length - 1];
      expect(lastBatch?.prompt).not.toContain("Commit this batch before proceeding to the next");
      expect(lastBatch?.prompt).toContain(MCP_SESSION_PR_CREATE);
    });

    it("primary prompt matches the first batch prompt", () => {
      const scope = Array.from({ length: 41 }, (_, i) => `src/file${i}.ts`);
      const result = generateSubagentPrompt({ ...baseParams, scope });
      expect(result.batches).toBeDefined();
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      expect(result.prompt).toBe(result.batches![0]!.prompt);
    });

    it("each batch has correct batchIndex and totalBatches", () => {
      const scope = Array.from({ length: 90 }, (_, i) => `src/file${i}.ts`);
      const result = generateSubagentPrompt({ ...baseParams, scope });
      result.batches?.forEach((batch, idx) => {
        expect(batch.batchIndex).toBe(idx + 1);
        expect(batch.totalBatches).toBe(3);
      });
    });

    it("sets scopeWarning explaining the batching", () => {
      const scope = Array.from({ length: 41 }, (_, i) => `src/file${i}.ts`);
      const result = generateSubagentPrompt({ ...baseParams, scope });
      expect(result.scopeWarning).toBeDefined();
      expect(result.scopeWarning).toContain("41");
    });

    it("includes watermark in each batch prompt", () => {
      const scope = Array.from({ length: 41 }, (_, i) => `src/file${i}.ts`);
      const result = generateSubagentPrompt({ ...baseParams, scope });
      expect(result.batches).toBeDefined();
      for (const batch of result.batches ?? []) {
        checkWatermark(batch.prompt);
      }
    });

    it("each batch carries harness, agentType, and skillsEmbedded metadata", () => {
      const scope = Array.from({ length: 41 }, (_, i) => `src/file${i}.ts`);
      const result = generateSubagentPrompt({ ...baseParams, scope });
      for (const batch of result.batches ?? []) {
        expect(batch.harness).toBe("claude-code");
        expect(batch.agentType).toBe("implementer");
        expect(batch.skillsEmbedded).toEqual([]);
      }
    });
  });

  describe("watermark", () => {
    it("includes watermark in implementation prompts", () => {
      const result = generateSubagentPrompt(baseParams);
      checkWatermark(result.prompt);
    });

    it("includes watermark in refactor prompts", () => {
      const result = generateSubagentPrompt({ ...baseParams, type: "refactor" });
      checkWatermark(result.prompt);
    });

    it("includes watermark in review prompts", () => {
      const result = generateSubagentPrompt({ ...baseParams, type: "review" });
      checkWatermark(result.prompt);
    });

    it("includes watermark in cleanup prompts", () => {
      const result = generateSubagentPrompt({ ...baseParams, type: "cleanup" });
      checkWatermark(result.prompt);
    });

    it("includes watermark in audit prompts", () => {
      const result = generateSubagentPrompt({ ...baseParams, type: "audit" });
      checkWatermark(result.prompt);
    });
  });

  describe("operating envelope", () => {
    const MUTATING_TYPES = ["implementation", "refactor", "cleanup"] as const;
    const READ_ONLY_TYPES = ["review", "audit"] as const;
    const ALL_TYPES = [...MUTATING_TYPES, ...READ_ONLY_TYPES] as const;

    const EXPECTED_HANDOFF_PATH = `.minsky/sessions/${baseParams.sessionId}/handoff.md`;

    describe("default (envelope included)", () => {
      for (const type of ALL_TYPES) {
        it(`includes the envelope header for ${type}`, () => {
          const result = generateSubagentPrompt({ ...baseParams, type });
          expect(result.prompt).toContain(ENVELOPE_HEADER);
        });

        it(`includes budget-awareness framing for ${type}`, () => {
          const result = generateSubagentPrompt({ ...baseParams, type });
          expect(result.prompt).toContain("**Budget awareness.**");
          expect(result.prompt).toContain("24 and 65 tool uses");
        });

        it(`includes graceful-exit section for ${type}`, () => {
          const result = generateSubagentPrompt({ ...baseParams, type });
          expect(result.prompt).toContain("**Graceful exit.**");
        });

        it(`includes the four handoff-note fields for ${type}`, () => {
          const result = generateSubagentPrompt({ ...baseParams, type });
          expect(result.prompt).toContain("**Done:**");
          expect(result.prompt).toContain("**In progress:**");
          expect(result.prompt).toContain("**Remaining:**");
          expect(result.prompt).toContain("**Known issues:**");
        });
      }

      for (const type of MUTATING_TYPES) {
        // mt#2712: this test previously asserted the literal "wip(mt#456)"
        // commit-prefix example, but the commit-msg hook now rejects
        // `wip(...)` prefixes -- status lives in the description via a
        // `partial:` marker instead (see the generator's current template).
        // Updated to assert the current marker.
        it(`includes checkpoint cadence for ${type} (mutating)`, () => {
          const result = generateSubagentPrompt({ ...baseParams, type });
          expect(result.prompt).toContain("**Checkpoint cadence.**");
          expect(result.prompt).toContain("partial:");
        });

        it(`includes the literal handoff path for ${type}`, () => {
          const result = generateSubagentPrompt({ ...baseParams, type });
          expect(result.prompt).toContain(EXPECTED_HANDOFF_PATH);
        });

        it(`includes the handoff-path convention section for ${type}`, () => {
          const result = generateSubagentPrompt({ ...baseParams, type });
          expect(result.prompt).toContain("**Handoff path convention.**");
        });
      }

      for (const type of READ_ONLY_TYPES) {
        // mt#5870: the write gate refuses the tools that would write a handoff file.
        it(`asks for the handoff in the final message for ${type} (read-only)`, () => {
          const result = generateSubagentPrompt({ ...baseParams, type });
          expect(result.prompt).toContain("Put a handoff into your final message");
          expect(result.prompt).not.toContain(EXPECTED_HANDOFF_PATH);
        });

        it(`omits checkpoint cadence for ${type} (read-only)`, () => {
          const result = generateSubagentPrompt({ ...baseParams, type });
          expect(result.prompt).not.toContain("**Checkpoint cadence.**");
        });

        it(`omits wip(mt#...) instruction for ${type} (read-only)`, () => {
          const result = generateSubagentPrompt({ ...baseParams, type });
          expect(result.prompt).not.toContain("wip(mt#456)");
        });
      }
    });

    describe("omitOperatingEnvelope: true", () => {
      for (const type of ALL_TYPES) {
        it(`suppresses the envelope for ${type}`, () => {
          const result = generateSubagentPrompt({
            ...baseParams,
            type,
            omitOperatingEnvelope: true,
          });
          expect(result.prompt).not.toContain(ENVELOPE_HEADER);
          expect(result.prompt).not.toContain("**Budget awareness.**");
          expect(result.prompt).not.toContain("**Graceful exit.**");
          expect(result.prompt).not.toContain(EXPECTED_HANDOFF_PATH);
        });
      }
    });

    describe("rendered length", () => {
      function extractEnvelope(prompt: string): string {
        const start = prompt.indexOf(ENVELOPE_HEADER);
        expect(start).toBeGreaterThan(-1);
        // Envelope ends at the next `## ` heading or end of string
        const afterHeader = prompt.indexOf("\n## ", start + ENVELOPE_HEADER.length);
        return afterHeader === -1 ? prompt.slice(start) : prompt.slice(start, afterHeader);
      }

      for (const type of ALL_TYPES) {
        it(`rendered envelope for ${type} is <=60 lines`, () => {
          const result = generateSubagentPrompt({ ...baseParams, type });
          const envelope = extractEnvelope(result.prompt);
          const lineCount = envelope.split("\n").length;
          expect(lineCount).toBeLessThanOrEqual(60);
        });
      }
    });

    describe("batched mode", () => {
      it("includes envelope in every batch by default", () => {
        const scope = Array.from({ length: 41 }, (_, i) => `src/file${i}.ts`);
        const result = generateSubagentPrompt({ ...baseParams, scope });
        expect(result.batches).toBeDefined();
        for (const batch of result.batches ?? []) {
          expect(batch.prompt).toContain(ENVELOPE_HEADER);
        }
      });

      it("suppresses envelope in every batch when omitOperatingEnvelope: true", () => {
        const scope = Array.from({ length: 41 }, (_, i) => `src/file${i}.ts`);
        const result = generateSubagentPrompt({
          ...baseParams,
          scope,
          omitOperatingEnvelope: true,
        });
        expect(result.batches).toBeDefined();
        for (const batch of result.batches ?? []) {
          expect(batch.prompt).not.toContain(ENVELOPE_HEADER);
        }
      });
    });
  });

  describe("dual-path dispatch (mt#915)", () => {
    describe("PROMPT_TYPE_TO_AGENT_TYPE mapping", () => {
      it("maps every PromptType to a compiled agent name", () => {
        expect(PROMPT_TYPE_TO_AGENT_TYPE).toEqual({
          implementation: "implementer",
          refactor: "refactorer",
          review: "reviewer",
          cleanup: "cleaner",
          audit: "auditor",
        });
      });

      it("emits agentType for every PromptType (regardless of harness)", () => {
        const types: PromptType[] = ["implementation", "refactor", "review", "cleanup", "audit"];
        for (const type of types) {
          const result = generateSubagentPrompt({ ...baseParams, type });
          expect(result.agentType).toBe(PROMPT_TYPE_TO_AGENT_TYPE[type]);
        }
      });
    });

    describe("result-shape metadata", () => {
      it("always sets harness on the result", () => {
        const result = generateSubagentPrompt({ ...baseParams, harness: "claude-code" });
        expect(result.harness).toBe("claude-code");
      });

      it("always sets skillsEmbedded as an array (empty on lean path)", () => {
        const result = generateSubagentPrompt({ ...baseParams, harness: "claude-code" });
        expect(Array.isArray(result.skillsEmbedded)).toBe(true);
        expect(result.skillsEmbedded).toEqual([]);
      });

      it("propagates harness to each batch", () => {
        const scope = Array.from({ length: 41 }, (_, i) => `src/file${i}.ts`);
        const result = generateSubagentPrompt({
          ...baseParams,
          scope,
          harness: "standalone",
          skillLoader: emptyLoader,
        });
        for (const batch of result.batches ?? []) {
          expect(batch.harness).toBe("standalone");
        }
      });
    });

    describe("native (claude-code) path", () => {
      const nativeParams: GeneratePromptParams = { ...baseParams, harness: "claude-code" };

      it("does not embed skill content", () => {
        const result = generateSubagentPrompt(nativeParams);
        expect(result.prompt).not.toContain(EMBEDDED_SKILLS_HEADER);
        expect(result.skillsEmbedded).toEqual([]);
      });

      it("does not include the legacy /skill-name reference section", () => {
        const result = generateSubagentPrompt(nativeParams);
        expect(result.prompt).not.toContain(RECOMMENDED_SKILLS_HEADER);
        expect(result.prompt).not.toContain("/implement-task");
        expect(result.prompt).not.toContain("/prepare-pr");
      });

      it("still emits agentType so the harness can route to the subagent", () => {
        const result = generateSubagentPrompt(nativeParams);
        expect(result.agentType).toBe("implementer");
      });

      it("preserves scope, envelope, commit, and watermark sections (lean != empty)", () => {
        const result = generateSubagentPrompt({
          ...nativeParams,
          scope: ["src/foo.ts"],
        });
        expect(result.prompt).toContain("Scope Constraints");
        expect(result.prompt).toContain(ENVELOPE_HEADER);
        expect(result.prompt).toContain(MCP_SESSION_COMMIT);
        checkWatermark(result.prompt);
      });
    });

    describe("standalone path with compiled agent definition", () => {
      const SKILL_MISSING = "skill-gamma-missing";
      const standaloneLoader = makeMemoryLoader({
        agents: {
          implementer: ["skill-alpha", "skill-beta", SKILL_MISSING],
        },
        skills: {
          "skill-alpha": "Body of skill alpha goes here.",
          "skill-beta": "Body of skill beta goes here.",
          // SKILL_MISSING intentionally absent from skills map
        },
      });

      const standaloneParams: GeneratePromptParams = {
        ...baseParams,
        harness: "standalone",
        skillLoader: standaloneLoader,
      };

      it("embeds skill bodies inline under the embedded-skills header", () => {
        const result = generateSubagentPrompt(standaloneParams);
        expect(result.prompt).toContain(EMBEDDED_SKILLS_HEADER);
        expect(result.prompt).toContain("Body of skill alpha goes here.");
        expect(result.prompt).toContain("Body of skill beta goes here.");
      });

      it("reports the embedded skill names in skillsEmbedded metadata", () => {
        const result = generateSubagentPrompt(standaloneParams);
        expect(result.skillsEmbedded).toEqual(["skill-alpha", "skill-beta"]);
      });

      it("leaves out a skill the agent names that is missing on disk, and says so", () => {
        // Updating test expectation (mt#6337): the prompt did not mention the missing skill at
        // all. It still embeds nothing for it, and now names the file that was not read.
        const result = generateSubagentPrompt(standaloneParams);
        expect(result.prompt).not.toContain(`### Skill: ${SKILL_MISSING}`);
        expect(result.skillsEmbedded).not.toContain(SKILL_MISSING);
        expect(result.skillsNotEmbedded).toContain(`.claude/skills/${SKILL_MISSING}/SKILL.md`);
        expect(result.prompt).toContain(result.skillsNotEmbedded ?? "never");
      });

      it("does not also emit the legacy /skill-name reference section", () => {
        const result = generateSubagentPrompt(standaloneParams);
        expect(result.prompt).not.toContain(RECOMMENDED_SKILLS_HEADER);
      });

      it("prompt is fat: contains skill bodies and is longer than the lean prompt", () => {
        const native = generateSubagentPrompt({ ...baseParams, harness: "claude-code" });
        const fat = generateSubagentPrompt(standaloneParams);
        expect(fat.prompt.length).toBeGreaterThan(native.prompt.length);
      });
    });

    describe("standalone path without compiled agent definition (backward compat)", () => {
      const fallbackParams: GeneratePromptParams = {
        ...baseParams,
        harness: "standalone",
        skillLoader: emptyLoader,
      };

      it("falls back to the legacy /skill-name reference section", () => {
        const result = generateSubagentPrompt({ ...fallbackParams, type: "implementation" });
        expect(result.prompt).toContain(RECOMMENDED_SKILLS_HEADER);
        expect(result.prompt).toContain("/implement-task");
        expect(result.prompt).toContain("/prepare-pr");
      });

      it("does not embed skill bodies", () => {
        const result = generateSubagentPrompt({ ...fallbackParams, type: "implementation" });
        expect(result.prompt).not.toContain(EMBEDDED_SKILLS_HEADER);
      });

      it("reports skillsEmbedded as empty (references aren't embedded content)", () => {
        const result = generateSubagentPrompt({ ...fallbackParams, type: "implementation" });
        expect(result.skillsEmbedded).toEqual([]);
      });

      it("audit type emits no recommended-skills section (audit has no skills)", () => {
        const result = generateSubagentPrompt({ ...fallbackParams, type: "audit" });
        expect(result.prompt).not.toContain(RECOMMENDED_SKILLS_HEADER);
      });

      it("includes skill references for cleanup type", () => {
        const result = generateSubagentPrompt({ ...fallbackParams, type: "cleanup" });
        expect(result.prompt).toContain("/testing-guide");
      });
    });

    describe("agent declared no skills (empty array)", () => {
      const emptySkillsLoader = makeMemoryLoader({
        agents: { implementer: [] }, // agent exists but lists no skills
        skills: {},
      });

      it("falls back to legacy references when the agent declares zero skills", () => {
        const result = generateSubagentPrompt({
          ...baseParams,
          harness: "standalone",
          skillLoader: emptySkillsLoader,
        });
        // No bodies to embed → caller falls back to legacy references
        expect(result.prompt).not.toContain(EMBEDDED_SKILLS_HEADER);
        expect(result.prompt).toContain(RECOMMENDED_SKILLS_HEADER);
      });
    });
  });
});

// ---------------------------------------------------------------------------
// scope parsing + scopeNotes (mt#1279)
// ---------------------------------------------------------------------------

const SESSION_DIR = "/Users/test/.local/state/minsky/sessions/abc-123";
const ONLY_MODIFY = "Only modify the following files:";

describe("isPathShapedScopeChunk (mt#1279)", () => {
  it("accepts path-shaped chunks", () => {
    expect(isPathShapedScopeChunk("src/a.ts")).toBe(true);
    expect(isPathShapedScopeChunk("/abs/path/b.tsx")).toBe(true);
    expect(isPathShapedScopeChunk(".minsky/hooks/c.ts")).toBe(true);
    // A bare filename with an extension and no separator still reads as a path.
    expect(isPathShapedScopeChunk("README.md")).toBe(true);
    // Surrounding whitespace is trimmed, not treated as internal whitespace.
    expect(isPathShapedScopeChunk("  src/a.ts  ")).toBe(true);
  });

  it("rejects the prose fragments observed in all three recorded occurrences", () => {
    expect(isPathShapedScopeChunk("plus tests")).toBe(false);
    expect(isPathShapedScopeChunk("a new shared EntityRef component")).toBe(false);
    expect(isPathShapedScopeChunk("Do NOT convert widget/page render sites")).toBe(false);
    expect(isPathShapedScopeChunk("")).toBe(false);
    // No separator and no extension — not a path.
    expect(isPathShapedScopeChunk("tests")).toBe(false);
  });
});

describe("parseScopeFileList (mt#1279)", () => {
  it("parses a comma-separated path list and prefixes relative paths", () => {
    expect(parseScopeFileList("src/foo.ts, src/bar.ts", SESSION_DIR)).toEqual([
      `${SESSION_DIR}/src/foo.ts`,
      `${SESSION_DIR}/src/bar.ts`,
    ]);
  });

  it("leaves already-absolute paths untouched", () => {
    expect(parseScopeFileList(`${SESSION_DIR}/src/foo.ts`, SESSION_DIR)).toEqual([
      `${SESSION_DIR}/src/foo.ts`,
    ]);
  });

  it("returns undefined for absent or blank input", () => {
    expect(parseScopeFileList(undefined, SESSION_DIR)).toBeUndefined();
    expect(parseScopeFileList("   ", SESSION_DIR)).toBeUndefined();
    expect(parseScopeFileList(",, ,", SESSION_DIR)).toBeUndefined();
  });

  it("throws on the exact prose string from the 2026-07-24 occurrence, naming the offenders", () => {
    // Verbatim from the mt#3174 dispatch that produced fabricated paths.
    const prose =
      "a new shared EntityRef component, src/cockpit/routes/tasks.ts, plus tests. " +
      "Do NOT convert widget/page render sites.";

    expect(() => parseScopeFileList(prose, SESSION_DIR)).toThrow(
      /a new shared EntityRef component/
    );
    // The real path in the middle is not what makes it fail — the prose is.
    expect(() => parseScopeFileList(prose, SESSION_DIR)).toThrow(/scopeNotes/);
  });

  it("rejects a list where only one chunk is prose", () => {
    expect(() => parseScopeFileList("src/a.ts, plus tests", SESSION_DIR)).toThrow(/plus tests/);
  });
});

describe("scopeNotes rendering (mt#1279)", () => {
  it("renders prose as its own section with no file-list section", () => {
    const result = generateSubagentPrompt({
      ...baseParams,
      scopeNotes: "Convert the three call sites only. Do NOT touch the render surfaces.",
    });

    expect(result.prompt).toContain(SCOPE_NOTES_HEADER);
    expect(result.prompt).toContain("Do NOT touch the render surfaces.");
    expect(result.prompt).not.toContain(ONLY_MODIFY);
  });

  it("renders both sections, distinctly, when scope and scopeNotes are both given", () => {
    const result = generateSubagentPrompt({
      ...baseParams,
      scope: [`${SESSION_DIR}/src/foo.ts`],
      scopeNotes: "Plus tests.",
    });

    expect(result.prompt).toContain(SCOPE_CONSTRAINTS_HEADER);
    expect(result.prompt).toContain(ONLY_MODIFY);
    expect(result.prompt).toContain(SCOPE_NOTES_HEADER);
    // Notes come AFTER the constraints section — the ordering the guard's
    // stop-at-next-heading parser depends on.
    expect(result.prompt.indexOf(SCOPE_NOTES_HEADER)).toBeGreaterThan(
      result.prompt.indexOf(SCOPE_CONSTRAINTS_HEADER)
    );
    // The prose must not appear inside the file-bullet block.
    const constraintsBlock = result.prompt.slice(
      result.prompt.indexOf(SCOPE_CONSTRAINTS_HEADER),
      result.prompt.indexOf(SCOPE_NOTES_HEADER)
    );
    expect(constraintsBlock).not.toContain("Plus tests.");
  });

  it("omits the section entirely for absent or blank notes", () => {
    expect(generateSubagentPrompt({ ...baseParams }).prompt).not.toContain(SCOPE_NOTES_HEADER);
    expect(generateSubagentPrompt({ ...baseParams, scopeNotes: "   " }).prompt).not.toContain(
      SCOPE_NOTES_HEADER
    );
  });

  it("carries the notes into every batch when scope exceeds the batching threshold", () => {
    const scope = Array.from({ length: 41 }, (_, i) => `${SESSION_DIR}/src/file${i}.ts`);
    const result = generateSubagentPrompt({ ...baseParams, scope, scopeNotes: "Plus tests." });

    expect(result.batches).toBeDefined();
    for (const batch of result.batches ?? []) {
      expect(batch.prompt).toContain(SCOPE_NOTES_HEADER);
      expect(batch.prompt).toContain("Plus tests.");
    }
  });
});
