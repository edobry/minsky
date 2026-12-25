/**
 * mt#4354 — splitting a generated dispatch prompt into body + folded sections.
 *
 * The property under test throughout: the split is TOTAL and CONSERVATIVE.
 * Nothing is dropped, and anything not on the fold allow-list stays visible —
 * because hiding a dispatch-specific instruction is the failure this task
 * exists to prevent, and showing one section too many is not.
 */
import { describe, test, expect } from "bun:test";
import {
  splitDispatchBrief,
  extractDispatchBriefFacts,
  FOLDED_SECTION_HEADINGS,
} from "./dispatch-brief";

const STAMP = "<!-- minsky:dispatch:v1 parent=397c46b7-23d4 tool_use=toolu_019WF6 -->";

describe("which call a brief names as its launch (mt#5792)", () => {
  const launch = { parentAgentSessionId: "397c46b7-23d4", parentToolUseId: "toolu_real" };

  test("the stored launch, for a prompt that carries no stamp", () => {
    expect(splitDispatchBrief("Find the parser.", launch).stamp).toEqual(launch);
  });

  test("the stored launch, over a stamp copied from a refused call", () => {
    expect(splitDispatchBrief(`Find the parser.\n\n${STAMP}`, launch).stamp).toEqual(launch);
  });

  test("the stamp, for an older worker whose launch is not stored", () => {
    expect(splitDispatchBrief(`Find the parser.\n\n${STAMP}`).stamp?.parentToolUseId).toBe(
      "toolu_019WF6"
    );
  });
});

/**
 * The heading these cases exercise, taken from the module's own allow-list
 * rather than retyped.
 *
 * Not circular: what the LITERAL should be is pinned separately, on the domain
 * side, by `prompt-generation.dispatch-brief-headings.test.ts` against the
 * generator's exported constants. These cases test the SPLITTING behavior, so
 * they should follow the allow-list wherever it points.
 */
const ENVELOPE = FOLDED_SECTION_HEADINGS[0];

describe("splitDispatchBrief", () => {
  test("folds the generated boilerplate and keeps the instructions in the body", () => {
    const parts = splitDispatchBrief(
      ["You are working on mt#4351.", "", ENVELOPE, "Do not push to main."].join("\n")
    );
    expect(parts.body).toBe("You are working on mt#4351.");
    expect(parts.sections).toEqual([{ heading: ENVELOPE, content: "Do not push to main." }]);
  });

  test("a folded section does NOT swallow the dispatch-specific section after it", () => {
    // The bug this branch exists to prevent: without an explicit end, the
    // envelope would absorb every later heading and hide real instructions.
    const parts = splitDispatchBrief(
      [ENVELOPE, "envelope text", "## Your task", "the actual work"].join("\n")
    );
    expect(parts.sections).toEqual([{ heading: ENVELOPE, content: "envelope text" }]);
    expect(parts.body).toContain("## Your task");
    expect(parts.body).toContain("the actual work");
  });

  test("an unrecognized section stays in the body rather than being hidden", () => {
    const parts = splitDispatchBrief(["## Some New Section", "important"].join("\n"));
    expect(parts.sections).toEqual([]);
    expect(parts.body).toContain("important");
  });

  test("Minsky's own watermarks are stripped from the rendered body", () => {
    const parts = splitDispatchBrief(
      ["Do the thing.", "", "<!-- minsky:prompt:v1 -->", STAMP].join("\n")
    );
    expect(parts.body).toBe("Do the thing.");
    expect(parts.body).not.toContain("minsky:prompt:v1");
    expect(parts.body).not.toContain("minsky:dispatch:v1");
  });

  test("the stamp is recovered from the text it was stripped from", () => {
    // Stripping and parsing read the same bytes; the marker leaves the prose
    // but its CONTENT survives as the header's ascent link.
    const parts = splitDispatchBrief(`Do the thing.\n${STAMP}`);
    expect(parts.stamp).toEqual({
      parentAgentSessionId: "397c46b7-23d4",
      parentToolUseId: "toolu_019WF6",
    });
  });

  test("an unstamped prompt still splits, with no stamp", () => {
    // Ordinary, not broken: a dispatch predating mt#2292, or one the guard did
    // not rewrite. It must render without an ascent link rather than not render.
    const parts = splitDispatchBrief("Do the thing.\n\n## Operating Envelope\nrules");
    expect(parts.stamp).toBeUndefined();
    expect(parts.body).toBe("Do the thing.");
    expect(parts.sections).toHaveLength(1);
  });

  test("prose that MENTIONS a folded heading mid-sentence is not folded", () => {
    const parts = splitDispatchBrief("Read the ## Operating Envelope section before starting.");
    expect(parts.sections).toEqual([]);
    expect(parts.body).toContain("Read the ## Operating Envelope section");
  });

  test("the split is total — every line lands somewhere", () => {
    const input = [
      "line one",
      ENVELOPE,
      "envelope",
      "## Embedded Skills",
      "skills",
      "## Real Section",
      "real",
    ].join("\n");
    const parts = splitDispatchBrief(input);
    const recovered = [parts.body, ...parts.sections.map((s) => s.content)].join("\n");
    for (const needle of ["line one", "envelope", "skills", "real"]) {
      expect(recovered).toContain(needle);
    }
  });
});

// ── mt#4354: the header's assignment facts ────────────────────────────────────
//
// Parsed from the brief's prose because the generator writes them as prose. The
// property under test: every field degrades to ABSENT rather than to a wrong or
// empty value, since a header slot showing nothing is worse than no slot.
describe("extractDispatchBriefFacts", () => {
  const REAL_SHAPE = [
    "You are working in Minsky session `3b59f1ec-11d5-4daf-8f6a-80b9ecca1ef5`, checked out at /tmp/x.",
    "",
    "Task mt#4248: Implementation work",
  ].join("\n");

  test("pulls the session and task out of the generator's real shape", () => {
    expect(extractDispatchBriefFacts(REAL_SHAPE)).toEqual({
      sessionId: "3b59f1ec-11d5-4daf-8f6a-80b9ecca1ef5",
      taskId: "mt#4248",
      readOnly: false,
    });
  });

  test("a prompt carrying none of them yields no fields, not empty ones", () => {
    // The failure this guards: rendering `· …` or `· mt#` for a brief whose
    // shape the generator never emitted those lines for.
    expect(extractDispatchBriefFacts("Do the thing.")).toEqual({ readOnly: false });
  });

  test("detects the mt#2865 read-only declaration", () => {
    expect(
      extractDispatchBriefFacts("This dispatch is declared **read-only** (mt#2865).").readOnly
    ).toBe(true);
  });

  test("prose merely DISCUSSING read-only does not set the flag", () => {
    expect(extractDispatchBriefFacts("Consider whether this should be read-only.").readOnly).toBe(
      false
    );
  });

  test("the task line must START a line — a mid-sentence mention is not the binding", () => {
    // `TASK_RE` is anchored with /m for exactly this: the body routinely
    // references other tasks in prose, and the header must name the one the
    // dispatch is BOUND to.
    expect(extractDispatchBriefFacts("Read Task mt#9999: for context").taskId).toBeUndefined();
  });

  test("facts ride on the split result, read from the ORIGINAL text", () => {
    // Read from the original rather than from `body`, so a fact does not vanish
    // because it happened to sit inside a folded section.
    const parts = splitDispatchBrief(
      [
        REAL_SHAPE,
        "",
        FOLDED_SECTION_HEADINGS[0],
        "This dispatch is declared **read-only** (mt#2865).",
      ].join("\n")
    );
    expect(parts.facts.taskId).toBe("mt#4248");
    expect(parts.facts.readOnly).toBe(true);
    expect(parts.body).not.toContain("read-only");
  });
});
