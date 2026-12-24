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

import { describe, test, expect } from "bun:test";
import mergeCoordinationSkill from "../../.minsky/skills/merge-coordination/skill.ts";
import { flat, missingFrom, read, SHORT_TEXT_ON, SHORT_TEXTS } from "./always-loaded-text";

const RULE_SOURCE = ".minsky/rules/work-completion.mdc";

const SCANNED: Array<[string, () => string]> = [
  [RULE_SOURCE, () => read(RULE_SOURCE)],
  [
    "docs/rules-rationale/work-completion.md",
    () => read("docs/rules-rationale/work-completion.md"),
  ],
  [".minsky/skills/merge-coordination/skill.ts", () => mergeCoordinationSkill.content as string],
  ...SHORT_TEXTS.map(([name, text]): [string, () => string] => [name, () => text]),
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

const CLOSERS: Record<string, string> = { "(": ")", "{": "}" };

/** Index just past the bracket closing `code[open]`; the end of the text when unbalanced. */
function closeOf(code: string, open: number): number {
  const opener = code[open] ?? "";
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const char = code[i] ?? "";
    // Skip a string that closes on its own line, so a bracket inside it is not counted.
    const quoted = /^(["'])(?:\\.|(?!\1)[^\\\n])*\1/.exec(code.slice(i));
    if (quoted) i += quoted[0].length - 1;
    else if (char === opener) depth++;
    else if (char === CLOSERS[opener] && --depth === 0) return i + 1;
  }
  return code.length;
}

/** `until`/`while` through the matching `done`: the condition runs on every tick too. */
function shellLoops(code: string): string[] {
  return [...code.matchAll(/\b(?:until|while)\b(?=[\s\S]*?\bdo\b)/g)].flatMap((loop) => {
    let depth = 0;
    for (const word of code.slice(loop.index).matchAll(/(?<![-\w])(do|done)(?![-\w])/g)) {
      if (word[1] === "do") depth++;
      else if (--depth === 0) return [code.slice(loop.index, loop.index + word.index + 4)];
    }
    return depth > 0 ? [code.slice(loop.index)] : [];
  });
}

/** A script loop's header plus its braced body, or its single statement. */
function scriptLoops(code: string): string[] {
  return [...code.matchAll(/\b(?:while|for)\s*(?:await\s*)?\(|\bdo\s*(?=\{)/g)].map((loop) => {
    const afterHead = loop[0].endsWith("(")
      ? closeOf(code, loop.index + loop[0].length - 1)
      : loop.index + loop[0].length;
    const brace = /^\s*\{/.exec(code.slice(afterHead));
    if (brace) return code.slice(loop.index, closeOf(code, afterHead + brace[0].length - 1));
    const statement = /^[^;\n]*/.exec(code.slice(afterHead));
    return code.slice(loop.index, afterHead + (statement?.[0].length ?? 0));
  });
}

/** The argument text of a repeating or watching call. */
function watcherCalls(code: string): string[] {
  const call =
    /\b(?:setInterval|Monitor|ScheduleWakeup|CronCreate|create_scheduled_task)\b\s*([({:])/g;
  return [...code.matchAll(call)].map((match) => {
    const open = match.index + match[0].length - 1;
    if (match[1] !== ":") return code.slice(match.index, closeOf(code, open));
    return code.slice(match.index).split("\n")[0] ?? "";
  });
}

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

/** Each polling construct that reads a whole PR. Code outside the construct is not judged. */
function findPolledFullReads(text: string): string[] {
  return codeSegments(text).flatMap((code) =>
    [...shellLoops(code), ...scriptLoops(code), ...watcherCalls(code)].filter((construct) =>
      FULL_PR_READS.some((pattern) => pattern.test(construct))
    )
  );
}

/** One entry per requirement, so losing any one of them fails on its own. */
const REQUIREMENTS: Array<[string, string]> = [
  [
    "owner first",
    "Before arming anything, name the event that unblocks the work and check whether someone already owns notifying it.",
  ],
  [
    "no second watcher, cancel redundant ones",
    "If so, arm no second watcher and cancel redundant ones, active tool cells included",
  ],
  ["bounded one-shot reminder", "any reminder is one bounded check of that condition."],
  ["status only", "A status wait reads status only"],
];

// The short text says these in its own words, and adds what to do when the create of an ask timed
// out.
const SHORT_REQUIREMENTS: Array<[string, string]> = [
  ["owner first", "First check that nothing else already reports that event;"],
  [
    "no second watcher, cancel redundant ones",
    "if something does, start no second watcher and cancel redundant ones, running tool calls included;",
  ],
  ["bounded one-shot reminder", "a reminder is one single check."],
  ["status only", "Read only the status, at its source, never the whole PR."],
  [
    "a create that timed out",
    "if the create timed out, call `asks_list` once with only the `waiterId` and go on only with the one id it matches",
  ],
  [
    "where the rest is",
    '| wait for something, write "temporary", use the same workaround a second time, specify a retry, sweep, job or handler, or end a behavior something may rely on | `work-completion` |',
  ],
];

const missingRequirements = (text: string, requirements = REQUIREMENTS): string[] =>
  requirements
    .filter(([, sentence]) => missingFrom(text, [sentence]).length > 0)
    .map(([name]) => name);

/** The files that must state the requirements, each with the set for what it holds. */
const STATING: Array<[string, string, Array<[string, string]>]> = [
  ...[RULE_SOURCE, "CLAUDE.md", "AGENTS.md"].map(
    (surface): [string, string, Array<[string, string]>] => [
      surface,
      read(surface),
      SHORT_TEXT_ON && surface !== RULE_SOURCE ? SHORT_REQUIREMENTS : REQUIREMENTS,
    ]
  ),
  ...SHORT_TEXTS.map(([name, text]): [string, string, Array<[string, string]>] => [
    name,
    text,
    SHORT_REQUIREMENTS,
  ]),
];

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

  test("passes a status-only loop followed by a one-time diff read", () => {
    const shell = fenced(
      "until gh pr view 4191 --json state | grep -q MERGED; do\n  sleep 60\ndone\ngh pr diff 4191"
    );
    const script = fenced(
      "while (!(await isMerged(4191))) {\n  await sleep(60_000);\n}\nawait session_pr_review_context({});"
    );
    const interval = fenced('setInterval(() => readState(4191), 60_000);\nrun("gh pr diff 4191");');
    expect(findPolledFullReads(shell)).toEqual([]);
    expect(findPolledFullReads(script)).toEqual([]);
    expect(findPolledFullReads(interval)).toEqual([]);
  });

  test("flags a full read in a loop condition, a nested loop and a do-while", () => {
    const condition = fenced("until gh pr diff 4191 | grep -q fix; do sleep 45; done");
    const nested = fenced(
      "while true; do\n  while busy; do sleep 1; done\n  gh pr diff 4191\ndone"
    );
    const doWhile = fenced("do {\n  await github_fetch_pr(4191);\n} while (open);");
    expect(findPolledFullReads(condition)).toHaveLength(1);
    expect(findPolledFullReads(nested)).toHaveLength(1);
    expect(findPolledFullReads(doWhile)).toHaveLength(1);
  });
});

describe("the owner-first wait directive is always loaded (mt#5771)", () => {
  for (const [surface, content, requirements] of STATING) {
    const which =
      requirements === SHORT_REQUIREMENTS
        ? "every requirement the short text holds"
        : "every requirement";
    test(`${surface} states ${which}`, () => {
      expect(missingRequirements(content, requirements)).toEqual([]);
    });

    for (const [name, sentence] of requirements) {
      test(`${surface} fails when "${name}" is removed`, () => {
        const source = flat(content);
        const without = source.replaceAll(sentence, "");
        expect(without).not.toBe(source);
        expect(missingRequirements(without, requirements)).toEqual([name]);
      });
    }
  }
});
