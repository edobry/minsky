/**
 * Every ask, task and answer here is made up. Real records are private and stay out of this file.
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/pg-proxy";
import { parseAuditArgs, publicReport, readAuditSnapshot } from "../asks-follow-through";
import {
  buildFollowThroughReport,
  exclusionOf,
  isOpenStatus,
  parentStateOf,
  projectFollowThrough,
  readOperatorAnswer,
  sampleAcrossAges,
  type AskRow,
  type Exclusion,
  type FollowThroughSnapshot,
  type OpenTaskRow,
} from "./ask-follow-through";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const OTHER_PROJECT = "22222222-2222-4222-8222-222222222222";
const PARENT = "mt#10";
const OWNER = "mt#20";
const AUDIT = "mt#30";
const RELAYED = "relayed-by-agent";

function ask(number: number, overrides: Partial<AskRow> = {}): AskRow {
  const tail = String(number).padStart(12, "0");
  return {
    id: `${String(number).padStart(8, "a")}-0000-4000-8000-${tail}`,
    shortId: `ask#${number}`,
    kind: "direction.decide",
    state: "closed",
    projectId: PROJECT,
    parentTaskId: PARENT,
    requestor: "an-agent",
    title: "Paint the boat red or blue?",
    machineFiled: false,
    respondedAt: "2026-01-01T00:00:00.000Z",
    options: [{ label: "Red", value: "red", description: "Repaint in spring" }],
    response: { responder: "operator", payload: { chosen: "red", option: "red" } },
    ...overrides,
  };
}

function openTask(id: string, spec: string | null, title = "A task"): OpenTaskRow {
  return { id, title, spec };
}

function snapshot(overrides: Partial<FollowThroughSnapshot> = {}): FollowThroughSnapshot {
  return {
    projectId: PROJECT,
    asks: [ask(7)],
    relatedAskIds: [],
    parents: [{ id: PARENT, status: "DONE", projectId: PROJECT }],
    openTasks: [],
    ...overrides,
  };
}

const refs = (rows: readonly { ref: string }[]) => rows.map((row) => row.ref);

describe("readOperatorAnswer", () => {
  test("resolves the chosen value to its option", () => {
    expect(readOperatorAnswer(ask(1))).toEqual({
      choice: "red",
      choiceLabel: "Red",
      choiceDescription: "Repaint in spring",
      notes: [],
    });
  });

  test("keeps the note beside the payload and the note inside it", () => {
    const answer = readOperatorAnswer(
      ask(1, {
        response: {
          responder: "operator",
          note: "Only below the waterline",
          payload: { chosen: "red", option: "red", note: "Not this week" },
        },
      })
    );

    expect(answer?.notes).toEqual(["Only below the waterline", "Not this week"]);
  });

  test("keeps what an agent added to a chat answer apart from the operator's words", () => {
    const answer = readOperatorAnswer(
      ask(1, {
        response: {
          responder: "operator",
          answeredVia: "chat",
          inChat: { message: "red, and the mast too", note: "Agent's reading" },
          payload: { chosen: "red", option: "red" },
        },
      })
    );

    expect(answer?.notes).toEqual(["red, and the mast too"]);
    expect(answer?.recorderNote).toBe("Agent's reading");
  });

  test("reads a typed message and an approval", () => {
    const typed = ask(1, { response: { responder: "operator", payload: { message: "Do both" } } });
    const refused = ask(1, { response: { responder: "operator", payload: { approved: false } } });

    expect(readOperatorAnswer(typed)?.message).toBe("Do both");
    expect(readOperatorAnswer(refused)?.approved).toBe(false);
  });

  test("a choice that is none of the options keeps its raw value", () => {
    const answer = readOperatorAnswer(
      ask(1, { response: { responder: "operator", payload: { chosen: "green" } } })
    );

    expect(answer?.choice).toBe("green");
    expect(answer?.choiceLabel).toBeUndefined();
  });

  test.each([
    ["no response", null],
    ["an empty payload", { responder: "operator", payload: {} }],
    ["a blank choice", { responder: "operator", payload: { chosen: " " } }],
    ["an unknown shape", { responder: "operator", payload: [1] }],
  ])("%s gives no answer", (_name, response) => {
    expect(readOperatorAnswer(ask(1, { response }))).toBeNull();
  });
});

describe("exclusionOf", () => {
  test("an answer the operator gave in this project is kept", () => {
    expect(exclusionOf(ask(1), PROJECT)).toBeNull();
    expect(exclusionOf(ask(1, { state: "responded" }), PROJECT)).toBeNull();
  });

  test.each<[string, Partial<AskRow>, Exclusion]>([
    ["another project", { projectId: OTHER_PROJECT }, "other-project"],
    ["no project", { projectId: null }, "no-project"],
    ["another kind", { kind: "quality.review" }, "other-kind"],
    ["a cancelled ask", { state: "cancelled" }, "not-answered"],
    ["no response", { response: null }, "not-operator"],
    ["a policy close", { response: { responder: "policy", payload: {} } }, "not-operator"],
    [
      "an agent's denial that names the operator",
      { response: { responder: "agent (not the operator)", payload: { approved: true } } },
      "not-operator",
    ],
    [
      "an answer an agent says it relayed",
      { response: { responder: "operator (relayed by an agent)", payload: { chosen: "red" } } },
      RELAYED,
    ],
    ["a commit authorization", { machineFiled: true }, "machine-filed"],
    ["a live probe", { requestor: "agent:mt1-live-probe" }, "synthetic"],
    ["a bracketed probe title", { title: "[audit probe 2] Pick one" }, "synthetic"],
    ["a test marked to ignore", { title: "Test by an agent, please ignore" }, "synthetic"],
    [
      "an unreadable payload",
      { response: { responder: "operator", payload: {} } },
      "unreadable-answer",
    ],
  ])("%s is excluded", (_name, overrides, reason) => {
    expect(exclusionOf(ask(1, overrides), PROJECT)).toEqual(reason);
  });

  test("contradictory choices are visible in the exclusions", () => {
    const response = { responder: "operator", payload: { chosen: "red", option: "blue" } };
    expect(exclusionOf(ask(1, { response }), PROJECT)).toBe("unreadable-answer");
  });

  test("a real question about tests is not synthetic", () => {
    expect(exclusionOf(ask(1, { title: "May I run the probe test on the boat?" }), PROJECT)).toBe(
      null
    );
  });
});

describe("citations", () => {
  const target = ask(818);

  // Exercise the project lookup so a prefix must be unique before the citation can count.
  function cited(text: string) {
    const data = snapshot({ asks: [target], openTasks: [openTask(OWNER, text)] });
    return refs(projectFollowThrough(data, {}).citedOnly);
  }

  test.each([
    ["the short id", "See ask#818."],
    ["the short id in upper case", "See ASK#818"],
    ["a URL encoded short id", "minsky://ask/ask%23818"],
    ["the full id", `minsky://ask/${target.id}`],
    ["an id prefix", `ask ${target.id.slice(0, 8)}, answered`],
    ["a longer id prefix", `(${target.id.slice(0, 13)})`],
  ])("%s counts", (_name, text) => {
    expect(cited(text)).toEqual(["ask#818"]);
  });

  test.each([
    ["a longer number", "See ask#8186"],
    ["a shorter number", "See ask#81"],
    ["another word that ends in ask", "task#818"],
    ["word suffix", "ask#818suffix"],
    ["a partial longer reference", "ask#818_2"],
    ["a task with the same number", "mt#818"],
    ["another id with the same start", `${target.id.slice(0, 13)}-4000-8000-999999999999`],
    ["an id inside a longer hex string", `ff${target.id.slice(0, 8)}`],
    ["fewer than eight characters", target.id.slice(0, 7)],
  ])("%s does not count", (_name, text) => {
    expect(cited(text)).toEqual([]);
  });
});

describe("ambiguous citations", () => {
  const first = ask(41);
  const prefix = first.id.slice(0, 8);
  const second = ask(42, { id: `${prefix}-1234-4000-8000-000000000002` });

  test("a shared prefix neither hides an answer nor qualifies an owner", () => {
    const data = snapshot({
      asks: [first, second],
      openTasks: [openTask(OWNER, `Is this ${prefix}?`)],
    });
    const result = projectFollowThrough(data, { owners: [{ ask: "ask#41", task: OWNER }] });
    expect(refs(result.noOpenCitation)).toEqual(["ask#41", "ask#42"]);
    expect(result.ambiguousReferences).toEqual([{ task: OWNER, prefix, matches: 2 }]);
    expect(result.refusedOwners[0]?.reason).toBe("task-does-not-name-ask");
    expect(result.owned).toEqual([]);
  });

  test("an Ask outside the answer set still disambiguates a shared prefix", () => {
    const data = snapshot({
      asks: [first],
      relatedAskIds: [second.id],
      openTasks: [openTask(AUDIT, prefix), openTask(OWNER, first.id.slice(0, 13))],
    });
    const result = projectFollowThrough(data, {});
    expect(result.citedOnly[0]?.citedBy).toEqual([OWNER]);
    expect(result.ambiguousReferences).toEqual([{ task: AUDIT, prefix, matches: 2 }]);
  });

  test("an exact reference stays valid even beside an ambiguous one", () => {
    const data = snapshot({
      asks: [first, second],
      openTasks: [openTask(OWNER, `${prefix} ${first.id} ask#42`)],
    });
    const result = projectFollowThrough(data, {});
    expect(refs(result.citedOnly)).toEqual(["ask#41", "ask#42"]);
    expect(result.ambiguousReferences).toHaveLength(1);
  });
});

describe("parentStateOf", () => {
  const parents = new Map([
    ["mt#1", { id: "mt#1", status: "DONE", projectId: PROJECT }],
    ["mt#2", { id: "mt#2", status: "CLOSED", projectId: PROJECT }],
    ["mt#3", { id: "mt#3", status: "BLOCKED", projectId: PROJECT }],
    ["mt#4", { id: "mt#4", status: null, projectId: PROJECT }],
    ["mt#5", { id: "mt#5", status: "DONE", projectId: OTHER_PROJECT }],
    ["mt#6", { id: "mt#6", status: "RETIRED", projectId: PROJECT }],
  ]);

  test.each([
    ["mt#1", "finished"],
    ["mt#2", "finished"],
    ["mt#3", "open"],
    ["mt#4", "unknown"],
    ["mt#5", "unknown"],
    ["mt#6", "unknown"],
    ["mt#99", "not-found"],
    [null, "none"],
    ["", "none"],
  ])("%p is %s", (parentTaskId, state) => {
    expect(parentStateOf(parentTaskId, parents, PROJECT)).toBe(state as never);
  });

  test("a status nobody knows is not open", () => {
    expect(isOpenStatus("TODO")).toBe(true);
    expect(isOpenStatus("DONE")).toBe(false);
    expect(isOpenStatus("RETIRED")).toBe(false);
    expect(isOpenStatus(null)).toBe(false);
  });
});

describe("projectFollowThrough", () => {
  test("separates no citation, citation only and a reviewed owner", () => {
    const data = snapshot({
      asks: [ask(1), ask(2), ask(3)],
      openTasks: [openTask(AUDIT, "Found ask#2 and ask#3"), openTask(OWNER, "Carries out ask#3")],
    });

    const result = projectFollowThrough(data, { owners: [{ ask: "ask#3", task: OWNER }] });

    expect(refs(result.noOpenCitation)).toEqual(["ask#1"]);
    expect(refs(result.citedOnly)).toEqual(["ask#2"]);
    expect(result.citedOnly[0]?.citedBy).toEqual([AUDIT]);
    expect(refs(result.owned)).toEqual(["ask#3"]);
    expect(result.owned[0]?.owner).toBe(OWNER);
  });

  test("a citation never becomes an owner by itself", () => {
    const data = snapshot({ openTasks: [openTask(OWNER, "Implements ask#7 in full")] });

    const result = projectFollowThrough(data, {});

    expect(result.owned).toEqual([]);
    expect(refs(result.citedOnly)).toEqual(["ask#7"]);
  });

  test("a citation in the title counts, also without a spec", () => {
    const data = snapshot({ openTasks: [openTask(OWNER, null, "Carry out ask#7")] });

    expect(refs(projectFollowThrough(data, {}).citedOnly)).toEqual(["ask#7"]);
  });

  test("an owner is refused when the task is not open or does not name the ask", () => {
    const data = snapshot({ openTasks: [openTask(OWNER, "Something else")] });

    const result = projectFollowThrough(data, {
      owners: [
        { ask: "ask#7", task: OWNER },
        { ask: "ask#7", task: "mt#999" },
        { ask: "ask#404", task: OWNER },
      ],
    });

    expect(refs(result.noOpenCitation)).toEqual(["ask#7"]);
    expect(result.refusedOwners.map((each) => each.reason)).toEqual([
      "task-does-not-name-ask",
      "task-not-open-here",
      "ask-not-a-candidate",
    ]);
  });

  test("an answer whose parent is open is counted and not listed", () => {
    const data = snapshot({ parents: [{ id: PARENT, status: "TODO", projectId: PROJECT }] });

    const result = projectFollowThrough(data, {});

    expect(result.noOpenCitation).toEqual([]);
    expect(result.counts.parents.open).toBe(1);
  });

  test("missing and unknown parents are listed and counted apart", () => {
    const data = snapshot({
      asks: [
        ask(1),
        ask(2, { parentTaskId: null }),
        ask(3, { parentTaskId: "mt#404" }),
        ask(4, { parentTaskId: "mt#5" }),
      ],
      parents: [
        { id: PARENT, status: "DONE", projectId: PROJECT },
        { id: "mt#5", status: "DONE", projectId: null },
      ],
    });

    const result = projectFollowThrough(data, {});

    // A parent with unknown scope used to inflate the uncited count. Only verified gaps belong here.
    expect(result.noOpenCitation.map((row) => row.parentState)).toEqual([
      "finished",
      "none",
      "not-found",
    ]);
    expect(result.unresolvedParents).toEqual(["ask#4"]);
    expect(result.counts.noOpenCitation).toBe(3);
    expect(result.counts.parents).toEqual({
      finished: 1,
      open: 0,
      none: 1,
      "not-found": 1,
      unknown: 1,
    });
  });

  test("a reviewed citation cannot conceal an unresolved parent", () => {
    const data = snapshot({
      asks: [ask(1), ask(2, { parentTaskId: "mt#5" })],
      parents: [
        { id: PARENT, status: "DONE", projectId: OTHER_PROJECT },
        { id: "mt#5", status: null, projectId: PROJECT },
      ],
      openTasks: [openTask(OWNER, "See ask#1 and ask#2")],
    });
    const report = publicReport(data, {
      sample: 2,
      omitTasks: [],
      owners: [{ ask: "ask#1", task: OWNER }],
    });
    expect(report.unresolvedParents).toEqual(["ask#1", "ask#2"]);
    expect(report.asStored.reviewQueue).toEqual([]);
    expect(report.asStored.owned).toEqual([]);
    expect(report.asStored.citedOnly).toEqual([]);
    expect(report.asStored.refusedOwners[0]?.reason).toBe("ask-not-a-candidate");
    expect(report.sample).toEqual([]);
  });

  test("the counts add up and excluded asks are named", () => {
    const data = snapshot({
      asks: [
        ask(1),
        ask(2, { requestor: "live-probe" }),
        ask(3, { response: { responder: "policy", payload: {} } }),
        ask(4, { response: { responder: "operator (relayed)", payload: { chosen: "red" } } }),
      ],
    });

    const { counts, excluded } = projectFollowThrough(data, {});

    expect(counts.read).toBe(4);
    expect(counts.kept).toBe(1);
    expect(counts.excluded).toEqual({ synthetic: 1, "not-operator": 1, [RELAYED]: 1 });
    // Closes by a rule are thousands; only exclusions a person may want to overrule are named.
    expect(excluded).toEqual([
      { ref: "ask#2", reason: "synthetic" },
      { ref: "ask#4", reason: RELAYED },
    ]);
  });

  test("orders by answer time, then number, whatever order the rows came in", () => {
    const early = "2025-05-01T00:00:00.000Z";
    const asks = [ask(10), ask(9), ask(100, { respondedAt: early }), ask(5, { respondedAt: null })];

    const forward = projectFollowThrough(snapshot({ asks }), {});
    const backward = projectFollowThrough(snapshot({ asks: [...asks].reverse() }), {});

    expect(refs(forward.noOpenCitation)).toEqual(["ask#100", "ask#9", "ask#10", "ask#5"]);
    expect(backward).toEqual(forward);
  });

  test("the rows carry no question, choice or note", () => {
    const row = projectFollowThrough(snapshot(), {}).noOpenCitation[0];

    expect(JSON.stringify(row)).not.toContain("boat");
    expect(JSON.stringify(row)).not.toContain("red");
  });
});

describe("buildFollowThroughReport", () => {
  const data = snapshot({
    openTasks: [openTask(OWNER, "Carries out ask#7"), openTask(AUDIT, "Example: ask#7")],
  });
  const owners = [{ ask: "ask#7", task: OWNER }];

  test("the same records with the owner left out put the answer back on a list", () => {
    const report = buildFollowThroughReport(data, { owners, omitTasks: [OWNER] });

    expect(refs(report.asStored.owned)).toEqual(["ask#7"]);
    expect(report.asStored.citedOnly).toEqual([]);
    expect(report.withOmission?.owned).toEqual([]);
    expect(report.asStored.reviewQueue).toEqual([]);
    expect(report.withOmission?.reviewQueue).toEqual(["ask#7"]);
    // An audit reference excludes the answer from the literal uncited list on both sides.
    expect(report.asStored.noOpenCitation).toEqual([]);
    expect(report.withOmission?.noOpenCitation).toEqual([]);
    expect(report.withOmission?.citedOnly[0]?.citedBy).toEqual([AUDIT]);
    expect(report.withOmission?.counts.read).toBe(report.asStored.counts.read);
  });

  test("omitting the sole citation puts the answer on both lists", () => {
    const only = snapshot({ openTasks: [openTask(OWNER, "Carries out ask#7")] });
    const report = buildFollowThroughReport(only, { owners, omitTasks: [OWNER] });
    expect(report.asStored.noOpenCitation).toEqual([]);
    expect(report.asStored.reviewQueue).toEqual([]);
    expect(refs(report.withOmission?.noOpenCitation ?? [])).toEqual(["ask#7"]);
    expect(report.withOmission?.reviewQueue).toEqual(["ask#7"]);
  });

  test("with every task that names it left out, nothing names the answer", () => {
    const report = buildFollowThroughReport(data, { owners, omitTasks: [OWNER, AUDIT] });

    expect(refs(report.withOmission?.noOpenCitation ?? [])).toEqual(["ask#7"]);
  });

  test("an omitted task that is not among the open ones is reported", () => {
    const report = buildFollowThroughReport(data, { owners, omitTasks: ["mt#999"] });

    expect(report.omittedNotFound).toEqual(["mt#999"]);
  });

  test("the omission also removes the open parent from the comparison", () => {
    const report = buildFollowThroughReport(
      snapshot({
        parents: [{ id: PARENT, status: "TODO", projectId: PROJECT }],
        openTasks: [openTask(PARENT, "Pending work")],
      }),
      { omitTasks: [PARENT] }
    );
    expect(report.asStored.counts.parents.open).toBe(1);
    expect(report.withOmission?.counts.parents["not-found"]).toBe(1);
    expect(refs(report.withOmission?.noOpenCitation ?? [])).toEqual(["ask#7"]);
  });

  test("without an omission there is one projection", () => {
    expect(buildFollowThroughReport(data, { owners }).withOmission).toBeUndefined();
  });
});

describe("sampleAcrossAges", () => {
  const row = (ref: string, kind: string) => ({ ref, kind });
  const decisions = Array.from({ length: 30 }, (_, i) => row(`d${i}`, "direction.decide"));
  const approvals = Array.from({ length: 4 }, (_, i) => row(`a${i}`, "authorization.approve"));

  test("takes both kinds, from the oldest to the newest", () => {
    const sample = refs(sampleAcrossAges([...decisions, ...approvals], 12));

    expect(sample).toHaveLength(12);
    expect(sample).toContain("d0");
    expect(sample).toContain("d29");
    expect(sample.filter((ref) => ref.startsWith("a"))).toEqual(["a0", "a1", "a2", "a3"]);
    expect(new Set(sample).size).toBe(12);
  });

  test("returns everything when fewer rows exist than were asked for", () => {
    expect(sampleAcrossAges(approvals, 20)).toEqual(approvals);
  });
});

describe("the project audit query", () => {
  test("unscoped parents, true orphans and colliding identifiers stay distinct", async () => {
    // Exercise the real Drizzle selects on in-memory relational data. Only positional
    // parameters change. PostgreSQL types and permissions are checked separately.
    const sql = new Database(":memory:");
    try {
      sql.exec(`
        create table asks (
          id text, short_id text, kind text, state text, project_id text, parent_task_id text,
          requestor text, title text, metadata text, responded_at text, options text, response text
        );
        create table tasks (id text, status text, project_id text, title text);
        create table task_specs (task_id text, content text);
      `);
      const secretTitle = "out-of-project title";
      const foreignParent = "mt#51";
      const unassignedParent = "mt#52";
      const missingParent = "mt#53";
      const writeTask = sql.query("insert into tasks values (?, ?, ?, ?)");
      writeTask.run(foreignParent, "TODO", OTHER_PROJECT, secretTitle);
      writeTask.run(unassignedParent, "DONE", null, secretTitle);
      writeTask.run(PARENT, "DONE", PROJECT, "Finished work");
      const first = ask(1);
      const prefix = first.id.slice(0, 8);
      writeTask.run(AUDIT, "TODO", PROJECT, prefix);
      const put = sql.query("insert into asks values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      for (const item of [
        first,
        ask(2, { parentTaskId: foreignParent }),
        ask(3, { parentTaskId: unassignedParent }),
        ask(4, { parentTaskId: missingParent }),
        ask(5, { id: `${prefix}-1234-4000-8000-000000000005`, state: "routed" }),
        ask(6, { id: `${prefix}-1234-4000-8000-000000000006`, projectId: OTHER_PROJECT }),
      ]) {
        put.run(
          item.id,
          item.shortId,
          item.kind,
          item.state,
          item.projectId,
          item.parentTaskId,
          item.requestor,
          item.title,
          "{}",
          null,
          null,
          JSON.stringify(item.response)
        );
      }
      const reads: string[] = [];
      const db = drizzle(async (statement, params) => {
        reads.push(statement);
        const rows = sql.query(statement.replace(/\$\d+/g, "?")).values(...params);
        expect(JSON.stringify(rows)).not.toContain(secretTitle);
        expect(JSON.stringify(rows)).not.toContain(OTHER_PROJECT);
        return { rows };
      });
      const data = await readAuditSnapshot(db, PROJECT);
      const report = publicReport(data, parseAuditArgs([]));
      expect(report.unresolvedParents).toEqual(["ask#2", "ask#3"]);
      expect(report.asStored.counts.parents["not-found"]).toBe(1);
      expect(report.asStored.counts.parents.finished).toBe(1);
      expect(report.asStored.counts.openTasks).toBe(1);
      expect(report.asStored.ambiguousReferences).toEqual([{ task: AUDIT, prefix, matches: 2 }]);
      expect(refs(report.asStored.noOpenCitation)).toEqual(["ask#1", "ask#4"]);
      expect(report.sample).toEqual(["ask#1", "ask#4"]);
      expect(reads.length).toBeLessThanOrEqual(3);
    } finally {
      sql.close();
    }
  });
});

describe("follow-through command", () => {
  test("accepts only explicit recorded references and positive sample sizes", () => {
    const settings = parseAuditArgs([
      "--owner",
      "ask#7=mt#20",
      "--omit-task",
      "mt#20",
      "--sample",
      "4",
    ]);
    expect(settings).toEqual({
      owners: [{ ask: "ask#7", task: "mt#20" }],
      omitTasks: ["mt#20"],
      sample: 4,
    });
    for (const args of [
      ["--sample", "0"],
      ["--sample", "1x"],
      ["--owner", "ask#7=foo"],
      ["--omit-task", "mt#2x"],
      ["--execute"],
    ]) {
      expect(() => parseAuditArgs(args)).toThrow();
    }
  });

  test("keeps private text out of the output and separates unverifiable parents from the sample", () => {
    const rows = snapshot({
      asks: [ask(1), ask(2, { parentTaskId: "mt#3" }), ask(3, { parentTaskId: null })],
      parents: [
        { id: PARENT, status: "DONE", projectId: PROJECT },
        { id: "mt#3", status: null, projectId: PROJECT },
      ],
    });
    const report = publicReport(rows, parseAuditArgs([]));
    expect(report.sample).toEqual(["ask#1", "ask#3"]);
    expect(report.unresolvedParents).toEqual(["ask#2"]);
    const payload = JSON.stringify(report);
    // Check the exact choice, since the field name "asStored" also contains the letters red.
    for (const text of ["boat", '"red"', "Repaint", "an-agent"])
      expect(payload).not.toContain(text);
  });
});
