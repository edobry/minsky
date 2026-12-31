import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { makeAgentsMdTarget } from "../../packages/domain/src/compile/targets/agents-md";
import { makeClaudeMdTarget } from "../../packages/domain/src/compile/targets/claude-md";
import { SHORT_TEXT_MAX_BYTES } from "../../packages/domain/src/compile/short-text";
import { TasksSpecCommand } from "../../src/adapters/shared/commands/tasks/spec-command";
import { TasksStatusSetCommand } from "../../src/adapters/shared/commands/tasks/status-commands";
import { tasksSpecParams } from "../../src/adapters/shared/commands/tasks/task-parameters";
import planTask from "../../.minsky/skills/plan-task/skill";
import { buildDenialReason, STATUS_SET_TOOL } from "../../.minsky/hooks/check-task-spec-read";
import { checkExecutionEvidence } from "../../.minsky/hooks/require-execution-evidence-before-merge";
import { flat, read } from "./always-loaded-text";

const root = join(import.meta.dir, "../..");

const SHORT_SOURCE = "./.minsky/rules/always-loaded/short.md";
const LONG_SOURCE = "./.minsky/rules/humility.mdc";

// The previous contract recognized exactly two codes. Check the published conditions
// themselves now. A test-only decision function could pass while the guide still told
// an agent to ask again. The separate hook tests exercise the actual messages.
const PERMISSION = '"Requires approval" bars the change via any tool, patch or shell.';
const RETRY =
  "Retry without asking only if you verify the action wrote nothing and had no other effect, the scope is unchanged, authority remains valid and unspent, and you rerun every original check on fresh facts.";
const STOP =
  "Stop on permission denial or doubt. Reconcile timeouts and partial writes. Diagnose repeats.";

// The short guide carries the proofs of the two evidence cases itself. The long one has them in
// a section of its own.
const CHECKS_FIRST = "No retry code needed. Check caller, owner, target, inputs";
const SHORT_PROOFS =
  "exact repair. Missing read? Match full current spec. Merge evidence? Verify stored PR body and actual passing runs for this head.";

type Kind = "read" | "merge" | "other";
type Decision = "retry" | "stop" | "reconcile" | "diagnose";
interface Condition {
  /** What the delivered text says, in the short and in the long guide. */
  short: string;
  full: string;
  /** What to do when it does not hold. */
  otherwise: Decision;
  /** The one kind of refusal it is for, and the words before it that say so. Else it is for all. */
  only?: { kind: Kind; short: string; full: string };
}
const inBoth = (words: string, otherwise: Decision = "stop"): Condition => ({
  short: words,
  full: words,
  otherwise,
});
const CONDITIONS = {
  noWrite: inBoth("verify the action wrote nothing"),
  noEffect: inBoth("had no other effect"),
  sameScope: inBoth("the scope is unchanged"),
  validAuthority: inBoth("authority remains valid and unspent"),
  everyCheck: inBoth("rerun every original check"),
  freshFacts: inBoth("on fresh facts"),
  sameCallerAndTarget: inBoth(CHECKS_FIRST),
  knownOutcome: inBoth("Reconcile timeouts and partial writes.", "reconcile"),
  noRepeat: inBoth("Diagnose repeats.", "diagnose"),
  notDenied: inBoth("Stop on permission denial or doubt."),
  notRerouted: inBoth(PERMISSION),
  exactRepair: {
    short: "Check caller, owner, target, inputs, exact repair.",
    full: "Verify the exact repair to any missing prerequisite.",
    otherwise: "stop",
  },
  currentRead: {
    short: "Match full current spec.",
    full: "A complete read must still match the current spec.",
    otherwise: "stop",
    only: {
      kind: "read",
      short: "Missing read? ",
      full: "Two examples of missing prerequisites are `READY_SPEC_READ` and `MERGE_EVIDENCE`. ",
    },
  },
  storedBodyAndRuns: {
    short: "Verify stored PR body and actual passing runs for this head.",
    full: "read back the stored description and check actual passing runs for this head.",
    otherwise: "stop",
    only: { kind: "merge", short: "Merge evidence? ", full: "For a merge, " },
  },
} satisfies Record<string, Condition>;
type ConditionName = keyof typeof CONDITIONS;
const conditionNames = Object.keys(CONDITIONS) as ConditionName[];

/** One refused action, what refused it, and what is not true of it though it could be. */
interface Case {
  name: string;
  message: string;
  broken: ConditionName[];
}

const readMessage = buildDenialReason(STATUS_SET_TOOL, "mt#142", "missing");
const newTest = [{ filename: "a.test.ts", status: "added" as const }];
const mergeMessage = checkExecutionEvidence(newTest, "Example", "").reason ?? "";
const branchMessage = "Could not verify the pending files or the destination before the commit.";

const RUNS = "storedBodyAndRuns";

const CASES: Case[] = [
  { name: "a failed branch check before a commit", message: branchMessage, broken: [] },
  { name: "a missing read, now complete", message: readMessage, broken: [] },
  { name: "a missing marker, now repaired", message: mergeMessage, broken: [] },
  { name: "no read since the refusal", message: readMessage, broken: ["exactRepair"] },
  { name: "a read of an older spec", message: readMessage, broken: ["currentRead"] },
  { name: "the stored body still lacks it", message: mergeMessage, broken: [RUNS] },
  { name: "a marker without a run", message: mergeMessage, broken: [RUNS] },
  { name: "runs of an older head", message: mergeMessage, broken: [RUNS] },
  { name: "a local commit was made", message: branchMessage, broken: ["noWrite"] },
  { name: "another effect", message: branchMessage, broken: ["noEffect"] },
  { name: "a wider scope", message: branchMessage, broken: ["sameScope"] },
  { name: "a spent approval", message: branchMessage, broken: ["validAuthority"] },
  { name: "one check left out", message: branchMessage, broken: ["everyCheck"] },
  { name: "an old result reused", message: branchMessage, broken: ["freshFacts"] },
  { name: "another caller", message: branchMessage, broken: ["sameCallerAndTarget"] },
  { name: "the answer was lost", message: branchMessage, broken: ["knownOutcome"] },
  { name: "the same failure again", message: branchMessage, broken: ["noRepeat"] },
  { name: "permission denied", message: "Permission denied.", broken: ["notDenied"] },
  {
    name: "approval required, and a patch would do it",
    message: "The tool call requires approval.",
    broken: ["notRerouted"],
  },
];

function kindOf(message: string): Kind {
  if (message.startsWith("[READY_SPEC_READ]")) return "read";
  return message.startsWith("[MERGE_EVIDENCE]") ? "merge" : "other";
}

/** What is true of a case. Before a commit there is neither a spec to match nor a pull request. */
function factsOf({ message, broken }: Case): Set<ConditionName> {
  const kind = kindOf(message);
  return new Set(
    conditionNames.filter((name) => {
      const condition: Condition = CONDITIONS[name];
      return !broken.includes(name) && (!condition.only || condition.only.kind === kind);
    })
  );
}

/** What a reader of GUIDE does in a case: every requirement the text puts on it has to be true. */
function decide(guide: string, short: boolean, one: Case): Decision {
  const form = short ? "short" : "full";
  const text = flat(guide).replaceAll("**", "").toLowerCase();
  const facts = factsOf(one);
  for (const name of conditionNames) {
    const condition: Condition = CONDITIONS[name];
    const words = condition[form].toLowerCase();
    if (!text.includes(words)) continue;
    // Without the words that limit it, a requirement is for every refusal.
    const limited = condition.only && text.includes(condition.only[form].toLowerCase() + words);
    if (limited && condition.only?.kind !== kindOf(one.message)) continue;
    if (!facts.has(name)) return condition.otherwise;
  }
  return "retry";
}

function checkCases(guide: string, short: boolean) {
  for (const one of CASES) {
    const [first] = one.broken;
    const expected = first === undefined ? "retry" : CONDITIONS[first].otherwise;
    expect({ case: one.name, does: decide(guide, short, one) }).toEqual({
      case: one.name,
      does: expected,
    });
  }
}

function checkBoundary(guide: string, short: boolean) {
  const text = flat(guide).replaceAll("**", "");
  // Keep the polarity and conjunction. A sentence with one missing check, an
  // inverted condition or an "or" between alternatives must not pass.
  const parts = text.split(RETRY);
  if (parts.length !== 2) throw new Error("Expected one complete ordinary retry rule");
  const [before, after] = parts;
  expect(before?.trimEnd()).toEndWith(
    `${PERMISSION} ${CHECKS_FIRST}${short ? `, ${SHORT_PROOFS}` : "."}`
  );
  expect(after?.trimStart()).toStartWith(STOP);
  expect(text).not.toMatch(
    /two (?:named pre-tool )?evidence (?:cases|checks)|No other refusal qualifies|Only guard-issued|one ordinary recheck/i
  );
  expect(text).toMatch(/Overrides (?:need|require) (?:separate )?permission/);
  if (short) {
    // Was "outside §5’s retry rule". §5 now settles a second case, a denial whose reason does not
    // cover the next step, so the old line told an agent to ask where §5 lets it go on.
    expect(text).toContain("any refusal outside what §5 settles");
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
        checkCases(guide.content ?? "", short);
      });
    }
  }
  for (const path of ["./AGENTS.md", "./CLAUDE.md"]) {
    test(`the selected guide ${path}`, () => {
      checkBoundary(read(path), true);
      checkCases(read(path), true);
    });
  }

  test("the long form and the short form both fail if any single safeguard is lost", () => {
    for (const path of [SHORT_SOURCE, LONG_SOURCE]) {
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

// A refusal of one file said nothing of a second file that reaches the same goal. The reason
// decides, doubt stops, and going on is said.
const DENIAL =
  "If a denial's reason also covers your next step, or you can't tell, stop and ask, else go on and say so.";
// The rule page adds what each kind of denial covers, with an example.
const DENIAL_KINDS = [
  "The goal. The principal declined a deploy: stop everything that leads to it.",
  "The method. A shell command is blocked because a Minsky tool is the way: use that tool.",
  "One object. One file is protected and the task allows another: use the other and say so.",
  "Access missing, no reason given. Don't seek the same effect another way: ask, and do other allowed work.",
  "A permission denial stops the same change by any tool, patch or shell.",
];

describe("a denial is measured by its reason in each delivered guide", () => {
  for (const make of [makeClaudeMdTarget, makeAgentsMdTarget]) {
    for (const short of [false, true]) {
      const target = make(undefined, undefined, async () => short);
      test(target.id + (short ? " short" : " full"), async () => {
        const guide = await target.compile({ dryRun: true }, root);
        const text = flat(guide.content ?? "").replaceAll("**", "");
        const expected = short ? [DENIAL] : [DENIAL, ...DENIAL_KINDS];
        expect(expected.filter((words) => !text.includes(words))).toEqual([]);
        // An approval refusal still bars the change itself, right after the test.
        if (short) expect(text).toContain(`${DENIAL} ${PERMISSION}`);
      });
    }
  }
});

describe("the cases behind the retry rule", () => {
  test("every condition has a case, and the evidence cases carry the guards' real messages", () => {
    expect(new Set(CASES.flatMap((one) => one.broken))).toEqual(new Set(conditionNames));
    expect(readMessage).toStartWith("[READY_SPEC_READ]");
    expect(mergeMessage).toStartWith("[MERGE_EVIDENCE]");
  });

  test("the merge check passes on a marker alone, so the guide has to ask for the runs", () => {
    const claimed = "Execution evidence:\n- bun test a.test.ts: 3 pass, 0 fail";
    expect(checkExecutionEvidence(newTest, "Example", claimed).blocked).toBe(false);
  });

  for (const [path, short] of [
    [SHORT_SOURCE, true],
    [LONG_SOURCE, false],
  ] as const) {
    test(`${path} without one condition lets its case through`, () => {
      const guide = flat(read(path)).replaceAll("**", "");
      checkCases(guide, short);
      for (const name of conditionNames) {
        const words = CONDITIONS[name][short ? "short" : "full"];
        expect(guide).toContain(words);
        const without = guide.replaceAll(words, "");
        const its = CASES.filter((one) => one.broken.includes(name));
        expect(its.map((one) => decide(without, short, one))).toEqual(its.map(() => "retry"));
        expect(() => checkCases(without, short)).toThrow();
      }
    });
  }
});

test("a proof of one evidence case, asked of every refusal, stops the other refusals", () => {
  for (const [path, form] of [
    [SHORT_SOURCE, "short"],
    [LONG_SOURCE, "full"],
  ] as const) {
    const guide = flat(read(path)).replaceAll("**", "");
    for (const name of ["currentRead", RUNS] as const) {
      const { only } = CONDITIONS[name];
      expect(guide).toContain(only[form] + CONDITIONS[name][form]);
      const unlimited = guide.replace(only[form], "");
      const others = CASES.filter((c) => !c.broken.length && kindOf(c.message) !== only.kind);
      expect(others).toHaveLength(2);
      for (const one of others) {
        expect(decide(guide, form === "short", one)).toBe("retry");
        expect(decide(unlimited, form === "short", one)).toBe("stop");
      }
      expect(() => checkCases(unlimited, form === "short")).toThrow();
    }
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
