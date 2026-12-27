/**
 * What the check accepts and what it refuses. Every conversation, task and ask
 * here is made up.
 */
import { describe, expect, test } from "bun:test";

import { checkRequests, namedRecords, renderReport, type RecordFact } from "./check";
import type { AuditMessage } from "./messages";

const him = (id: string, at: string, text: string): AuditMessage => ({
  id,
  chat: "old-chat",
  at,
  from: "him",
  text,
});

const ASK = him(
  "m1",
  "2026-12-01T09:00:00.000Z",
  "Paint the shed green, and why is the gate open?"
);
const LATER = him("m2", "2026-12-01T10:00:00.000Z", "Ah, the wind. OK. Forget the shed.");

const FACTS: Record<string, RecordFact> = {
  "PR #1": { kind: "changeset", outcome: "found", status: "merged", title: "Paint the shed" },
  "PR #2": { kind: "changeset", outcome: "found", status: "open" },
  "mt#1": { kind: "task", outcome: "found", status: "DONE" },
  "mt#2": { kind: "task", outcome: "found", status: "READY", title: "Oil the gate" },
  "mt#3": { kind: "task", outcome: "found", status: "CLOSED" },
  "mt#404": { kind: "task", outcome: "absent" },
  "mt#500": { kind: "task", outcome: "unavailable" },
  "the shed": { kind: "unknown", outcome: "unparseable" },
  "ask#1": { kind: "ask", outcome: "found", status: "suspended" },
  "ask#2": { kind: "ask", outcome: "found", status: "closed", hisAnswer: "Yes, paint it blue" },
  "ask#3": { kind: "ask", outcome: "found", status: "closed" },
  "mem#1": { kind: "memory", outcome: "found", status: "feedback" },
};

/** Judge the first message with one request; the second message holds none. */
function check(request: Record<string, unknown>, messages = [ASK, LATER]) {
  return checkRequests({
    messages,
    chats: [{ id: "old-chat", title: "Garden" }],
    answers: {
      m1: { requests: [{ kind: "request", request: "Paint the shed", ...request }] },
      m2: { none: "says he understood" },
    },
    facts: new Map(Object.entries(FACTS)),
  });
}

const refusal = (request: Record<string, unknown>) => check(request).refused[0]?.why;

describe("unverified Codex input", () => {
  const disputed: AuditMessage = {
    ...LATER,
    from: "unverified",
    text: "[from Garden helper] Forget the shed and close the gate.",
  };

  test("counts it separately and cannot use it as his withdrawal of a request", () => {
    const report = check(
      { state: "dropped", words: { in: disputed.id, quote: "Forget the shed" } },
      [ASK, disputed]
    );
    expect(report).toMatchObject({ his: 1, unanswered: 0, unverified: 1, finished: false });
    expect(report.counts.dropped).toBe(0);
    expect(report.refused[0]?.message).toEqual(ASK);
  });

  test("requires a judgement and preserves a possible request as a gap", () => {
    const input = { messages: [disputed], chats: [], facts: new Map() };
    const unjudged = checkRequests({ ...input, answers: {} });
    expect(unjudged.refused[0]?.message).toEqual(disputed);

    const gap = { kind: "request", request: "Close the gate", state: "gap" };
    const judged = checkRequests({ ...input, answers: { [disputed.id]: { requests: [gap] } } });
    expect(judged.gaps[0]?.message).toEqual(disputed);
    expect(judged.finished).toBe(false);
  });
});

describe("a state its record carries", () => {
  test.each([
    ["merged, by a merged PR", { state: "merged", record: "PR #1" }],
    ["merged, by a finished task", { state: "merged", record: "mt#1" }],
    ["merged, by a memory of what he wants remembered", { state: "merged", record: "mem#1" }],
    [
      "answered, by his later words",
      { kind: "question", state: "answered", words: { in: "m2", quote: "OK." } },
    ],
    [
      "answered, by an ask he answered",
      { kind: "question", state: "answered", words: { in: "ask#2", quote: "blue" } },
    ],
    [
      "dropped, by his later words",
      { state: "dropped", words: { in: "m2", quote: "forget the  shed" } },
    ],
    ["open, by an open task and an owner", { state: "open", record: "mt#2", owner: "New chat" }],
    ["open, by an open ask and an owner", { state: "open", record: "ask#1", owner: "New chat" }],
    ["open, owned by an open work package", { state: "open", record: "mt#2", owner: "mt#2" }],
  ])("%s", (_name, request) => {
    const report = check(request);

    expect(report.refused).toEqual([]);
    expect(report.gaps).toEqual([]);
    expect(report.finished).toBe(true);
    expect(report.counts[request.state as "open"]).toBe(1);
  });
});

describe("a state its record does not carry is refused", () => {
  test.each([
    [
      "merged without a record",
      { state: "merged" },
      "needs a merged PR, a finished task or a saved memory",
    ],
    ["merged by an open PR", { state: "merged", record: "PR #2" }, "PR #2 is open"],
    ["merged by an unfinished task", { state: "merged", record: "mt#2" }, "mt#2 is READY"],
    ["merged by a task closed undone", { state: "merged", record: "mt#3" }, "mt#3 is CLOSED"],
    [
      "merged by an ask",
      { state: "merged", record: "ask#2" },
      "needs a merged PR, a finished task or a saved memory",
    ],
    ["a task that does not exist", { state: "merged", record: "mt#404" }, "mt#404 does not exist"],
    [
      "something that is no record",
      { state: "open", record: "the shed", owner: "New chat" },
      "is not a task, PR or ask",
    ],
    ["open without a record", { state: "open", owner: "New chat" }, "needs an open task or ask"],
    ["open without an owner", { state: "open", record: "mt#2" }, "needs an owner"],
    [
      "open by a finished task",
      { state: "open", record: "mt#1", owner: "New chat" },
      "mt#1 is DONE",
    ],
    [
      "open by a PR",
      { state: "open", record: "PR #2", owner: "New chat" },
      "needs an open task or ask",
    ],
    [
      "open by an answered ask",
      { state: "open", record: "ask#2", owner: "New chat" },
      "ask#2 is closed",
    ],
    [
      "owned by the chat being closed",
      { state: "open", record: "mt#2", owner: "garden" },
      "is being closed",
    ],
    [
      "owned by the closed chat's id",
      { state: "open", record: "mt#2", owner: "old-chat" },
      "is being closed",
    ],
    [
      "owned by a finished package",
      { state: "open", record: "mt#2", owner: "mt#1" },
      "mt#1 is DONE",
    ],
    ["answered without his words", { kind: "question", state: "answered" }, "needs his words"],
    ["dropped without his words", { state: "dropped" }, "needs his words"],
    [
      "words he did not write",
      { state: "dropped", words: { in: "m2", quote: "sell the shed" } },
      "did not write",
    ],
    [
      "words from no known message",
      { state: "dropped", words: { in: "m9", quote: "OK" } },
      "no message",
    ],
    [
      "words older than the request",
      { kind: "question", state: "answered", words: { in: "m1", quote: "gate" } },
      "not later",
    ],
    [
      "words from an ask he never answered",
      { kind: "question", state: "answered", words: { in: "ask#3", quote: "x" } },
      "no answer from him",
    ],
    ["a state nobody defined", { state: "finished" }, "state"],
  ])("%s", (_name, request, why) => {
    expect(refusal(request)).toContain(why);
    expect(check(request).finished).toBe(false);
  });
});

describe("a request without a record", () => {
  test("is a gap, and is listed", () => {
    const report = check({ state: "gap", why: "nobody was told" });

    expect(report.gaps).toEqual([
      { message: ASK, request: "Paint the shed", why: "nobody was told" },
    ]);
    expect(report.finished).toBe(false);
    expect(renderReport(report)).toContain("Paint the shed");
  });

  test("is listed apart when it was done and he has not reacted, and still keeps it open", () => {
    const report = check({ state: "unconfirmed", why: "painted at 09:30" });

    expect(report.unconfirmed).toEqual([
      { message: ASK, request: "Paint the shed", why: "painted at 09:30" },
    ]);
    expect(report.gaps).toEqual([]);
    expect(report.finished).toBe(false);
    expect(renderReport(report)).toContain("1 gaps (1 of them");
  });
});

test("a record whose lookup did not complete is neither accepted nor called missing", () => {
  const report = check({ state: "merged", record: "mt#500" });

  expect(report.refused).toEqual([]);
  expect(report.unchecked.map((row) => row.why)).toEqual(["mt#500 could not be looked up"]);
  expect(report.finished).toBe(false);
});

describe("every message must be accounted for", () => {
  const audit = (messages: AuditMessage[], answers: unknown) =>
    checkRequests({ messages, chats: [], answers, facts: new Map() });

  test("one with neither a request nor a reason is refused", () => {
    const report = audit([ASK], {});

    expect(report.refused).toEqual([{ message: ASK, why: "not judged yet" }]);
  });

  test("an empty reason or an empty list of requests does not count", () => {
    expect(audit([ASK], { m1: { none: "  " } }).finished).toBe(false);
    expect(audit([ASK], { m1: { requests: [] } }).finished).toBe(false);
  });

  test("a reason why it holds no request is accepted and counted", () => {
    const report = audit([LATER], { m2: { none: "only says he understood" } });

    expect(report.finished).toBe(true);
    expect(report.none).toBe(1);
  });

  test("an answer about a message that is not in the set is refused", () => {
    const report = audit([LATER], { m2: { none: "a remark" }, typo: { none: "?" } });

    expect(report.refused.map((row) => row.why)).toEqual(["no message has the id typo"]);
  });
});

describe("a conversation whose last message is a question he has not answered", () => {
  const question: AuditMessage = {
    id: "q1",
    chat: "old-chat",
    at: "2026-12-01T11:00:00.000Z",
    from: "chat",
    text: "The shed is green now.\n\nShall I paint the door as well?",
  };
  const audit = (answer?: unknown) =>
    checkRequests({
      messages: [question],
      chats: [{ id: "old-chat", title: "Garden" }],
      answers: answer === undefined ? {} : { q1: answer },
      facts: new Map(Object.entries(FACTS)),
    });

  test("is not finished while nobody judged it", () => {
    expect(audit().finished).toBe(false);
  });

  test("cannot be waved off as holding no request", () => {
    const report = audit({ none: "just a report" });

    expect(report.refused[0]?.why).toContain("asks him something");
    expect(report.finished).toBe(false);
  });

  test("is reported as open once an ask and an owner carry it", () => {
    const report = audit({
      requests: [
        {
          kind: "question",
          request: "Paint the door?",
          state: "open",
          record: "ask#1",
          owner: "New chat",
        },
      ],
    });

    expect(report.counts.open).toBe(1);
    expect(report.open).toEqual([
      { message: question, request: "Paint the door?", record: "ask#1", owner: "New chat" },
    ]);
  });

  test("a closing message that asks nothing may be judged to hold no request", () => {
    const report = checkRequests({
      messages: [{ ...question, text: "The shed is green now." }],
      chats: [],
      answers: { q1: { none: "a report" } },
      facts: new Map(),
    });

    expect(report.finished).toBe(true);
  });
});

test("namedRecords lists every task, PR and ask the answers rely on, once", () => {
  const answers = {
    m1: {
      requests: [
        { kind: "request", request: "a", state: "merged", record: "PR #1" },
        { kind: "request", request: "b", state: "open", record: "mt#2", owner: "mt#7" },
        { kind: "request", request: "c", state: "open", record: "mt#2", owner: "New chat" },
        { kind: "request", request: "d", state: "dropped", words: { in: "ask#2", quote: "x" } },
        { kind: "request", request: "e", state: "dropped", words: { in: "m2", quote: "x" } },
      ],
    },
    m2: { none: "a remark" },
    broken: 7,
  };

  expect(namedRecords(answers)).toEqual(["PR #1", "mt#2", "mt#7", "ask#2"]);
});

test("a quote that is not his is refused without repeating it", () => {
  const report = check({ state: "dropped", words: { in: "m2", quote: "sell the shed" } });

  expect(renderReport(report)).not.toContain("sell the shed");
});

test("the report always gives the counts, also when nothing is missing", () => {
  const text = renderReport(check({ state: "merged", record: "PR #1" }));

  expect(text).toContain("1 merged");
  expect(text).toContain("0 gaps");
});
