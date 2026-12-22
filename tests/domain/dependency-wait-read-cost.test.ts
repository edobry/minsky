// mt#5771: a dependency wait reads status only, and checks for an existing notifier first.
//
// The incident: an agent ran a 45-second loop that fetched a whole PR (diff and comments
// included) to read its state, while another actor had already promised to notify it. The
// rule in force asked for a background poll and said nothing about either.
//
// Two guards, on the sources AND the compiled outputs an agent actually reads:
//
//   1. No wait example polls with a full-PR read. Only CODE (fenced blocks and inline
//      spans) is scanned, so prose saying "never poll X" does not trip it.
//   2. The owner-first and status-only directive is present in the source rule and in both
//      compiled roots.

/* eslint-disable custom/no-real-fs-in-tests -- this test's PURPOSE is to verify the real
   sources and generated artifacts on disk. */

import { describe, test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import mergeCoordinationSkill from "../../.minsky/skills/merge-coordination/skill.ts";

const REPO_ROOT = join(import.meta.dir, "../..");
const read = (relPath: string): string => readFileSync(join(REPO_ROOT, relPath), "utf8") as string;

const RULE_SOURCE = ".minsky/rules/work-completion.mdc";

const SCANNED: Array<[string, () => string]> = [
  [RULE_SOURCE, () => read(RULE_SOURCE)],
  [
    "docs/rules-rationale/work-completion.md",
    () => read("docs/rules-rationale/work-completion.md"),
  ],
  [".minsky/skills/merge-coordination/skill.ts", () => mergeCoordinationSkill.content as string],
  ["CLAUDE.md", () => read("CLAUDE.md")],
  ["AGENTS.md", () => read("AGENTS.md")],
  [".cursor/rules/work-completion.mdc", () => read(".cursor/rules/work-completion.mdc")],
  [
    ".claude/skills/merge-coordination/SKILL.md",
    () => read(".claude/skills/merge-coordination/SKILL.md"),
  ],
];

/** Fenced blocks plus inline code spans: where a runnable wait example lives. */
function codeSegments(text: string): string[] {
  const fence = /^[ \t]*(`{3,}|~{3,})[^\n]*\n([\s\S]*?)^[ \t]*\1[ \t]*$/gm;
  const fenced = [...text.matchAll(fence)].map((match) => match[2] ?? "");
  const inline = [...text.replace(fence, "").matchAll(/`([^`\n]+)`/g)].map((m) => m[1] ?? "");
  return [...fenced, ...inline];
}

const POLLING_CONSTRUCTS = [
  /\b(until|while)\b[\s\S]*?\bdo\b/, // shell loop
  /\b(while|for)\s*\(/, // script loop
  /\bsetInterval\s*\(/,
  /\bMonitor\b\s*[({:]/,
  /\b(ScheduleWakeup|CronCreate|create_scheduled_task)\b\s*[({:]/,
];

const FULL_PR_READS = [
  /github_fetch_pr/,
  /session_pr_review_context/,
  /pull_request_read[\s\S]*?\bget_(diff|files|comments|review_comments|reviews)\b/,
  /session_pr_get\b[^\n)]*\b(content|reviews)\s*:\s*true/,
  /\bgh\s+pr\s+diff\b/,
  // `gh pr view` prints the body and comments unless --json narrows it.
  /\bgh\s+pr\s+view\b(?![^\n|;]*--json)/,
  /\bgh\s+pr\s+view\b[^\n|;]*--json[= ]\S*\b(body|comments|files|reviews)\b/,
  /\bgh\s+api\b[^\n|;]*\/pulls\/[^\n|;\s]+\/(files|comments|reviews)\b/,
];

function findPolledFullReads(text: string): string[] {
  return codeSegments(text).filter(
    (code) =>
      POLLING_CONSTRUCTS.some((pattern) => pattern.test(code)) &&
      FULL_PR_READS.some((pattern) => pattern.test(code))
  );
}

const OWNER_FIRST =
  "Before arming anything, name the event that unblocks the work and check whether someone already owns notifying it.";
const STATUS_ONLY = "A status wait reads status only";

/** Whitespace-normalized so a rewrap does not fail the test; the wording stays pinned. */
const flat = (text: string): string => text.replace(/\s+/g, " ");
const statesDirective = (text: string): boolean =>
  flat(text).includes(OWNER_FIRST) && flat(text).includes(STATUS_ONLY);

const fenced = (code: string): string => `Wait for it:\n\n\`\`\`bash\n${code}\n\`\`\`\n`;

describe("wait examples never poll with a full-PR read (mt#5771)", () => {
  for (const [surface, content] of SCANNED) {
    test(surface, () => {
      expect(findPolledFullReads(content())).toEqual([]);
    });
  }

  test("flags the incident shape: a 45-second loop that fetches the PR, then selects state", () => {
    const shell = fenced("while true; do\n  github_fetch_pr 4191 | jq -r .state\n  sleep 45\ndone");
    const script = fenced(
      "while (true) {\n  const pr = await github_fetch_pr({ pr_number: 4191 });\n" +
        '  if (pr.state === "closed") break;\n  await sleep(45_000);\n}'
    );
    expect(findPolledFullReads(shell)).toHaveLength(1);
    expect(findPolledFullReads(script)).toHaveLength(1);
  });

  test("flags a Monitor command and a scheduled check that read the whole PR", () => {
    const monitor = 'Use `Monitor(command: "gh pr view 4191")` for it.';
    const scheduled = fenced('ScheduleWakeup(prompt: "run gh pr diff 4191", delaySeconds: 60)');
    expect(findPolledFullReads(monitor)).toHaveLength(1);
    expect(findPolledFullReads(scheduled)).toHaveLength(1);
  });

  test("passes an explicit one-time content review outside any loop", () => {
    const review = fenced('mcp__github__pull_request_read(method: "get_diff", pullNumber: 4191)');
    expect(findPolledFullReads(review)).toEqual([]);
  });

  test("passes a loop that reads status only", () => {
    const compact = fenced(
      "until gh pr view 4191 --json state | grep -q MERGED; do sleep 60; done"
    );
    expect(findPolledFullReads(compact)).toEqual([]);
  });
});

describe("the owner-first wait directive is always loaded (mt#5771)", () => {
  for (const surface of [RULE_SOURCE, "CLAUDE.md", "AGENTS.md"]) {
    test(`${surface} states it`, () => {
      expect(statesDirective(read(surface))).toBe(true);
    });
  }

  test("fails when the owner-first sentence is removed from the rule source", () => {
    const source = flat(read(RULE_SOURCE));
    const without = source.replace(OWNER_FIRST, "");
    expect(without).not.toBe(source);
    expect(statesDirective(without)).toBe(false);
  });
});
