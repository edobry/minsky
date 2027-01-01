import { describe, expect, test } from "bun:test";
import { parseLookupArgs, lookupBatch, displayLookup } from "../asks-prior-decisions";
import type { Ask } from "@minsky/domain/ask/types";
import {
  findPriorDecisions,
  measureFanOut,
  renderPriorDecisions,
  snapshotSource,
  type LinkedTask,
} from "./ask-prior-decisions";

const PROJECT = "project-one";
const OTHER_PROJECT = "project-two";
const FILING = "mt#900001";
const PARENT = "mt#900002";
const CITED = "mt#900003";
const BEYOND = "mt#900004";
const APPROVAL_KIND = "authorization.approve";
const TUESDAY_NOTE = "Only on Tuesday.";
const ROUTING_PENDING = "routing is pending";

function task(id: string, spec: string | null, fields: Partial<LinkedTask> = {}): LinkedTask {
  return { id, spec, projectId: PROJECT, parentId: null, ...fields };
}

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function ask(n: number, fields: Partial<Ask> = {}): Ask {
  return {
    id: uuid(n),
    shortId: `ask#${n}`,
    kind: "direction.decide",
    classifierVersion: "test",
    state: "suspended",
    requestor: "test-agent",
    routingTarget: "operator",
    projectId: PROJECT,
    title: `Question ${n}`,
    question: `Which color should sample ${n} have?`,
    options: [
      { label: "Paint it blue", value: "blue" },
      { label: "Paint it green", value: "green" },
    ],
    createdAt: "2026-01-10T00:00:00.000Z",
    metadata: {},
    ...fields,
  } as Ask;
}

function answered(n: number, value: string, fields: Partial<Ask> = {}): Ask {
  return ask(n, {
    state: "closed",
    response: {
      responder: "operator",
      answeredVia: "cockpit-local",
      payload: { chosen: value, option: value },
    },
    respondedAt: "2026-01-12T00:00:00.000Z",
    closedAt: "2026-01-12T00:00:00.000Z",
    ...fields,
  });
}

const refs = (decisions: { ref: string }[]) => decisions.map(({ ref }) => ref);

describe("findPriorDecisions", () => {
  test("follows filing task, parent, cited task and named ask with the whole path", async () => {
    const source = snapshotSource(
      [
        task(FILING, "A new design for sample colors.", { parentId: PARENT }),
        task(PARENT, `Related work is in ${CITED}.`),
        task(CITED, "The operator answered this in ask#101."),
      ],
      [answered(101, "blue", { parentTaskId: BEYOND })]
    );

    const report = await findPriorDecisions(FILING, source);

    expect(report.complete).toBe(true);
    expect(report.tasksRead).toBe(3);
    expect(report.decisions).toHaveLength(1);
    expect(report.decisions[0]).toMatchObject({
      ref: "ask#101",
      status: "answered",
      choice: { value: "blue", label: "Paint it blue" },
      createdAt: "2026-01-10T00:00:00.000Z",
      answeredAt: "2026-01-12T00:00:00.000Z",
      answeredVia: "cockpit-local",
      foundThrough: `${FILING} → parent ${PARENT} → names ${CITED} → names ask#101`,
    });
  });

  test("does not follow the tasks that a cited task names", async () => {
    const source = snapshotSource(
      [task(FILING, `See ${CITED}.`), task(CITED, `See ${BEYOND}.`), task(BEYOND, "See ask#102.")],
      [answered(102, "blue"), answered(103, "blue", { parentTaskId: BEYOND })]
    );

    const report = await findPriorDecisions(FILING, source);

    expect(report.decisions).toEqual([]);
    expect(report.tasksRead).toBe(2);
  });

  test("reads asks filed under each task and names in links, once each, nearest path first", async () => {
    const source = snapshotSource(
      [
        task(FILING, `See [earlier](minsky://task/mt%23900003) and minsky://ask/${uuid(104)}.`),
        task(CITED, "Also names ask#104."),
      ],
      [
        ask(105, { parentTaskId: CITED }),
        answered(104, "green"),
        ask(106, { parentTaskId: FILING }),
      ]
    );

    const report = await findPriorDecisions(FILING, source);

    expect(refs(report.decisions)).toEqual(["ask#106", "ask#104", "ask#105"]);
    expect(report.decisions.map(({ foundThrough }) => foundThrough)).toEqual([
      `${FILING} → filed ask#106`,
      `${FILING} → names ask#104`,
      `${FILING} → names ${CITED} → filed ask#105`,
    ]);
  });

  test("leaves out the ask being edited", async () => {
    const source = snapshotSource(
      [task(FILING, "Names ask#107.")],
      [ask(107, { parentTaskId: FILING }), ask(108, { parentTaskId: FILING })]
    );

    const byShortId = await findPriorDecisions(FILING, source, { excludeAsk: "ask#107" });
    const byUuid = await findPriorDecisions(FILING, source, { excludeAsk: uuid(107) });

    expect(refs(byShortId.decisions)).toEqual(["ask#108"]);
    expect(refs(byUuid.decisions)).toEqual(["ask#108"]);
  });

  test("keeps his note, his typed words and the recorder's note apart", async () => {
    const source = snapshotSource(
      [task(FILING, "")],
      [
        answered(109, "blue", {
          parentTaskId: FILING,
          response: {
            responder: "operator",
            payload: { chosen: "blue", option: "blue" },
            note: "Only for the first sample.",
          },
        }),
        answered(110, "green", {
          parentTaskId: FILING,
          response: {
            responder: "operator",
            answeredVia: "chat",
            payload: { chosen: "green", option: "green" },
            inChat: {
              message: "Green please, but not on Fridays.",
              question: "Which color should sample 110 have?",
              note: "Agent reading of the reply.",
            },
          } as Ask["response"],
        }),
        answered(111, "", {
          parentTaskId: FILING,
          options: undefined,
          response: { responder: "operator", payload: { message: "Neither. Leave it bare." } },
        }),
      ]
    );

    const { decisions } = await findPriorDecisions(FILING, source);
    const byRef = new Map(decisions.map((decision) => [decision.ref, decision]));

    expect(byRef.get("ask#109")?.note).toBe("Only for the first sample.");
    expect(byRef.get("ask#110")).toMatchObject({
      words: "Green please, but not on Fridays.",
      recorderNote: "Agent reading of the reply.",
    });
    expect(byRef.get("ask#110")?.note).toBeUndefined();
    expect(byRef.get("ask#111")?.words).toBe("Neither. Leave it bare.");
  });

  test("marks an approval as covering only its own request", async () => {
    const source = snapshotSource(
      [task(FILING, "")],
      [
        answered(112, "approve", {
          parentTaskId: FILING,
          kind: APPROVAL_KIND,
          options: [
            { label: "Allow one run", value: "approve" },
            { label: "Do not run", value: "decline" },
          ],
        }),
        answered(113, "", {
          parentTaskId: FILING,
          kind: APPROVAL_KIND,
          options: undefined,
          response: { responder: "operator", payload: { approved: false } },
        }),
      ]
    );

    const { decisions } = await findPriorDecisions(FILING, source);
    const byRef = new Map(decisions.map((decision) => [decision.ref, decision]));

    expect(byRef.get("ask#112")?.choice).toEqual({ value: "approve", label: "Allow one run" });
    expect(byRef.get("ask#113")?.choice).toEqual({ value: "declined" });
    for (const decision of decisions) {
      expect(decision.warnings.join(" ")).toContain("gives no permission for a new action");
    }
  });
});

describe("evidence limits", () => {
  test("never lists another project's task or ask and says the result is incomplete", async () => {
    const source = snapshotSource(
      [
        task(FILING, `See ${CITED} and ask#114.`),
        task(CITED, "See ask#115.", { projectId: OTHER_PROJECT }),
      ],
      [
        answered(114, "blue", { projectId: OTHER_PROJECT, title: "Private title" }),
        answered(115, "blue"),
        answered(116, "blue", { parentTaskId: CITED }),
      ]
    );

    const report = await findPriorDecisions(FILING, source);

    expect(report.decisions).toEqual([]);
    expect(report.complete).toBe(false);
    expect(report.gaps).toEqual([
      `${CITED} belongs to another project and was not read`,
      "ask#114 belongs to another project and is not shown",
    ]);
    expect(JSON.stringify(report)).not.toContain("Private title");
  });

  test("reports missing tasks, specs and asks as gaps instead of an empty search", async () => {
    const source = snapshotSource(
      [
        task(FILING, `See ${CITED}, ${BEYOND} and ask#117.`, { parentId: PARENT }),
        task(CITED, null),
      ],
      []
    );

    const report = await findPriorDecisions(FILING, source);

    expect(report.complete).toBe(false);
    expect(report.gaps).toEqual([
      `${PARENT} was not found`,
      `${CITED} has no readable spec`,
      `${BEYOND} was not found`,
      "ask#117 was not found",
    ]);
  });

  test("refuses to search when the filing task or its project is unknown", async () => {
    const unknownTask = findPriorDecisions(FILING, snapshotSource([], []));
    const unknownProject = findPriorDecisions(
      FILING,
      snapshotSource([task(FILING, "", { projectId: null })], [])
    );

    await expect(unknownTask).rejects.toThrow(`${FILING} was not found`);
    await expect(unknownProject).rejects.toThrow(`${FILING} has no recorded project`);
  });

  test("passes a failed read on to the caller", async () => {
    const source = {
      ...snapshotSource([task(FILING, "")], []),
      asks: async () => {
        throw new Error("read failed");
      },
    };

    await expect(findPriorDecisions(FILING, source)).rejects.toThrow("read failed");
  });

  test("names asks closed without an operator answer and does not present them as decisions", async () => {
    const closedBy = (n: number, responder: string) =>
      answered(n, "", { parentTaskId: FILING, response: { responder, payload: { message: "x" } } });
    const source = snapshotSource(
      [task(FILING, "")],
      [
        closedBy(118, "system:parent-task-terminal"),
        closedBy(119, "some-agent"),
        ask(120, { parentTaskId: FILING, state: "expired" }),
        ask(121, { parentTaskId: FILING, kind: "coordination.notify" }),
      ]
    );

    const report = await findPriorDecisions(FILING, source);

    expect(report.decisions).toEqual([]);
    expect(report.leftOut).toEqual([
      { ref: "ask#118", reason: "closed by the system without an answer" },
      { ref: "ask#119", reason: "answer recorded by an agent, not the operator" },
      { ref: "ask#120", reason: "ended without an answer" },
      { ref: "ask#121", reason: "not a question for the operator" },
    ]);
  });

  test("warns about unreadable, contradictory and later edited answers", async () => {
    const source = snapshotSource(
      [task(FILING, "")],
      [
        answered(122, "", {
          parentTaskId: FILING,
          response: { responder: "operator", payload: {} },
        }),
        answered(123, "", {
          parentTaskId: FILING,
          response: { responder: "operator", payload: { chosen: "blue", option: "green" } },
        }),
        answered(124, "red", { parentTaskId: FILING }),
        answered(125, "blue", {
          parentTaskId: FILING,
          metadata: { editHistory: [{ editedAt: "2026-01-13T00:00:00.000Z" }] },
        }),
        answered(126, "blue", {
          parentTaskId: FILING,
          respondedAt: undefined,
          closedAt: undefined,
        }),
      ]
    );

    const { decisions } = await findPriorDecisions(FILING, source);
    const warnings = new Map(decisions.map((d) => [d.ref, d.warnings]));

    expect(warnings.get("ask#122")).toEqual(["the recorded answer could not be read"]);
    expect(warnings.get("ask#123")).toEqual(["the recorded choice contradicts itself"]);
    expect(decisions.find(({ ref }) => ref === "ask#123")?.choice).toBeUndefined();
    expect(warnings.get("ask#124")).toEqual(["the recorded choice is not one of its options"]);
    expect(warnings.get("ask#125")).toEqual(["the question was edited after the answer"]);
    expect(warnings.get("ask#126")).toEqual(["the answer date is not recorded"]);
  });

  test("points at each other when the same question has different answers", async () => {
    const same = { parentTaskId: FILING, title: "Which color?" };
    const source = snapshotSource(
      [task(FILING, "")],
      [
        answered(127, "blue", same),
        answered(128, "green", { ...same, title: "which  color?" }),
        answered(129, "blue", { parentTaskId: FILING, title: "Which shape?" }),
      ]
    );

    const { decisions } = await findPriorDecisions(FILING, source);
    const warnings = new Map(decisions.map((d) => [d.ref, d.warnings]));

    expect(warnings.get("ask#127")).toEqual(["a different answer to the same title is in ask#128"]);
    expect(warnings.get("ask#128")).toEqual(["a different answer to the same title is in ask#127"]);
    expect(warnings.get("ask#129")).toEqual([]);
  });
});

describe("reading the past", () => {
  test("shows a later answer as still open and hides later questions", async () => {
    const source = snapshotSource(
      [task(FILING, "")],
      [
        answered(130, "blue", { parentTaskId: FILING }),
        ask(131, { parentTaskId: FILING, createdAt: "2026-01-20T00:00:00.000Z" }),
      ]
    );

    const { decisions } = await findPriorDecisions(FILING, source, {
      asOf: "2026-01-11T00:00:00.000Z",
    });

    expect(refs(decisions)).toEqual(["ask#130"]);
    expect(decisions[0]?.status).toBe("open");
    expect(decisions[0]?.choice).toBeUndefined();
    expect(decisions[0]?.answeredAt).toBeUndefined();
  });

  test("counts what each past filing would have listed, without the filing itself", async () => {
    const at = (day: number) => `2026-01-${day}T00:00:00.000Z`;
    const filings = [
      ask(132, { parentTaskId: FILING, createdAt: at(10) }),
      ask(133, { parentTaskId: FILING, createdAt: at(11) }),
      ask(134, { parentTaskId: CITED, createdAt: at(12) }),
      ask(135, { parentTaskId: BEYOND, createdAt: at(13) }),
    ];
    const source = snapshotSource([task(FILING, ""), task(CITED, `See ${FILING}.`)], filings);

    const fanOut = await measureFanOut(filings, source);

    expect(fanOut).toMatchObject({ filings: 4, incomplete: 1, withNone: 1, median: 1, max: 2 });
    expect(fanOut.incompleteFilings).toEqual([
      { ref: "ask#135", gaps: [`${BEYOND} is unavailable in the current project`] },
    ]);
    // Include exact candidate IDs so relevance can be checked without logging answer text.
    expect(fanOut.perFiling).toEqual([
      { ref: "ask#132", listed: 0, open: 0, answered: 0, sameTask: 0, prior: [] },
      { ref: "ask#133", listed: 1, open: 1, answered: 0, sameTask: 1, prior: ["ask#132"] },
      {
        ref: "ask#134",
        listed: 2,
        open: 2,
        answered: 0,
        sameTask: 0,
        prior: ["ask#132", "ask#133"],
      },
    ]);
  });
});

describe("renderPriorDecisions", () => {
  const render = async (tasks: LinkedTask[], asks: Ask[]) =>
    renderPriorDecisions(await findPriorDecisions(FILING, snapshotSource(tasks, asks)));

  test("says that a link does not make the questions the same", async () => {
    const text = await render(
      [task(FILING, "")],
      [answered(136, "blue", { parentTaskId: FILING })]
    );

    expect(text).toContain("ask#136");
    expect(text).toContain("A link does not show that the questions are the same.");
  });

  test("tells an empty complete search from an incomplete one", async () => {
    const empty = await render([task(FILING, "")], []);
    const incomplete = await render([task(FILING, "See ask#137.")], []);

    expect(empty).toContain("No linked question or operator answer was found.");
    expect(empty).not.toContain("INCOMPLETE");
    expect(incomplete).toContain("INCOMPLETE");
    expect(incomplete).toContain("ask#137 was not found");
    expect(incomplete).not.toContain("No linked question or operator answer was found.");
  });
});

describe("scope of an earlier answer", () => {
  test("rejects lookalike IDs and keeps both option and context without control characters", async () => {
    const source = snapshotSource(
      [task(FILING, "task#140 ask#141x xmt#900003 ask%23142"), task(CITED, "ask#140")],
      [
        answered(140, "green"),
        answered(141, "blue"),
        answered(142, "blue", {
          response: {
            responder: "operator",
            payload: { chosen: "blue", note: "Only in the test room." },
            note: "Move one sample.\u001b[0m",
          },
        }),
      ]
    );
    const report = await findPriorDecisions(FILING, source);
    expect(refs(report.decisions)).toEqual(["ask#142"]);
    const rendered = renderPriorDecisions(report);
    for (const phrase of ["Paint it blue", "Move one sample.", "Only in the test room."]) {
      expect(rendered).toContain(phrase);
    }
    expect(rendered).not.toContain("\u001b");
  });

  test("does not offer another agent's open review as an operator question", async () => {
    const source = snapshotSource(
      [task(FILING, "")],
      [
        ask(143, { parentTaskId: FILING, kind: "quality.review", routingTarget: "reviewer" }),
        ask(144, { parentTaskId: FILING, kind: "quality.review" }),
      ]
    );
    expect(refs((await findPriorDecisions(FILING, source)).decisions)).toEqual(["ask#144"]);
  });

  test("a fresh question with no answer date cannot leak a later choice into a replay", async () => {
    const source = snapshotSource(
      [task(FILING, "")],
      [
        answered(145, "blue", {
          parentTaskId: FILING,
          respondedAt: undefined,
          closedAt: undefined,
        }),
        ask(146, { parentTaskId: FILING, state: "cancelled", closedAt: "2026-02-01T00:00:00Z" }),
      ]
    );
    const report = await findPriorDecisions(FILING, source, { asOf: "2026-01-15T00:00:00Z" });
    expect(report.complete).toBe(false);
    expect(report.decisions).toMatchObject([{ ref: "ask#146", status: "open" }]);
    expect(report.gaps.join(" ")).toContain("ask#145");
  });

  test("treats a cycle as a single pass, never promoting a comment into an answer", async () => {
    const source = snapshotSource(
      [task(FILING, PARENT, { parentId: PARENT }), task(PARENT, FILING)],
      [
        answered(147, "", {
          parentTaskId: PARENT,
          response: { responder: "operator", payload: {}, note: "Please explain the trade-off." },
        }),
      ]
    );
    const report = await findPriorDecisions(FILING, source);
    expect(report.tasksRead).toBe(2);
    expect(report.decisions[0]?.choice).toBeUndefined();
    expect(report.decisions[0]?.note).toBe("Please explain the trade-off.");
    expect(report.decisions[0]?.warnings).toContain("the recorded answer could not be read");
  });
});

describe("prior decision command", () => {
  test("accepts one task or a reproducible sample, never a mutation", () => {
    expect(parseLookupArgs(["--task", FILING, "--exclude-ask", "ask#145"])).toMatchObject({
      taskId: FILING,
      excludeAsk: "ask#145",
      details: false,
    });
    expect(parseLookupArgs(["--measure", "20", "--until", "2026-12-01T00:00:00Z"])).toMatchObject({
      size: 20,
    });
    for (const args of [
      [],
      ["--task", "mt#1x"],
      ["--task", FILING, "--execute"],
      ["--task", FILING, "--measure", "5"],
      ["--measure", "20", "--details"],
      ["--measure", "20", "--until", "not-a-date"],
      ["--measure", "-1"],
    ]) {
      expect(() => parseLookupArgs(args)).toThrow();
    }
  });

  test("one read per level across multiple filings and no recursive expansion", async () => {
    const tasks = [
      task(FILING, "", { parentId: PARENT }),
      task(PARENT, CITED),
      task(CITED, `See ask#180 and ${BEYOND}`),
      task(BEYOND, "Unused"),
    ];
    const prior = answered(180, "blue", { parentTaskId: BEYOND });
    const filings = [181, 182].map((n) =>
      ask(n, { parentTaskId: FILING, createdAt: "2026-02-01T00:00:00Z" })
    );
    const calls: string[][] = [];
    const rows = await lookupBatch([FILING, FILING], {
      async roots(ids) {
        calls.push([...ids]);
        return tasks.slice(0, 2);
      },
      async links(ids) {
        calls.push([...ids]);
        return tasks.filter((t) => ids.includes(t.id));
      },
      async questions(ids, refs) {
        calls.push([...ids, ...refs]);
        return [prior, ...filings];
      },
    });
    expect(calls).toEqual([[FILING], [CITED], [FILING, PARENT, CITED, "ask#180"]]);
    const counts = await measureFanOut(filings, rows);
    expect(counts.perFiling.map((r) => r.answered)).toEqual([1, 1]);
    expect(counts.perFiling.map((r) => r.listed)).toEqual([1, 1]);
    expect(counts.perFiling.map((r) => r.prior)).toEqual([["ask#180"], ["ask#180"]]);
    expect(JSON.stringify(counts)).not.toContain("Paint it blue");
  });

  test("default output identifies the record without disclosing its contents", async () => {
    const result = await findPriorDecisions(
      FILING,
      snapshotSource(
        [task(FILING, "ask#190")],
        [
          answered(190, "green", {
            response: {
              responder: "operator",
              payload: { chosen: "green" },
              note: TUESDAY_NOTE,
            },
          }),
        ]
      )
    );
    const refsOnly = displayLookup(result, false);
    expect(refsOnly).toContain("ask#190");
    for (const text of [TUESDAY_NOTE, "green", "Question 190"])
      expect(refsOnly).not.toContain(text);
    const local = displayLookup(result, true);
    expect(local).toContain("Paint it green");
    expect(local).toContain(TUESDAY_NOTE);
  });

  test("a reworded filing on the same task exposes the earlier choice and its limits", async () => {
    const previous = answered(191, "blue", {
      title: "Pick the gallery color",
      parentTaskId: FILING,
      response: {
        responder: "operator",
        payload: { chosen: "blue" },
        note: "Only the display panel.",
      },
    });
    const later = ask(192, {
      title: "Which sample needs paint?",
      parentTaskId: FILING,
      createdAt: "2026-02-01T00:00:00Z",
    });
    const source = snapshotSource([task(FILING, "")], [previous, later]);
    const result = await findPriorDecisions(FILING, source, { asOf: later.createdAt });
    expect(result.decisions).toMatchObject([
      {
        ref: "ask#191",
        note: "Only the display panel.",
        choice: { label: "Paint it blue", value: "blue" },
      },
    ]);
  });

  test("a probe cannot stand in for the operator's decision", async () => {
    const source = snapshotSource(
      [task(FILING, "ask#193 and ask#194")],
      [
        answered(193, "blue", { title: "[Probe] test only" }),
        answered(194, "blue", { metadata: { commitMessage: "automatic event" } }),
      ]
    );
    const report = await findPriorDecisions(FILING, source);
    expect(report.decisions).toHaveLength(0);
    expect(report.leftOut.map((x) => x.ref)).toEqual(["ask#193", "ask#194"]);
  });
});

describe("unverified prior answers", () => {
  test("a relayed answer prompts a source check and never turns into an approval", async () => {
    const source = snapshotSource(
      [task(FILING, "ask#201")],
      [
        answered(201, "blue", {
          kind: APPROVAL_KIND,
          response: {
            responder: "operator (reported in chat)",
            payload: { message: "Private quote." },
          },
        }),
      ]
    );
    const report = await findPriorDecisions(FILING, source);
    expect(report.decisions).toEqual([]);
    expect(report.leftOut).toEqual([
      {
        ref: "ask#201",
        reason: "unverified relay, check the original conversation before asking again",
      },
    ]);
    for (const output of [displayLookup(report, false), renderPriorDecisions(report)]) {
      expect(output).toContain("ask#201");
      expect(output).toContain("check the original conversation");
      expect(output).not.toContain("Private quote.");
      expect(output).not.toContain("No linked question");
    }
  });
});

test("a broken reference identifies the incomplete filing without counting it as zero", async () => {
  const filing = ask(202, { parentTaskId: FILING });
  const source = snapshotSource([task(FILING, "See ask#203")], [filing]);
  const report = await measureFanOut([filing], source);
  expect(report.incompleteFilings).toEqual([{ ref: "ask#202", gaps: ["ask#203 was not found"] }]);
  expect(report.withNone).toBe(0);
  expect(report.perFiling).toHaveLength(0);
  expect(JSON.stringify(report)).not.toContain(filing.question);
});

test("private details keep the numbered answer separate from the whole reply", async () => {
  const question = "Which color should sample 204 have?";
  const part = { number: 1, question, text: "Green for the display." };
  const message =
    "1. Green for the display. 2. Leave the poster. Both decisions expire on Tuesday.";
  const answer = answered(204, "green", {
    parentTaskId: FILING,
    question,
    response: {
      responder: "operator",
      answeredVia: "chat",
      payload: { chosen: "green" },
      note: "Indoors only.",
      inChat: {
        chat: "example",
        at: "2026-01-12T00:00:00.000Z",
        lineId: "example-reply",
        quote: part.text,
        message,
        part,
        recordedBy: "test-agent",
        title: "Question 204",
        question,
        questionShownBefore: true,
        saidBefore: question,
      },
    },
  });
  const report = await findPriorDecisions(FILING, snapshotSource([task(FILING, "")], [answer]));
  const details = displayLookup(report, true);
  expect(details).toContain(message);
  expect(report.decisions[0]).toMatchObject({
    words: part.text,
    wholeReply: message,
    selectedPart: part,
    note: answer.response?.note,
    choice: { value: "green" },
  });
  const summary = displayLookup(report, false);
  for (const text of [part.text, part.question, "Both decisions expire", "Indoors only."]) {
    expect(summary).not.toContain(text);
  }
});

test("unrouted decisions and approvals stay visible for inspection before filing", async () => {
  const pending = { parentTaskId: FILING, routingTarget: undefined };
  const source = snapshotSource(
    [task(FILING, "")],
    [
      ask(205, { ...pending, state: "detected" }),
      ask(206, { ...pending, state: "classified", kind: APPROVAL_KIND }),
      ask(207, { ...pending, state: "classified", kind: "coordination.notify" }),
      ask(208, { parentTaskId: FILING, routingTarget: "policy", state: "routed" }),
      ask(209, { parentTaskId: FILING }),
    ]
  );
  const report = await findPriorDecisions(FILING, source);
  expect(refs(report.decisions)).toEqual(["ask#205", "ask#206", "ask#209"]);
  for (const row of report.decisions.slice(0, 2)) {
    expect(row.status).toBe("open");
    expect(row.warnings.join(" ")).toContain(ROUTING_PENDING);
    expect(row.choice).toBeUndefined();
  }
  expect(displayLookup(report, false)).toContain(ROUTING_PENDING);
  expect(report.decisions[2]?.warnings).toEqual([]);
});

test("an unrouted question of another kind is not dropped from a complete search", async () => {
  const pending = { parentTaskId: FILING, routingTarget: undefined, state: "classified" as const };
  const source = snapshotSource(
    [task(FILING, "")],
    [
      ask(210, { ...pending, kind: "stuck.unblock" }),
      ask(211, { ...pending, kind: "information.retrieve" }),
      ask(212, { ...pending, kind: "capability.escalate" }),
      ask(213, { ...pending, kind: "quality.review" }),
      ask(214, { parentTaskId: FILING, kind: "stuck.unblock", routingTarget: "peer" }),
    ]
  );
  const report = await findPriorDecisions(FILING, source);
  expect(refs(report.decisions)).toEqual(["ask#210", "ask#211", "ask#212", "ask#213"]);
  for (const row of report.decisions) {
    expect(row.warnings.join(" ")).toContain(ROUTING_PENDING);
  }
  expect(report.leftOut).toEqual([{ ref: "ask#214", reason: "not a question for the operator" }]);
});
