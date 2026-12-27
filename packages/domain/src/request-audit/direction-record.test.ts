/** What counts as a record of a direction. Every task and sentence here is made up. */
import { describe, expect, test } from "bun:test";

import { directionSection, holdsWords, recordsDirection } from "./direction-record";

const WORDS = "the garden should feed us through the winter";

const SPEC = `## Summary

Grow more beans. He said ${WORDS}, more or less.

## Direction (his words; only he changes a line)

Dec 1, Garden chat: "The garden should feed us
through the winter."

### Seen by

Jars on the shelf in March.

## Scope

Beans only.
`;

describe("the Direction section of a task", () => {
  test("is the text below the heading, with its sub-headings, up to the next section", () => {
    const section = directionSection(SPEC);

    expect(section).toStartWith("Dec 1, Garden chat");
    expect(section).toContain("Jars on the shelf");
    expect(section).not.toContain("Beans only");
    expect(section).not.toContain("Grow more beans");
  });

  test("is empty when the spec has none", () => {
    expect(directionSection("## Summary\n\nGrow beans.\n\n## Redirection\n\nNo.")).toBe("");
  });

  test("is not opened by a heading inside a code block", () => {
    expect(directionSection("## Notes\n\n```\n## Direction\n```\n\nfeed us")).toBe("");
  });

  test("joins several such sections", () => {
    const spec = "## Direction\n\none\n\n## Scope\n\ntwo\n\n## Directions, older\n\nthree";

    expect(directionSection(spec).split(/\n+/)).toEqual(["one", "three"]);
  });
});

describe("a record of a direction", () => {
  test("is a task whose Direction section holds his words", () => {
    expect(recordsDirection({ kind: "task", spec: SPEC }, [WORDS])).toBe(true);
  });

  test("is not a task that has his words anywhere else", () => {
    const spec = SPEC.replace(/## Direction[\s\S]*## Scope/, "## Scope");

    expect(spec).toContain(WORDS);
    expect(recordsDirection({ kind: "task", spec }, [WORDS])).toBe(false);
  });

  test("is not a task that only describes the goal in other words", () => {
    expect(recordsDirection({ kind: "task", spec: SPEC }, ["we want food all year"])).toBe(false);
  });

  test("is a memory that holds his words", () => {
    const content = `He wants this for all work: "${WORDS}"`;

    expect(recordsDirection({ kind: "memory", content }, [WORDS])).toBe(true);
    expect(recordsDirection({ kind: "memory", content: "Grow more food." }, [WORDS])).toBe(false);
  });

  test("of an approval holds the proposal too", () => {
    const content = 'Proposed: "plant garlic in October". He: "Then go ahead."';

    expect(
      recordsDirection({ kind: "memory", content }, ["then go ahead", "plant garlic in October"])
    ).toBe(true);
    expect(recordsDirection({ kind: "memory", content }, ["then go ahead", "plant leeks"])).toBe(
      false
    );
  });

  test("needs words to look for", () => {
    expect(recordsDirection({ kind: "memory", content: "anything" }, [])).toBe(false);
    expect(holdsWords("anything", "  ")).toBe(false);
  });
});
