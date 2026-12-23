/**
 * Closing a task accounts for its open boxes. Every text here is made up.
 */
import { describe, expect, test } from "bun:test";
import {
  decideBlocked,
  decideClosing,
  localDate,
  noteOpenBoxesAtMerge,
  type ClosingDecision,
} from "./closing-gate";
import { lineId, openBoxes } from "./plan-loss";
import { readAccounting, type TaskState } from "./plan-accounting";
import type { TaskServiceInterface } from "./taskService";

const OVEN = "The oven log shows every batch of the day.";
const LABEL = "Each loaf carries a label with its baking time.";
const PRICE = "The price list is printed every Monday.";
const GARDEN = [
  "## Summary",
  "",
  "The bakery keeps a log.",
  "",
  "## Success Criteria",
  "",
  `- [ ] ${OVEN}`,
  `- [ ] ${LABEL}`,
  `- [ ] ${PRICE}`,
  "- [x] The door sign shows the opening hours.",
  "",
].join("\n");
const DELIVERED = "delivered: PR #12";
const TODAY = "2026-03-10";
const NO_SUCH_TASK = "mt#9 does not exist";
const ITSELF = "is the task being closed";
const NOT_NEEDED = "dropped: not needed";

const close = (
  accounting: unknown,
  options: { spec?: string; status?: "DONE" | "CLOSED"; states?: Array<[string, TaskState]> } = {}
): ClosingDecision =>
  decideClosing({
    taskId: "mt#42",
    status: options.status ?? "DONE",
    spec: options.spec ?? GARDEN,
    accounting: readAccounting(accounting),
    today: TODAY,
    taskStates: new Map(options.states ?? []),
  });
const refusal = (decision: ClosingDecision) => (decision.ok ? "accepted" : decision.message);

describe("closing by hand with open boxes", () => {
  test("is refused, lists every open box with its id, and shows the one-entry answer", () => {
    const message = refusal(close(undefined));
    for (const line of [OVEN, LABEL, PRICE])
      expect(message).toContain(`${lineId(line)}  "${line}"`);
    expect(message).toContain('{"rest": "delivered: <where>"}');
    expect(message).not.toContain("door sign");
  });

  test("a task without open boxes closes without a word", () => {
    const spec = GARDEN.replaceAll("- [ ]", "- [x]");
    expect(close(undefined, { spec })).toEqual({
      ok: true,
      spec,
      ticked: [],
      removedFromPlan: [],
      record: null,
    });
  });

  test("rest: delivered ticks every open box and writes one line that says where", () => {
    const decision = close({ rest: DELIVERED });
    expect(decision.ok).toBe(true);
    if (!decision.ok) return;
    expect(openBoxes(decision.spec)).toEqual([]);
    expect(decision.ticked).toEqual([OVEN, LABEL, PRICE]);
    expect(decision.spec).toContain(`- [x] ${OVEN}`);
    expect(decision.spec).toContain(
      "## Closing record\n\n- 2026-03-10, DONE by hand: 3 open boxes ticked as delivered (PR #12)."
    );
  });

  test("twenty open boxes are answered in one call", () => {
    const boxes = Array.from({ length: 20 }, (_, i) => `- [ ] Shelf ${i + 1} is labelled.`);
    const spec = `## Success Criteria\n\n${boxes.join("\n")}\n`;
    const dropped = lineId("Shelf 7 is labelled.");
    const decision = close(
      { [dropped]: "dropped: shelf 7 was removed", rest: DELIVERED },
      { spec }
    );
    expect(decision.ok && decision.ticked).toHaveLength(19);
    expect(decision.ok && openBoxes(decision.spec)).toEqual([]);
    expect(decision.ok && decision.removedFromPlan).toEqual([
      `- [${dropped}] dropped, 2026-03-10: "Shelf 7 is labelled.". shelf 7 was removed`,
    ]);
  });

  test("dropped and moved boxes stay unticked and stand under Removed from the plan", () => {
    const decision = close(
      {
        [lineId(OVEN)]: "delivered: commit abc123",
        [lineId(LABEL)]: "dropped: labels are printed by the supplier",
        [lineId(PRICE)]: "moved: mt#7",
      },
      { states: [["mt#7", "open"]] }
    );
    expect(decision.ok).toBe(true);
    if (!decision.ok) return;
    expect(decision.ticked).toEqual([OVEN]);
    expect(decision.spec).toContain(`- [ ] ${LABEL}`);
    expect(decision.spec).toContain("## Removed from the plan");
    expect(decision.spec).toContain(`- [${lineId(PRICE)}] moved to mt#7, 2026-03-10: "${PRICE}"`);
    expect(openBoxes(decision.spec)).toEqual([]);
  });

  test("rest may not drop or move: those are named one by one", () => {
    expect(refusal(close({ rest: NOT_NEEDED }))).toContain("one by one");
    expect(refusal(close({ rest: "moved: mt#7" }, { states: [["mt#7", "open"]] }))).toContain(
      "one by one"
    );
  });

  test("entries that do not hold are refused with the reason", () => {
    const id = lineId(PRICE);
    const rest = DELIVERED;
    expect(
      refusal(close({ [id]: "moved: mt#8", rest }, { states: [["mt#8", "finished"]] }))
    ).toContain("mt#8 is finished");
    expect(refusal(close({ [id]: "moved: mt#9", rest }))).toContain(NO_SUCH_TASK);
    expect(
      refusal(close({ [id]: "moved: mt#42", rest }, { states: [["mt#42", "open"]] }))
    ).toContain(ITSELF);
    expect(refusal(close({ [id]: "dropped:", rest }))).toContain("dropped: needs why");
    expect(refusal(close({ rest: "delivered:" }))).toContain("delivered: needs where");
    expect(refusal(close({ [id]: "dropped: no longer wanted" }))).toContain(lineId(OVEN));
  });

  test("a duplicate needs only the other task, which must exist", () => {
    const decision = close(
      { rest: "duplicate: mt#7" },
      { status: "CLOSED", states: [["mt#7", "finished"]] }
    );
    expect(decision.ok && decision.record).toBe(
      "- 2026-03-10, CLOSED by hand as a duplicate of mt#7; its 3 open boxes are answered there."
    );
    expect(decision.ok && decision.ticked).toEqual([]);
    expect(refusal(close({ rest: "duplicate: mt#9" }, { status: "CLOSED" }))).toContain(
      NO_SUCH_TASK
    );
    expect(
      refusal(
        close({ rest: "duplicate: mt#42" }, { status: "CLOSED", states: [["mt#42", "open"]] })
      )
    ).toContain(ITSELF);
  });

  test("a box that already has an entry is not asked about again", () => {
    const first = close({
      [lineId(LABEL)]: "dropped: supplier prints them",
      rest: DELIVERED,
    });
    expect(first.ok && close(undefined, { spec: first.spec }).ok).toBe(true);
  });
});

describe("an entry that names no open box", () => {
  const DROPPED = "dropped: supplier prints them";
  const NOT_OPEN = "is not an open box of this task";

  test("a mistyped id is refused and named, and rest does not cover its box", () => {
    const message = refusal(close({ zzzz: NOT_NEEDED, rest: DELIVERED }));
    expect(message).toContain(`zzzz  ${NOT_OPEN}`);
    expect(message).toContain("Not set to DONE");
  });

  test("it is refused in a task without open boxes as well", () => {
    const spec = GARDEN.replaceAll("- [ ]", "- [x]");
    expect(refusal(close({ zzzz: NOT_NEEDED }, { spec }))).toContain(`zzzz  ${NOT_OPEN}`);
  });

  test("entries by id next to a duplicate are refused", () => {
    const message = refusal(
      close(
        { [lineId(LABEL)]: DROPPED, rest: "duplicate: mt#7" },
        { status: "CLOSED", states: [["mt#7", "open"]] }
      )
    );
    expect(message).toContain(`${lineId(LABEL)}  a duplicate takes no other entry`);
  });

  test("the same call again, after its ticks and entries were saved, changes nothing", () => {
    const accounting = { [lineId(LABEL)]: DROPPED, rest: DELIVERED };
    const first = close(accounting);
    const saved = first.ok ? first.spec : "";
    expect(close(accounting, { spec: saved })).toEqual({
      ok: true,
      spec: saved,
      ticked: [],
      removedFromPlan: [],
      record: null,
    });
    // An entry that says something else than what was saved is refused.
    expect(refusal(close({ [lineId(LABEL)]: DELIVERED }, { spec: saved }))).toContain(NOT_OPEN);
    expect(refusal(close({ [lineId(OVEN)]: DROPPED }, { spec: saved }))).toContain(NOT_OPEN);
  });
});

describe("a duplicate without open boxes", () => {
  const spec = GARDEN.replaceAll("- [ ]", "- [x]");

  test("the other task must exist and is not the task itself", () => {
    const missing = refusal(close({ rest: "duplicate: mt#9" }, { spec, status: "CLOSED" }));
    expect(missing).toContain(NO_SUCH_TASK);
    expect(missing).toContain("Not set to CLOSED");
    expect(missing).not.toContain("open box");
    expect(
      refusal(
        close({ rest: "duplicate: mt#42" }, { spec, status: "CLOSED", states: [["mt#42", "open"]] })
      )
    ).toContain(ITSELF);
  });

  test("the other task is written into the closing record, once", () => {
    const states: Array<[string, TaskState]> = [["mt#7", "open"]];
    const twin = { rest: "duplicate: mt#7" };
    const decision = close(twin, { spec, status: "CLOSED", states });
    const record = "- 2026-03-10, CLOSED by hand as a duplicate of mt#7.";
    expect(decision.ok && decision.record).toBe(record);
    const saved = decision.ok ? decision.spec : "";
    expect(saved).toContain(`## Closing record\n\n${record}`);
    const again = close(twin, { spec: saved, status: "CLOSED", states });
    expect(again.ok && again.spec).toBe(saved);
  });
});

describe("BLOCKED", () => {
  test("needs both parts: what it waits for, and who picks it up", () => {
    for (const blocked of ["later", "waits for the new oven;", "; the night shift"]) {
      const decision = decideBlocked({
        spec: GARDEN,
        accounting: readAccounting({ blocked }),
        today: TODAY,
      });
      const message = decision.ok ? "accepted" : decision.message;
      expect(message).toContain("Not set to BLOCKED");
      expect(message).toContain("for example");
      expect(message).toContain(`"${blocked}"`);
    }
  });

  test("needs one line, and the refusal shows the open boxes once", () => {
    const decision = decideBlocked({
      spec: GARDEN,
      accounting: readAccounting(undefined),
      today: TODAY,
    });
    const message = decision.ok ? "accepted" : decision.message;
    expect(message).toContain('{"blocked": "<what it waits for>; <who picks it up>"}');
    expect(message.split(OVEN)).toHaveLength(2);
  });

  test("with the line it passes, and the line stands in the task as one line", () => {
    const decision = decideBlocked({
      spec: GARDEN,
      accounting: readAccounting({
        blocked: "waits for the new oven;\nthe night shift picks it up",
      }),
      today: TODAY,
    });
    expect(decision.ok && decision.spec).toContain(
      "## Blocked\n\n- 2026-03-10: waits for the new oven; the night shift picks it up\n"
    );
  });
});

/**
 * A moment that reports the given local day, whatever zone the process runs in.
 * The tests do not switch the zone of the whole process: once another test file
 * has replaced `process.env`, a later switch does nothing, and the outcome then
 * depends on the order of the files.
 */
function onLocalDay(iso: string, year: number, month: number, day: number): Date {
  const moment = new Date(iso);
  moment.getFullYear = () => year;
  moment.getMonth = () => month - 1;
  moment.getDate = () => day;
  return moment;
}

describe("the date of an entry", () => {
  test("is the local date of the machine, not the UTC date", () => {
    // 20:30 in New York on the 10th is already the 11th in UTC.
    const moment = onLocalDay("2026-03-11T01:30:00Z", 2026, 3, 10);
    expect(moment.toISOString().slice(0, 10)).toBe("2026-03-11");
    expect(localDate(moment)).toBe("2026-03-10");
  });
});

describe("a merge with open boxes", () => {
  const service = (overrides: Partial<TaskServiceInterface>) => {
    const state = { spec: GARDEN };
    const base = {
      getTask: async () => ({ id: "mt#42", title: "t", status: "DONE" }),
      getTaskSpecContent: async () => ({ task: {}, specPath: "", content: state.spec }),
      replaceTaskSpec: async (_id: string, expected: string, next: string) => {
        if (state.spec !== expected) return { replaced: false };
        state.spec = next;
        return { replaced: true };
      },
      ...overrides,
    };
    return { state, taskService: base as unknown as TaskServiceInterface };
  };
  const now = () => new Date(2026, 2, 10, 12, 0);

  test("lists them and writes one line with their number", async () => {
    const { state, taskService } = service({});
    const result = await noteOpenBoxesAtMerge({ taskId: "mt#42", taskService, now });
    expect(result.openBoxes.map((b) => b.text)).toEqual([OVEN, LABEL, PRICE]);
    expect(result.noteError).toBeUndefined();
    expect(state.spec).toContain(
      "## Closing record\n\n- 2026-03-10, DONE at a merge: 3 boxes were open and are not accounted for."
    );
  });

  test("a second writing sync of the same merge does not add the line again", async () => {
    const { state, taskService } = service({});
    await noteOpenBoxesAtMerge({ taskId: "mt#42", taskService, now });
    const written = state.spec;
    const second = await noteOpenBoxesAtMerge({ taskId: "mt#42", taskService, now });
    expect(second.openBoxes).toHaveLength(3);
    expect(second.noteError).toBeUndefined();
    expect(state.spec).toBe(written);
  });

  test("asked only to read, it lists them and writes nothing", async () => {
    const { state, taskService } = service({});
    const result = await noteOpenBoxesAtMerge({ taskId: "mt#42", taskService, now, write: false });
    expect(result).toEqual({
      openBoxes: [OVEN, LABEL, PRICE].map((text) => ({ id: lineId(text), text })),
    });
    expect(state.spec).toBe(GARDEN);
  });

  test("a failing write is reported and never thrown", async () => {
    const { state, taskService } = service({
      replaceTaskSpec: async () => {
        throw new Error("database is away");
      },
    });
    const result = await noteOpenBoxesAtMerge({ taskId: "mt#42", taskService, now });
    expect(result.openBoxes).toHaveLength(3);
    expect(result.noteError).toContain("database is away");
    expect(state.spec).toBe(GARDEN);
  });

  test("a failing read is reported and never thrown", async () => {
    const { taskService } = service({
      getTaskSpecContent: async () => {
        throw new Error("no such row");
      },
    });
    expect(await noteOpenBoxesAtMerge({ taskId: "mt#42", taskService, now })).toEqual({
      openBoxes: [],
      noteError: "no such row",
    });
  });

  test("without open boxes nothing is written", async () => {
    const { state, taskService } = service({});
    state.spec = GARDEN.replaceAll("- [ ]", "- [x]");
    const before = state.spec;
    expect(await noteOpenBoxesAtMerge({ taskId: "mt#42", taskService, now })).toEqual({
      openBoxes: [],
    });
    expect(state.spec).toBe(before);
  });
});
