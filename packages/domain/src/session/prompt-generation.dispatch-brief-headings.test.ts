/**
 * Drift guard for the section headings the cockpit folds inside a dispatch
 * brief (mt#4354).
 *
 * `src/cockpit/web/lib/dispatch-brief.ts` duplicates these three headings as
 * literals because `custom/no-node-import-in-cockpit-web` (mt#3239) bars the
 * browser bundle from importing `@minsky/domain` values. The duplication is
 * forced; letting it rot silently is not.
 *
 * The guard is deliberately on THIS side of the boundary rather than a
 * cross-package import from the web test: a test in `src/cockpit/web/**` that
 * imported these constants would itself violate the rule the duplication
 * exists to satisfy.
 *
 * If this test fails, someone renamed a section heading in the generator. Fix
 * `FOLDED_SECTION_HEADINGS` in the cockpit module to match, then update the
 * literals here — in that order, because the cockpit copy is what actually
 * decides what a reader sees.
 */
import { describe, test, expect } from "bun:test";
import {
  ENVELOPE_HEADER,
  RECOMMENDED_SKILLS_HEADER,
  EMBEDDED_SKILLS_HEADER,
  SESSION_LINE_PREFIX,
  READ_ONLY_DECLARATION,
  DIRECTION_HEADER,
  generateSubagentPrompt,
  type GeneratePromptParams,
} from "./prompt-generation";

describe("mt#4354 — dispatch-brief folded-section headings", () => {
  test("the generator's headings still match the cockpit's copy of them", () => {
    // These literals are the contents of `FOLDED_SECTION_HEADINGS` in
    // `src/cockpit/web/lib/dispatch-brief.ts`, verbatim.
    expect(ENVELOPE_HEADER).toBe("## Operating Envelope");
    expect(RECOMMENDED_SKILLS_HEADER).toBe("## Recommended Skills");
    expect(EMBEDDED_SKILLS_HEADER).toBe("## Embedded Skills");
  });

  test("the prose shapes the cockpit PARSES for header facts are unchanged", () => {
    // `extractDispatchBriefFacts` (src/cockpit/web/lib/dispatch-brief.ts) reads
    // the session id, the task id and the read-only declaration out of the
    // generated prompt's PROSE, because the generator emits them as prose and
    // the render path has no structured channel to them.
    //
    // Those three anchors are not exported constants, so this pins them against
    // the generator's SOURCE. Crude, and it is the only thing that actually
    // detects the drift: reword any of these and the cockpit header silently
    // starts omitting a fact, with nothing else failing.
    // These are the literals `extractDispatchBriefFacts` matches, verbatim. The
    // generator now BUILDS its templates from these same constants, so the
    // coupling is declared rather than scraped — an earlier draft read the
    // generator's source text instead, which `custom/no-real-fs-in-tests`
    // correctly rejected and which would have been the weaker guard anyway.
    expect(SESSION_LINE_PREFIX).toBe("You are working in Minsky session");
    expect(READ_ONLY_DECLARATION).toBe("This dispatch is declared **read-only**");
  });

  test("each heading is a full top-level markdown heading", () => {
    // The cockpit matches these against a WHOLE LINE, so a heading that lost
    // its `## ` prefix would silently stop folding rather than fail loudly.
    for (const heading of [ENVELOPE_HEADER, RECOMMENDED_SKILLS_HEADER, EMBEDDED_SKILLS_HEADER]) {
      expect(heading.startsWith("## ")).toBe(true);
      expect(heading.trim()).toBe(heading);
    }
  });
});

describe("mt#6168 — the direction lines in a brief", () => {
  const base: GeneratePromptParams = {
    sessionDir: "/made/up/session",
    sessionId: "made-up-session",
    taskId: "101",
    type: "implementation",
    instructions: "Paint the dinghies.",
    harness: "claude-code",
    scopedRuleLoader: {
      listRuleFiles: () => null,
      readRuleFile: () => "",
      fileExists: () => false,
    },
  };
  const lines = [
    'D2 [leaning] "keep a single ledger for the moorings" — Mar 4 · nobody carries it',
    'D1 [decided] "paint every boat before it goes into the water" — Mar 2',
  ];

  test("a brief for a task with a home prints the lines, the home and the rest", () => {
    const { prompt } = generateSubagentPrompt({
      ...base,
      directions: { home: "mt#100", lines, more: 3 },
    });
    expect(prompt).toContain(DIRECTION_HEADER);
    for (const line of lines) expect(prompt).toContain(`- ${line}`);
    expect(prompt).toContain("mt#100");
    expect(prompt).toContain("and 3 more: `minsky tasks direction list mt#100`");
    // Near the top: before the envelope, which the cockpit folds away.
    expect(prompt.indexOf(DIRECTION_HEADER)).toBeLessThan(prompt.indexOf(ENVELOPE_HEADER));
  });

  test("a brief for a task without a home is unchanged, byte for byte", () => {
    const plain = generateSubagentPrompt(base).prompt;
    expect(plain).not.toContain(DIRECTION_HEADER);
    expect(
      generateSubagentPrompt({ ...base, directions: { home: null, lines: [], more: 0 } }).prompt
    ).toBe(plain);
    expect(generateSubagentPrompt({ ...base, directions: undefined }).prompt).toBe(plain);
  });

  test("a list that could not be read is named as that, with the command to look", () => {
    const { prompt } = generateSubagentPrompt({
      ...base,
      directions: { home: null, lines: [], more: 0, couldNotLook: "connection lost" },
    });
    expect(prompt).toContain(DIRECTION_HEADER);
    expect(prompt).toContain("could not be read (connection lost)");
    expect(prompt).toContain("`minsky tasks direction lines mt#101`");
  });

  test("every batch of a batched brief carries the lines", () => {
    const scope = Array.from({ length: 45 }, (_, i) => `file-${i}.ts`);
    const { batches } = generateSubagentPrompt({
      ...base,
      scope,
      directions: { home: "mt#100", lines, more: 0 },
    });
    expect(batches?.length).toBeGreaterThan(1);
    for (const batch of batches ?? []) expect(batch.prompt).toContain(DIRECTION_HEADER);
  });

  test("the heading is its own section and is not one the cockpit folds away", () => {
    expect(DIRECTION_HEADER.startsWith("## ")).toBe(true);
    expect([ENVELOPE_HEADER, RECOMMENDED_SKILLS_HEADER, EMBEDDED_SKILLS_HEADER]).not.toContain(
      DIRECTION_HEADER
    );
  });
});
