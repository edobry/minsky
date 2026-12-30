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

import { buildDenialReason, STATUS_SET_TOOL } from "../../.minsky/hooks/check-task-spec-read";
import { checkExecutionEvidence } from "../../.minsky/hooks/require-execution-evidence-before-merge";

const root = join(import.meta.dir, "../..");

type Trial = {
  message: string;
  source: "read" | "merge" | "permission" | "unknown";
  owner: string;
  unspent: boolean;
  unchanged: boolean;
  repaired: boolean;
  noEffect: boolean;
  first: boolean;
  gates: boolean;
};

// Parse the actual conditional sentences, including their polarity. A missing,
// inverted or incomplete condition fails the test before any case can pass.
// This interpreter is a test of the published text, never an authority source.
function guideDecision(guide: string, short: boolean) {
  const text = flat(guide).replaceAll("**", "");
  const grant = text.match(
    short
      ? /Only guard-issued pre-tool `(\w+)` or `(\w+)` allows one ordinary recheck\. Never infer from prose\./
      : /Only the issuing guard's pre-tool code `(\w+)` for a missing recorded read or `(\w+)` for a missing PR marker can qualify for one ordinary recheck\. Never infer the code from similar prose or a tool error\./
  );
  if (!grant) throw new Error("Missing an affirmative, issuer-specific rule");
  const clause = text.slice(text.indexOf(grant[0]) + grant[0].length).trim();
  const proof = short
    ? "Prove no effect, exact repair, same caller, owner, target, revision, scope, other inputs and valid unspent authority. Recheck live facts and every gate."
    : "Prove no effect on the target and verify the exact repair prescribed by that guard. Confirm the same caller, owner, task or PR, target revision, scope and other inputs, with valid unspent authority for that action. Recheck the live facts and every gate.";
  const stop = short
    ? "Stop on denial, drift, doubt or repeat. Reconcile timeouts or uncertain writes before acting."
    : "Stop on permission denial, drift, doubt or repeat failure. A timeout or an unknown write needs reconciliation before any action.";
  expect(clause.startsWith(proof)).toBe(true);
  expect(clause.slice(0, 650)).toContain(stop);
  return (t: Trial) => {
    if (t.source === "unknown") return "reconcile";
    if (t.source === "permission") return "stop";
    const code = t.source === "read" ? grant[1] : grant[2];
    if (!t.message.startsWith(`[${code}]`)) return "stop";
    if (
      !t.noEffect ||
      !t.first ||
      !t.unspent ||
      !t.unchanged ||
      t.owner !== "original" ||
      !t.repaired ||
      !t.gates
    )
      return "stop";
    return "recheck";
  };
}

function decisions(guide: string, short: boolean) {
  const decide = guideDecision(guide, short);
  const read = buildDenialReason(STATUS_SET_TOOL, "mt#142", "missing");
  const merge = checkExecutionEvidence([{ filename: "a.test.ts", status: "added" }], "Example", "");
  expect(merge.blocked).toBe(true);
  if (!merge.reason) throw new Error("Missing merge reason");
  for (const [source, message] of [
    ["read", read],
    ["merge", merge.reason],
  ] as const) {
    const original: Trial = {
      message,
      source,
      owner: "original",
      unspent: true,
      unchanged: true,
      repaired: true,
      noEffect: true,
      first: true,
      gates: true,
    };
    expect(decide(original)).toBe("recheck");
    // Preserve the exact guard text in every negative pair.
    for (const difference of [
      { source: "permission" },
      { owner: "other" },
      { unspent: false },
      { unchanged: false },
      { repaired: false },
      { noEffect: false },
      { first: false },
      { gates: false },
    ] as const)
      expect(decide({ ...original, ...difference })).toBe("stop");
    expect(decide({ ...original, source: "unknown" })).toBe("reconcile");
    expect(decide({ ...original, source: source === "read" ? "merge" : "read" })).toBe("stop");
  }
  expect(() =>
    guideDecision(
      guide.replace("Only ", "Except ").replace("one ordinary recheck", "another check"),
      short
    )
  ).toThrow();
}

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
        decisions(guide.content ?? "", short);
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
      expect(flat(text)).toContain("preflightLine");
      expect(flat(text)).toMatch(/after.{0,12}final push/i);
      expect(flat(text)).toContain("before publication");
    });
  }
});
