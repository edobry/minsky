import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { makeAgentsMdTarget } from "../../packages/domain/src/compile/targets/agents-md";
import { makeClaudeMdTarget } from "../../packages/domain/src/compile/targets/claude-md";
import { SHORT_TEXT_MAX_BYTES } from "../../packages/domain/src/compile/short-text";
import { TasksSpecCommand } from "../../src/adapters/shared/commands/tasks/spec-command";
import { TasksStatusSetCommand } from "../../src/adapters/shared/commands/tasks/status-commands";
import { tasksSpecParams } from "../../src/adapters/shared/commands/tasks/task-parameters";
import planTask from "../../.minsky/skills/plan-task/skill";
import { flat, read } from "./always-loaded-text";

const root = join(import.meta.dir, "../..");

function checkBoundary(text: string) {
  const rule = flat(text).split("READY_SPEC_READ")[1]?.slice(0, 700) ?? "";
  for (const part of [
    "MERGE_EVIDENCE",
    "one ordinary recheck",
    "no effect",
    "exact repair",
    "caller",
    "owner",
    "target",
    "revision",
    "scope",
    "other inputs",
    "unspent authority",
    "every gate",
    "denial",
    "drift",
    "doubt",
    "repeat",
  ]) {
    expect(rule.toLowerCase()).toContain(part.toLowerCase());
  }
  expect(flat(text)).toMatch(/override.{0,50}permission/i);
}

describe("the exception is available only with its protections", () => {
  for (const make of [makeClaudeMdTarget, makeAgentsMdTarget]) {
    for (const short of [false, true]) {
      const target = make(undefined, undefined, async () => short);
      test(target.id + (short ? " short" : " full"), async () => {
        const guide = await target.compile({ dryRun: true }, root);
        checkBoundary(guide.content ?? "");
        if (short)
          expect(Buffer.byteLength(guide.content ?? "")).toBeLessThan(SHORT_TEXT_MAX_BYTES);
      });
    }
  }
  for (const path of ["./AGENTS.md", "./CLAUDE.md"]) {
    test(`the selected guide ${path}`, () => checkBoundary(read(path)));
  }
});

describe("preparation before a write", () => {
  test("the opening and final READY steps both teach the recorded read", () => {
    for (const plan of [String(planTask.content), read("./.claude/skills/plan-task/SKILL.md")]) {
      const opening = plan.split("### Step 2:")[1]?.split("### Step 2.5:")[0] ?? "";
      const transition = plan.split("## Planning Audit (READY)")[1]?.slice(0, 1450) ?? "";
      expect(opening).toContain(
        'text((await tools.mcp__minsky__tasks_spec_get({taskId:"mt#N",page:1})).content[0].text)'
      );
      for (const step of [opening, transition]) {
        expect(flat(step)).toContain("page.total");
        expect(flat(step)).toContain("separate");
        expect(flat(step)).toContain("sha256");
      }
      expect(flat(transition)).toMatch(/latest|current/);
    }
  });

  test("the advertised read and READY help are actionable without a prior rejection", () => {
    for (const text of [
      new TasksSpecCommand().description,
      tasksSpecParams.page.description,
      new TasksStatusSetCommand().description,
    ]) {
      expect(text).toContain("page.total");
      expect(text).toContain("separate");
      expect(text).toContain("sha256");
      expect(text).toContain("literal");
    }
  });

  for (const path of [
    "./.minsky/skills/prepare-pr/SKILL.md",
    "./.claude/skills/prepare-pr/SKILL.md",
  ]) {
    test(`the actual PR outline and replacement workflow in ${path}`, () => {
      const text = read(path);
      const outline = text.split("### 3. Write for reviewers")[1]?.split("### 4.")[0] ?? "";
      expect(outline).toContain("## Execution evidence");
      expect(outline).toContain("Testing");
      expect(outline).toContain("pass");
      expect(text).toContain("scripts/check-pr-execution-evidence.ts");
      expect(flat(text)).toContain("replacement");
      expect(flat(text)).toContain("stored body");
    });
  }
});
