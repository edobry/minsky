/**
 * A direction of his is settled by no answer, no merge and no task about its
 * topic. Every conversation, task and memory here is made up.
 */
import { describe, expect, test } from "bun:test";

import {
  checkRequests,
  directionRecords,
  renderDirections,
  renderReport,
  type RecordFact,
} from "./check";
import type { AuditMessage } from "./messages";

const WORDS = "the garden should feed us through the winter";
const PROPOSAL = "plant garlic in October and leeks in spring";

const GOAL: AuditMessage = {
  id: "g1",
  chat: "old-chat",
  at: "2026-12-01T09:00:00.000Z",
  from: "him",
  text: `From now on ${WORDS}. Shouldn't we store more than we eat fresh?`,
};
const YES: AuditMessage = {
  id: "g2",
  chat: "old-chat",
  at: "2026-12-01T10:00:00.000Z",
  from: "him",
  text: "Then go ahead.",
  replyTo: `Beans alone will not do it. I propose to ${PROPOSAL}.`,
};
const STOP: AuditMessage = {
  id: "g3",
  chat: "old-chat",
  at: "2026-12-02T10:00:00.000Z",
  from: "him",
  text: "We are moving to the city. No more winter stores.",
};

const direction = (words: string) => `## Summary\n\nBeans.\n\n## Direction\n\nDec 1: "${words}"\n`;
const task = (status: string, text: string): RecordFact => ({
  kind: "task",
  outcome: "found",
  status,
  text,
});

const FACTS: Record<string, RecordFact> = {
  "mt#1": task("TODO", direction(WORDS)),
  "mt#2": task("READY", `## Summary\n\nHe said ${WORDS}. Grow beans for it.\n`),
  "mt#3": task("DONE", direction(WORDS)),
  "mt#500": { kind: "task", outcome: "unavailable" },
  "PR #1": { kind: "changeset", outcome: "found", status: "merged", title: "Winter stores" },
  "mem#1": { kind: "memory", outcome: "found", status: "user", text: `He wants: "${WORDS}"` },
  "mem#2": {
    kind: "memory",
    outcome: "found",
    status: "user",
    text: `Proposed: "${PROPOSAL}". He: "Then go ahead."`,
  },
};

const GOAL_ITEM = { kind: "standing", request: "Food from the garden all winter", quote: WORDS };

function audit(
  item: Record<string, unknown>,
  options: { briefs?: readonly string[] | null; message?: AuditMessage } = {}
) {
  const { message = GOAL } = options;
  const others = [GOAL, YES, STOP].filter(({ id }) => id !== message.id);
  return checkRequests({
    messages: [GOAL, YES, STOP],
    chats: [{ id: "old-chat", title: "Garden" }],
    answers: {
      [message.id]: { requests: [item] },
      ...Object.fromEntries(others.map(({ id }) => [id, { none: "judged elsewhere" }])),
    },
    facts: new Map(Object.entries(FACTS)),
    ...("briefs" in options ? { briefs: options.briefs } : {}),
  });
}

const BRIEF = [`Start here. He said: "${WORDS}".`];

describe("a direction without a record", () => {
  test("is listed and keeps the chat from being finished", () => {
    const report = audit(GOAL_ITEM, { briefs: BRIEF });

    expect(report.unrecorded.map((row) => row.why)).toEqual(["no record"]);
    expect(report.finished).toBe(false);
    expect(renderReport(report)).toContain("1 directions without a record");
  });

  test.each([
    ["an open task about it", "mt#2", "mt#2 does not hold his words in a Direction section"],
    ["a finished task, even with his words", "mt#3", "mt#3 is DONE"],
    ["a memory in other words", "mem#2", "mem#2 does not hold his words in its text"],
  ])("is not put on record by %s", (_name, record, why) => {
    const report = audit({ ...GOAL_ITEM, record }, { briefs: BRIEF });

    expect(report.unrecorded[0]?.why).toContain(why);
    expect(report.directions[0]?.state).toBe("unrecorded");
    expect(report.finished).toBe(false);
  });

  test("cannot name a merged PR as its record", () => {
    const report = audit({ ...GOAL_ITEM, record: "PR #1" }, { briefs: BRIEF });

    expect(report.refused[0]?.why).toContain("neither a task nor a memory");
  });

  test("cannot be given a state: neither answered nor merged settles it", () => {
    const answered = audit({ ...GOAL_ITEM, state: "answered", words: { in: "g2", quote: "go" } });
    const merged = audit({ ...GOAL_ITEM, state: "merged", record: "PR #1" });

    expect(answered.refused).toHaveLength(1);
    expect(merged.refused).toHaveLength(1);
    expect(answered.finished || merged.finished).toBe(false);
  });

  test("waits when its record could not be looked up", () => {
    const report = audit({ ...GOAL_ITEM, record: "mt#500" }, { briefs: BRIEF });

    expect(report.unchecked.map((row) => row.why)).toEqual(["mt#500 could not be looked up"]);
  });
});

describe("a direction on record", () => {
  test.each([
    ["the Direction section of an open task", "mt#1"],
    ["a memory that holds his words", "mem#1"],
  ])("is carried by %s, once the brief holds his words too", (_name, record) => {
    const report = audit({ ...GOAL_ITEM, record }, { briefs: BRIEF });

    expect(report.directions.map((row) => row.state)).toEqual(["recorded"]);
    expect(report.refused).toEqual([]);
    expect(report.finished).toBe(true);
  });

  test("is refused while the successor's brief only rewords it", () => {
    const report = audit(
      { ...GOAL_ITEM, record: "mt#1" },
      { briefs: ["Goal: more food in winter."] }
    );

    expect(report.refused[0]?.why).toContain("successor's brief does not hold his words");
    expect(report.finished).toBe(false);
  });

  test("is refused while nobody said which brief to read", () => {
    const report = audit({ ...GOAL_ITEM, record: "mt#1" });

    expect(report.refused[0]?.why).toContain("no successor's brief was named");
  });

  test("needs no brief when no chat follows", () => {
    expect(audit({ ...GOAL_ITEM, record: "mt#1" }, { briefs: null }).finished).toBe(true);
  });
});

describe("the words of a direction", () => {
  test.each([
    ["must be in the message", { quote: "the garden should feed the whole street" }, "did not"],
    ["must be enough to find it again", { quote: "feed us" }, "too few of his words"],
  ])("%s", (_name, change, why) => {
    const report = audit({ ...GOAL_ITEM, ...change }, { briefs: null });

    expect(report.refused[0]?.why).toContain(why);
    expect(report.directions).toEqual([]);
  });

  test("of an approval must come with the proposal", () => {
    const yes = { ...GOAL_ITEM, quote: "Then go ahead." };
    const report = audit(yes, { briefs: null, message: YES });

    expect(report.refused[0]?.why).toContain("too few of his words");
  });

  test.each([["must be his", { quote: "Beans alone will not do it" }, "did not"]])(
    "%s",
    (_name, change, why) => {
      const report = audit({ ...GOAL_ITEM, ...change }, { briefs: null, message: YES });

      expect(report.refused[0]?.why).toContain(why);
      expect(report.directions).toEqual([]);
    }
  );

  test("cannot be the chat's", () => {
    const said: AuditMessage = { ...GOAL, id: "c1", from: "chat" };
    const report = checkRequests({
      messages: [said],
      chats: [],
      answers: { c1: { requests: [GOAL_ITEM] } },
      facts: new Map(),
    });

    expect(report.refused[0]?.why).toContain("only his own words");
  });
});

describe("an approval", () => {
  const approval = {
    kind: "standing",
    request: "Garlic in autumn, leeks in spring",
    quote: "Then go ahead",
    proposal: PROPOSAL,
  };
  const check = (change: Record<string, unknown> = {}) =>
    audit({ ...approval, ...change }, { briefs: null, message: YES });

  test("is judged with what it answers, and reads as what was decided", () => {
    const report = check({ record: "mem#2" });

    expect(report.directions[0]).toMatchObject({ state: "recorded", proposal: PROPOSAL });
    expect(renderReport(report)).toContain("decided: Garlic in autumn, leeks in spring (in mem#2)");
  });

  test("is not on record where only his yes stands", () => {
    const facts = { ...FACTS, "mem#3": { ...FACTS["mem#2"], text: 'He: "Then go ahead."' } };
    const report = checkRequests({
      messages: [YES],
      chats: [],
      answers: { g2: { requests: [{ ...approval, record: "mem#3" }] } },
      facts: new Map(Object.entries(facts)) as ReadonlyMap<string, RecordFact>,
      briefs: null,
    });

    expect(report.unrecorded[0]?.why).toContain("his words and the proposal");
  });

  test("must quote a proposal the chat really made", () => {
    expect(check({ proposal: "sell the garden" }).refused[0]?.why).toContain(
      "not in what he was answering"
    );
  });

  test("in the brief needs the proposal beside his yes", () => {
    const report = audit(
      { ...approval, record: "mem#2" },
      { briefs: ['He said "Then go ahead."'], message: YES }
    );

    expect(report.refused[0]?.why).toContain("successor's brief");
  });
});

describe("a direction ends", () => {
  test("only with his later words, and then needs neither record nor brief", () => {
    const report = audit({ ...GOAL_ITEM, ended: { in: "g3", quote: "no more winter stores" } });

    expect(report.directions.map((row) => row.state)).toEqual(["ended"]);
    expect(report.finished).toBe(true);
  });

  test("not with words he did not write", () => {
    const report = audit({ ...GOAL_ITEM, ended: { in: "g3", quote: "forget the garden" } });

    expect(report.refused[0]?.why).toContain("did not write");
  });
});

test('"answered" settles a question, never something he wanted done', () => {
  const closing = { state: "answered", words: { in: "g2", quote: "go ahead" } };
  const asked = audit({ kind: "question", request: "Store more than we eat?", ...closing });
  const wanted = audit({ kind: "request", request: "Store more than we eat", ...closing });

  expect(asked.counts.answered).toBe(1);
  expect(wanted.refused[0]?.why).toContain("settles a question only");
});

test("his words go into the list for him, and not into the report for the terminal", () => {
  const report = audit({ ...GOAL_ITEM, record: "mt#1" }, { briefs: BRIEF });

  expect(renderReport(report)).not.toContain(WORDS);
  expect(renderReport(report)).toContain("Food from the garden all winter (in mt#1)");
  expect(renderDirections(report)).toContain(`"${WORDS}" (2026-12-01 09:00Z, Garden)`);
  expect(renderDirections(report)).toContain("What is missing or wrong?");
});

test("directionRecords names the records whose text has to be read", () => {
  const answers = {
    g1: { requests: [{ ...GOAL_ITEM, record: "mt#1" }, GOAL_ITEM] },
    g2: { requests: [{ kind: "request", request: "x", state: "merged", record: "PR #1" }] },
  };

  expect(directionRecords(answers)).toEqual(["mt#1"]);
});
