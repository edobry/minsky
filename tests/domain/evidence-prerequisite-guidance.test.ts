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

// The previous contract recognized exactly two codes. Check the published conditions
// themselves now. A test-only decision function could pass while the guide still told
// an agent to ask again. The separate hook tests exercise the actual messages.
const PERMISSION = '"Requires approval" bars the change via any tool, patch or shell.';
const RETRY =
  "Retry without asking only if you verify the action wrote nothing and had no other effect, the scope is unchanged, authority remains valid and unspent, and you rerun every original check on fresh facts.";
const STOP =
  "Stop on permission denial or doubt. Reconcile timeouts and partial writes. Diagnose repeats.";

function checkBoundary(guide: string, short: boolean) {
  const text = flat(guide).replaceAll("**", "");
  // Keep the polarity and conjunction. A sentence with one missing check, an
  // inverted condition or an "or" between alternatives must not pass.
  const parts = text.split(RETRY);
  if (parts.length !== 2) throw new Error("Expected one complete ordinary retry rule");
  const [before, after] = parts;
  expect(before?.trimEnd()).toEndWith(
    `${PERMISSION} No retry code needed. Check caller, owner, target, inputs.`
  );
  expect(after?.trimStart()).toStartWith(STOP);
  expect(text).not.toMatch(
    /two (?:named pre-tool )?evidence (?:cases|checks)|No other refusal qualifies|Only guard-issued|one ordinary recheck/i
  );
  expect(text).toMatch(/Overrides (?:need|require) (?:separate )?permission/);
  if (short) {
    expect(text).toContain("any refusal outside §5’s retry rule");
    expect(text).toContain("Never bypass his limits, permission denials or reserved decisions.");
    expect(text).toContain("Stop on refusal.");
    expect(text).toContain("Retry only with a hypothesis.");
    expect(Buffer.byteLength(guide)).toBeLessThan(SHORT_TEXT_MAX_BYTES);
    return;
  }
  // A pre-commit refusal and a refused push need different recovery even
  // when the same branch check reported both.
  expect(text).toContain("If a branch check could not verify the destination before a commit");
  expect(text).toContain("A local commit followed by a refused push is a write.");
  expect(text).toContain("Do not repeat the commit.");
  expect(text).toContain("Never bypass a guard or treat a code as permission.");
  expect(text).toContain("same caller, owner and target");
  expect(text).toContain("exact repair");
  expect(text).toContain("target revision and other inputs");
  expect(text).toContain("A complete read must still match the current spec.");
  expect(text).toContain("check actual passing runs for this head");
  expect(text).toContain("READY_SPEC_READ");
  expect(text).toContain("MERGE_EVIDENCE");
  expect(text).toContain("Never replay a spent approval");
}

describe("ordinary retry requires every safeguard in each delivered guide", () => {
  for (const make of [makeClaudeMdTarget, makeAgentsMdTarget]) {
    for (const short of [false, true]) {
      const target = make(undefined, undefined, async () => short);
      test(target.id + (short ? " short" : " full"), async () => {
        const guide = await target.compile({ dryRun: true }, root);
        checkBoundary(guide.content ?? "", short);
      });
    }
  }
  for (const path of ["./AGENTS.md", "./CLAUDE.md"]) {
    test(`the selected guide ${path}`, () => checkBoundary(read(path), true));
  }

  test("the long form and the short form both fail if any single safeguard is lost", () => {
    for (const path of ["./.minsky/rules/always-loaded/short.md", "./.minsky/rules/humility.mdc"]) {
      const guide = flat(read(path)).replaceAll("**", "");
      const short = path.endsWith("short.md");
      expect(guide).toContain(RETRY);
      // An approval refusal follows the change across tools, including a direct patch.
      expect(guide).toContain(PERMISSION);
      const rerouted = guide.replace(PERMISSION, "Try a direct patch when approval is required.");
      expect(() => checkBoundary(rerouted, short)).toThrow();
      for (const [condition, opposite] of [
        ["only if", "even if"],
        ["wrote nothing", "made a local commit"],
        ["had no other effect", "may have taken effect"],
        ["scope is unchanged", "scope has changed"],
        ["valid and unspent", "expired or spent"],
        ["and you rerun", "or you rerun"],
        ["every original check", "some original checks"],
        ["fresh facts", "stale results"],
      ] as const) {
        const altered = guide.replace(RETRY, RETRY.replace(condition, opposite));
        expect(() => checkBoundary(altered, short)).toThrow(
          "Expected one complete ordinary retry rule"
        );
      }
    }
  });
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
      expect(flat(text)).toContain("preflightLine");
      expect(flat(text)).toMatch(/after.{0,12}final push/i);
      expect(flat(text)).toContain("before publication");
    });
  }
});
