import { describe, expect, test } from "bun:test";
import { codexSkillsTarget } from "../../packages/domain/src/compile/targets/codex-skills";
import type { MinskyCompileFsDeps } from "../../packages/domain/src/compile/types";
import { createMockFs } from "../../packages/domain/src/interfaces/mock-fs";
import { flat, missingFrom, read } from "./always-loaded-text";

const sourcePath = ".minsky/skills/catch-up/SKILL.md";
const source = read(sourcePath);
const shipped = read(".claude/skills/catch-up/SKILL.md");

// Independent inventory for the worked example. A correct report of the open
// review can still omit every merge. A peer wake conveys no human contact.
const merges = ["indexing", "caching", "deduplication", "pagination"];
const earlierResult = "raised recall by nine points";
const prior = [earlierResult, "you chose to keep it"];
const interval = [
  "faster search without losing matches",
  "Yesterday we merged",
  ...merges,
  "fixed the setup failure",
  "resumed the checks",
  "worker stopped",
  "edits are unverified",
  "ranking change is in review",
  "no score yet",
  "check whether it finished",
  "inspect the interrupted edits",
];

function skillBody(markdown: string): string {
  const delimiter = "\n---\n";
  const boundary = markdown.indexOf(delimiter);
  if (boundary < 0) throw new Error("Missing skill frontmatter delimiter");
  const body = markdown.slice(boundary + delimiter.length);
  if (!body.trim()) throw new Error("Missing skill body");
  return body;
}

function examples(markdown: string) {
  return markdown
    .split(/\n\n/)
    .filter((paragraph) => paragraph.startsWith("> "))
    .map((paragraph) => flat(paragraph.replace(/^> /gm, "")));
}

describe("catch-up request and coverage", () => {
  test("a missing or empty skill body cannot pass the parity check", () => {
    expect(() => skillBody("no frontmatter")).toThrow("Missing skill frontmatter delimiter");
    expect(() => skillBody("---\nname: catch-up\n---\n  ")).toThrow("Missing skill body");
  });

  test("Codex and Claude deliver the same skill and trigger description", async () => {
    // A new checkout has the source but no ignored Codex skills yet.
    const root = "/workspace";
    const fs = createMockFs({ [`${root}/${sourcePath}`]: source });
    const output = `${root}/.agents/skills/catch-up/SKILL.md`;
    expect(fs.files.has(output)).toBe(false);
    await codexSkillsTarget.compile({}, root, fs as unknown as MinskyCompileFsDeps);
    const codex = fs.files.get(output);
    expect(codex).toBe(shipped);
    expect(codex).toContain("name: catch-up");
  });

  test("the delivered text preserves the source and advertises the direct request", () => {
    const frontmatter = shipped.split("\n---\n")[0];
    expect(frontmatter).toContain('"update me"');
    expect(frontmatter).toContain("during ongoing work");
    expect(skillBody(shipped)).toBe(skillBody(source));
    expect(shipped).toContain("Fire on request.");
    expect(shipped).toContain("Do not persist it.");
  });

  test("choose the window before the evidence and compare the draft with it", () => {
    const text = flat(shipped);
    const steps = [
      "Use the requested time range first.",
      "last relevant human direction or contact",
      "Peer messages, timers, assistant updates and compaction do not move that boundary.",
      "earliest reliable point and the gaps",
      "Use only permitted records.",
      "independent list of material events before choosing references",
      "whole effort against earlier results and the decisions they informed",
      "Run `refs_status`",
      "Compare the draft with the event list",
      "verify any references you add",
    ];
    let cursor = -1;
    for (const step of steps) {
      const position = text.indexOf(step);
      expect(position, step).toBeGreaterThan(cursor);
      cursor = position;
    }
  });

  test("the actual example covers the earlier result and all four overnight merges", () => {
    const [report] = examples(shipped);
    if (!report) throw new Error("Missing catch-up example");
    const updates = ["The ranking change is in review.", "Tests passed."];
    for (const traffic of [updates, [...updates].reverse()]) {
      const partial = traffic.join(" ");
      expect(missingFrom(partial, merges)).toEqual(merges);
      expect(missingFrom(partial, prior)).toEqual(prior);
      expect(missingFrom(`${report} ${partial}`, interval)).toEqual([]);
    }
    expect(missingFrom(report, [...prior, ...interval])).toEqual([]);
    expect(missingFrom(report.replace(earlierResult, "had no results"), prior)).toEqual([
      earlierResult,
    ]);
    for (const fact of interval) {
      expect(missingFrom(report.replace(fact, ""), interval)).toContain(fact);
    }
    expect(report).toMatch(/Before yesterday, .*nine points.*Yesterday we merged/);
  });

  test("the narrow reply and missing-pointer reply stay within their evidence", () => {
    const [, oneStudy, pointer] = examples(shipped);
    expect(oneStudy).toBe("I couldn't verify completion. There's no score yet.");
    expect(pointer).toBe(
      "I found a reference to the earlier study but couldn't verify its result."
    );
    expect(flat(shipped)).toContain("Follow a pointer to its evidence or state the gap.");
    expect(flat(shipped)).toContain("keep it outside the count");
  });
});
