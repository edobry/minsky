/**
 * What counts as a lost line of a plan, on made-up texts.
 */
import { describe, expect, test } from "bun:test";
import { checkPlanEdit, lineId, openBoxes, parsePlan, withRemovedEntries } from "./plan-loss";
import { movedTargets, parseEntry, readAccounting, settlePlanEdit } from "./plan-accounting";
import { isDraft } from "./spec-write-gate";

const EXPORT_TEXT = "The export writes one file per day.";
const RETRY = "- [ ] A failed upload is retried three times and then reported.";
const BASE = [
  "## Summary",
  "",
  "Text.",
  "",
  "## Success Criteria",
  "",
  "- [ ] The export writes one file per day.",
  RETRY,
  "- [x] The page shows the last run.",
  "",
  "## Scope",
  "",
  "**Out of scope:** the old importer.",
  "",
  "## Acceptance Tests",
  "",
  "- Run it twice: the second run writes nothing new.",
  "",
].join("\n");

const asks = (after: string, before = BASE) => {
  const check = checkPlanEdit(before, after);
  return check.lost.length + check.blocks.length;
};

describe("checkPlanEdit: nothing to ask", () => {
  const cases: Array<[string, string]> = [
    ["a tick", BASE.replace("- [ ] The export", "- [x] The export")],
    ["a note", `${BASE}\n## Notes\n\nMeasured 3 s.\n`],
    ["a new criterion", BASE.replace(RETRY, `${RETRY}\n- [ ] The log names the file.`)],
    ["a typo", BASE.replace("retried three times", "retried 3 times")],
    ["removing a ticked line", BASE.replace("- [x] The page shows the last run.\n", "")],
    ["the same text", BASE],
    [
      "a line rewritten in place that says where it went",
      BASE.replace(RETRY, "Moved to mt#1234: a failed upload is retried by the uploader."),
    ],
  ];
  for (const [name, after] of cases) {
    test(name, () => expect(asks(after)).toBe(0));
  }

  test("a rewording is named with its old and its new line", () => {
    const next = "A failed upload is retried three times, then reported to the owner.";
    const check = checkPlanEdit(BASE, BASE.replace(RETRY.slice(6), next));
    expect(check.lost).toEqual([]);
    expect(check.reworded).toEqual([{ from: RETRY.slice(6), to: next }]);
  });

  test("a dated note among other new lines stands for the one line lost there", () => {
    const note = "Narrowed on 2026-03-10: a failed upload is now retried by the uploader.";
    const check = checkPlanEdit(
      BASE,
      BASE.replace(RETRY, `${note}\n- [ ] The log names every file that was skipped.`)
    );
    expect(check.lost).toEqual([]);
    expect(check.excused).toEqual([{ line: RETRY.slice(6), note }]);
  });

  test("a note that names the lines it stands for covers them, and the result says so", () => {
    const after = BASE.replace(
      `- [ ] The export writes one file per day.\n${RETRY}`,
      `Dropped on 2026-03-10: "${EXPORT_TEXT}" and "${RETRY.slice(6)}"`
    );
    const check = checkPlanEdit(BASE, after);
    expect(check.lost).toEqual([]);
    expect(check.excused.map((e) => e.line)).toEqual([EXPORT_TEXT, RETRY.slice(6)]);
  });
});

describe("checkPlanEdit: asks", () => {
  test("an open criterion taken out", () => {
    const check = checkPlanEdit(BASE, BASE.replace(`${RETRY}\n`, ""));
    expect(check.lost.map((c) => c.text)).toEqual([RETRY.slice(6)]);
    expect(check.lost[0]?.id).toBe(lineId(RETRY.slice(6)));
  });

  test("an acceptance test taken out", () => {
    expect(asks(BASE.replace("- Run it twice: the second run writes nothing new.\n", ""))).toBe(1);
  });

  test("a criterion moved into Out of scope", () => {
    const after = BASE.replace(`${RETRY}\n`, "").replace(
      "the old importer.",
      "the old importer; a failed upload is retried three times and then reported."
    );
    expect(asks(after)).toBe(1);
  });

  test("a line rewritten in place into something else", () => {
    expect(asks(BASE.replace(RETRY, "- [ ] The colour of the button is blue."))).toBe(1);
  });

  test("the new wording of a reworded criterion does not excuse its deleted neighbour", () => {
    const after = BASE.replace(
      `- [ ] ${EXPORT_TEXT}\n${RETRY}`,
      "- [ ] The export writes one file per day and per region (changed 2026-03-10, PR #12)."
    );
    const check = checkPlanEdit(BASE, after);
    expect(check.reworded).toHaveLength(1);
    expect(check.lost.map((c) => c.text)).toEqual([RETRY.slice(6)]);
  });

  test("a dated sentence about something else does not excuse the one line lost", () => {
    const one = `## Success Criteria\n\n- [ ] ${EXPORT_TEXT}\n`;
    const note = "Turned into an umbrella; the scope changed on 2026-03-10.";
    const check = checkPlanEdit(one, `## Summary\n\n${note}\n`);
    expect(check.lost).toHaveLength(1);
    // The note is offered as a ready entry for the second try.
    expect(check.offered).toEqual({ [lineId(EXPORT_TEXT)]: note });
  });

  test("a dated note that names the short id of the line excuses it", () => {
    const note = `Dropped on 2026-03-10, see [${lineId(RETRY.slice(6))}] in the review.`;
    expect(asks(BASE.replace(RETRY, note))).toBe(0);
  });

  test("a bare word without a date, a task or a pull request excuses nothing", () => {
    expect(asks(BASE.replace(RETRY, "A failed upload is no longer retried: dropped."))).toBe(1);
  });

  test("one dated sentence does not stand for several lines", () => {
    const after = BASE.replace(
      `- [ ] The export writes one file per day.\n${RETRY}`,
      "Narrowed on 2026-03-10 after the review: only the nightly job stays.\n- [ ] The nightly job runs at 02:00."
    );
    expect(asks(after)).toBe(2);
  });

  test("a full replacement with a dated sentence somewhere loses every criterion", () => {
    const after = "## Summary\n\nTurned into an umbrella; the scope changed on 2026-03-10.\n";
    expect(asks(after)).toBe(3);
  });

  test("a new criterion with an ordinary word such as changed is not a note", () => {
    expect(asks(BASE.replace(RETRY, "- [ ] The button colour can be changed."))).toBe(1);
  });

  test("a line written by hand under Removed from the plan is not an entry", () => {
    const id = lineId(RETRY.slice(6));
    const after = `${BASE.replace(`${RETRY}\n`, "")}\n## Removed from the plan\n\n- [${id}]\n`;
    expect(asks(after)).toBe(1);
  });

  test("an entry that is already in the stored text counts", () => {
    const id = lineId(RETRY.slice(6));
    const stored = `${BASE}\n## Removed from the plan\n\n- [${id}] dropped, 2026-03-01: "x". y\n`;
    expect(asks(stored.replace(`${RETRY}\n`, ""), stored)).toBe(0);
  });

  test("several lines replaced without a note", () => {
    const after = BASE.replace(
      `- [ ] The export writes one file per day.\n${RETRY}`,
      "- [ ] The nightly job runs at 02:00."
    );
    expect(asks(after)).toBe(2);
  });

  test("a heading that replaces the older criteria", () => {
    const check = checkPlanEdit(
      BASE,
      `## Current scope (read this first, it replaces the older criteria)\n\nOnly the page.\n\n${BASE}`
    );
    expect(check.blocks.map((b) => b.kind)).toEqual(["overrules"]);
    expect(check.blocks[0]?.openCriteria).toBe(3);
  });

  test("a bold lead line that says where it differs, this section wins", () => {
    const after = `${BASE}\n## Later\n\n**Where it differs, this section wins.** More text.\n`;
    expect(checkPlanEdit(BASE, after).blocks).toHaveLength(1);
  });

  test("a heading that parks the task, but not one that ends the parking", () => {
    expect(checkPlanEdit(BASE, `${BASE}\n## Decision: parked\n\nNot now.\n`).blocks[0]?.kind).toBe(
      "parks"
    );
    expect(asks(`${BASE}\n## No longer parked\n\nGo on.\n`)).toBe(0);
  });

  test("the same sentence in plain prose is not a block", () => {
    expect(asks(`${BASE}\n## Notes\n\nThis note replaces the older criteria in spirit.\n`)).toBe(0);
  });

  test("a block is not asked about in a text without open criteria", () => {
    const done = "## Success Criteria\n\n- [x] Done.\n";
    expect(asks(`## New plan (replaces the criteria below)\n\n${done}`, done)).toBe(0);
  });
});

describe("parsePlan and openBoxes", () => {
  test("a heading that only mentions the criteria does not open a criteria section", () => {
    const text = "## Plan (replaces Success Criteria above)\n\n- step one\n- step two\n";
    expect(parsePlan(text).criteria).toEqual([]);
  });

  test("lines inside a code fence are not criteria", () => {
    const text = "## Success Criteria\n\n```\n- [ ] not a criterion\n```\n- [ ] A real one.\n";
    expect(parsePlan(text).criteria.map((c) => c.text)).toEqual(["A real one."]);
  });

  test("a continued line and its nested items belong to one criterion", () => {
    const text =
      "## Success Criteria\n\n- [ ] First part\n  second part\n  - detail\n- [ ] Other\n";
    expect(parsePlan(text).criteria.map((c) => c.text)).toEqual([
      "First part second part detail",
      "Other",
    ]);
  });

  test("open boxes leave out ticked ones and those with an entry", () => {
    const id = lineId(EXPORT_TEXT);
    const text = `${BASE}\n## Removed from the plan\n\n- [${id}] dropped, 2026-03-10: "x". y\n`;
    expect(openBoxes(BASE)).toHaveLength(2);
    expect(openBoxes(text).map((c) => c.text)).toEqual([RETRY.slice(6)]);
  });
});

describe("withRemovedEntries", () => {
  const ENTRY = '- [abcd] dropped, 2026-03-10: "An old line". No longer needed';

  test("adds the section at the end", () => {
    expect(withRemovedEntries(BASE, BASE, [ENTRY])).toBe(
      `${BASE.trimEnd()}\n\n## Removed from the plan\n\n${ENTRY}\n`
    );
  });

  test("adds to a section that is not the last one, and keeps what follows", () => {
    const withSection = `${BASE}\n## Removed from the plan\n\n${ENTRY}\n\n## Notes\n\nKept.\n`;
    const second = '- [1234] moved to mt#7, 2026-03-11: "Another line"';
    const result = withRemovedEntries(withSection, withSection, [second]);
    expect(result).toContain(`${ENTRY}\n${second}\n\n## Notes\n\nKept.\n`);
  });

  test("puts back entries that a new text leaves out, once", () => {
    const old = withRemovedEntries(BASE, BASE, [ENTRY]);
    const restored = withRemovedEntries(old, BASE);
    expect(restored).toBe(old);
    expect(withRemovedEntries(old, restored)).toBe(restored);
  });

  test("changes nothing when there is nothing to carry", () => {
    expect(withRemovedEntries(BASE, `${BASE}\nmore\n`)).toBe(`${BASE}\nmore\n`);
  });
});

describe("accounting", () => {
  const check = checkPlanEdit(BASE, BASE.replace(`${RETRY}\n`, ""));
  const id = lineId(RETRY.slice(6));
  const settle = (accounting: unknown, states: Array<[string, "open" | "finished"]> = []) =>
    settlePlanEdit({
      taskId: "mt#1",
      check,
      accounting: readAccounting(accounting),
      after: BASE.replace(`${RETRY}\n`, ""),
      today: "2026-03-10",
      taskStates: new Map(states),
    });

  test("reads the object form and the list form alike", () => {
    expect([...readAccounting({ AB12: " dropped: x " })]).toEqual([["ab12", "dropped: x"]]);
    expect([...readAccounting(["ab12=dropped: x", "cd34: kept"])]).toEqual([
      ["ab12", "dropped: x"],
      ["cd34", "kept"],
    ]);
    expect([...readAccounting('{"ab12": "kept"}')]).toEqual([["ab12", "kept"]]);
    expect(readAccounting(undefined).size).toBe(0);
  });

  test("parses a verb and its detail", () => {
    expect(parseEntry("moved: mt#7")).toEqual({ verb: "moved", detail: "mt#7" });
    expect(parseEntry("kept")).toEqual({ verb: "kept", detail: "" });
    expect(parseEntry("maybe: later")).toBeNull();
    expect(movedTargets(readAccounting({ a: "moved: mt#7", b: "dropped: x" }))).toEqual(["mt#7"]);
  });

  test("without an entry: refused, with the id, the line and the parameter", () => {
    const result = settle(undefined);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain(`${id}  "${RETRY.slice(6)}"`);
    expect(result.message).toContain(`accounting: {"${id}":"dropped: <why>"}`);
  });

  test("a dated note that did not qualify is offered as the entry to confirm", () => {
    const result = settlePlanEdit({
      taskId: "mt#1",
      check: { ...check, offered: { [id]: "Narrowed on 2026-03-10 to the nightly job." } },
      accounting: readAccounting(undefined),
      after: "",
      today: "2026-03-10",
      taskStates: new Map(),
    });
    expect(result.ok ? "accepted" : result.message).toContain(
      `"${id}":"dropped: Narrowed on 2026-03-10 to the nightly job."`
    );
  });

  test("each valid entry writes its line with the date and the full old line", () => {
    const dropped = settle({ [id]: "dropped: the uploader retries by itself" });
    const moved = settle({ [id]: "moved: mt#7" }, [["mt#7", "open"]]);
    const delivered = settle({ [id]: "delivered: PR #12" });
    expect(dropped).toEqual({
      ok: true,
      entries: [
        `- [${id}] dropped, 2026-03-10: "${RETRY.slice(6)}". the uploader retries by itself`,
      ],
      reworded: [],
    });
    expect(moved.ok && moved.entries[0]).toBe(
      `- [${id}] moved to mt#7, 2026-03-10: "${RETRY.slice(6)}"`
    );
    expect(delivered.ok && delivered.entries[0]).toContain("delivered, 2026-03-10");
  });

  test("entries that do not hold are refused with the reason", () => {
    const refused = (accounting: unknown, states: Array<[string, "open" | "finished"]> = []) => {
      const result = settle(accounting, states);
      return result.ok ? "accepted" : result.message;
    };
    expect(refused({ [id]: "dropped:" })).toContain("dropped: needs why");
    expect(refused({ [id]: "delivered" })).toContain("delivered: needs where");
    expect(refused({ [id]: "moved: mt#8" }, [["mt#8", "finished"]])).toContain("mt#8 is finished");
    expect(refused({ [id]: "moved: mt#9" })).toContain("mt#9 does not exist");
    expect(refused({ [id]: "moved: somewhere" })).toContain("needs one task id");
    expect(refused({ [id]: "kept" })).toContain('"kept" is for a block');
    expect(refused({ [id]: "reworded: a line that is not there" })).toContain("does not contain");
    expect(refused({ [id]: "later" })).toContain("starts with none of");
  });

  test("an entry is one line, whatever the reason contains", () => {
    const result = settle({
      [id]: "dropped: the printer was sold\nand the list is digital\n\n## Notes\n- [ ] a new box",
    });
    expect(result.ok && result.entries).toEqual([
      `- [${id}] dropped, 2026-03-10: "${RETRY.slice(6)}". the printer was sold and the list is digital ## Notes - [ ] a new box`,
    ]);
  });

  test("moved: to the task that is being edited is refused", () => {
    const result = settle({ [id]: "moved: MT#1" }, [["mt#1", "open"]]);
    expect(result.ok ? "accepted" : result.message).toContain("is the task being edited");
  });

  test("reworded: names a line of the new text and writes no entry", () => {
    expect(settle({ [id]: "reworded: The export writes one file per day." })).toEqual({
      ok: true,
      entries: [],
      reworded: [{ from: RETRY.slice(6), to: EXPORT_TEXT }],
    });
  });
});

describe("isDraft", () => {
  const now = new Date("2026-03-10T12:00:00Z");
  const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);

  test("under two hours and still TODO or PLANNING", () => {
    expect(isDraft({ status: "TODO", createdAt: hoursAgo(1) }, now)).toBe(true);
    expect(isDraft({ status: "PLANNING", createdAt: hoursAgo(1.9) }, now)).toBe(true);
  });

  test("not after two hours, not from READY on, not without a known age", () => {
    expect(isDraft({ status: "TODO", createdAt: hoursAgo(2.1) }, now)).toBe(false);
    expect(isDraft({ status: "READY", createdAt: hoursAgo(0.1) }, now)).toBe(false);
    expect(isDraft({ status: "TODO", createdAt: undefined }, now)).toBe(false);
    expect(isDraft(null, now)).toBe(false);
  });
});
