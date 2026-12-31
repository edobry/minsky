import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { fixtureReader, type FixtureRecord, type FixtureSet } from "./study-comparison";
import { createStudyVerifier, type StudyPermit, type StudyServices } from "./study-verifier";

const project = "indigo";
const source = "snapshot";
const indexRevision = "revision-1";
const created = 10_001;
const modified = 11_100;
const cutoff = 15_001;
const embedding = { model: "invented", vector: [1, 2] };
const yes = { inventory_matches: true, eligible_matches: true };
const no = { inventory_matches: false, eligible_matches: false };
const withheld = { inventory_matches: false, eligible_matches: true };
const unknown = { outcome: "inconclusive" } as const;

function item(id: string, patch: Partial<FixtureRecord> = {}): FixtureRecord {
  return {
    id,
    projectId: project,
    scope: "project",
    createdUs: created,
    updatedUs: modified,
    supersededBy: null,
    content: id,
    index: null,
    accessCount: 0,
    lastAccessedUs: null,
    ...patch,
  };
}

function inputs(): FixtureSet {
  return {
    source,
    indexRevision,
    complete: true,
    rows: [
      item("g", { projectId: "elsewhere" }),
      item("d", { supersededBy: "a" }),
      item("c", { projectId: null }),
      item("a", { index: structuredClone(embedding) }),
      item("b", { projectId: null, scope: "user" }),
      item("f", { createdUs: cutoff, updatedUs: cutoff }),
      item("e", { projectId: null, scope: "cross_project" }),
    ],
  };
}

// Independent recipe examples. The identifier breaks ties in creation time.
// Missing indexes stay in the ordered sequence. Access metadata is not an input.
const first = '["a","indigo","project",10001,11100,null,"a",["invented",[1,2]]]';
const second = '["b",null,"user",10001,11100,null,"b",null]';
const unbound = '["c",null,"project",10001,11100,null,"c",null]';
const superseded = '["d","indigo","project",10001,11100,"a","d",null]';
const shared = '["e",null,"cross_project",10001,11100,null,"e",null]';
const hash = (...records: string[]) =>
  createHash("sha256")
    .update(`[${records.join(",")}]`)
    .digest("hex");
const permit: StudyPermit = {
  study: "trial",
  permit: "observation",
  owner: "controller",
  project,
  source,
  indexRevision,
  recipe: "memory-fixture-v1",
  cutoffUs: cutoff,
  latestMs: 11,
  issuedMs: 30,
  expiresMs: 80,
  limitMs: 40,
  inventory: hash(first, second, unbound, superseded, shared),
  eligible: hash(first, second, shared),
};

function services(set: FixtureSet): StudyServices {
  return {
    now: () => 40,
    authority: () => ({ caller: permit.owner, registered: permit }),
    arm: () => () => undefined,
    claim: async () => "claimed",
    // The controller independently knows when f first existed.
    ...fixtureReader(set, new Map([["f", cutoff]])),
  };
}

async function inspect(set: FixtureSet) {
  const verify = createStudyVerifier(permit, services(set));
  return (await verify()).verdict;
}

function replace(set: FixtureSet, id: string, patch: Partial<FixtureRecord>) {
  const record = set.rows.find((row) => row.id === id);
  if (!record) throw new Error("Missing test row");
  Object.assign(record, patch);
}

describe("the fixture compares the surviving inventory and eligible rows", () => {
  test("order and both access fields are irrelevant, and verification never edits the source", async () => {
    const set = inputs();
    set.rows.reverse();
    replace(set, "a", { accessCount: 7, lastAccessedUs: 30_000 });
    const before = structuredClone(set);
    expect(await inspect(set)).toEqual(yes);
    expect(set).toEqual(before);
  });

  test("null vectors, scope, content, membership and supersession each affect their set", async () => {
    const cases: [string, Partial<FixtureRecord>, typeof yes][] = [
      ["a", { index: null }, no],
      ["a", { index: { ...embedding, vector: [2, 1] } }, no],
      ["a", { index: { ...embedding, model: "different" } }, no],
      ["a", { projectId: "elsewhere" }, no],
      ["a", { content: "revised" }, no],
      ["a", { supersededBy: "b" }, no],
      ["b", { index: embedding }, no],
      ["b", { scope: "project" }, no],
      ["c", { content: "unassigned" }, withheld],
      ["c", { projectId: project }, no],
      ["d", { content: "old" }, withheld],
      ["d", { supersededBy: null }, no],
      ["e", { content: "global" }, no],
      ["f", { content: "created at cutoff" }, yes],
      ["g", { content: "unrelated project" }, yes],
    ];
    for (const [id, change, expected] of cases) {
      const set = inputs();
      replace(set, id, change);
      expect(await inspect(set)).toEqual(expected);
    }
  });

  test("membership edited after the cutoff stays unknown even outside today's inventory", async () => {
    // Moving a prior member or rewriting its creation time cannot prove its earlier scope.
    for (const patch of [
      { projectId: "elsewhere", updatedUs: cutoff },
      { createdUs: cutoff, updatedUs: cutoff },
      { createdUs: cutoff + 1, updatedUs: cutoff + 1 },
    ]) {
      const set = inputs();
      replace(set, "a", patch);
      expect(await inspect(set)).toEqual(unknown);
    }
  });

  test("a later creation needs independent evidence with the exact original timestamp", async () => {
    for (const createdUs of [created, cutoff + 1]) {
      const set = inputs();
      replace(set, "f", { createdUs, updatedUs: createdUs });
      expect(await inspect(set)).toEqual(unknown);
    }
    const set = inputs();
    // With no independent record of f's creation, the present timestamp is insufficient.
    const verify = createStudyVerifier(permit, { ...services(set), ...fixtureReader(set) });
    expect((await verify()).verdict).toEqual(unknown);
  });

  test("a known deletion is different from incomplete visibility or duplicate membership", async () => {
    const set = inputs();
    set.rows = set.rows.filter((row) => row.id !== "b");
    expect(await inspect(set)).toEqual(no);
    expect(await inspect({ ...set, complete: false })).toEqual(unknown);
    set.rows.push(item("a"));
    expect(await inspect(set)).toEqual(unknown);
  });

  test("sub-millisecond timestamps are hashed and newer revisions cannot establish a match", async () => {
    const set = inputs();
    replace(set, "a", { updatedUs: modified + 1 });
    expect(await inspect(set)).toEqual(no);
    replace(set, "a", { updatedUs: cutoff + 1 });
    expect(await inspect(set)).toEqual(unknown);
    replace(set, "a", { updatedUs: modified, createdUs: NaN });
    expect(await inspect(set)).toEqual(unknown);
  });

  test("a revision at or after the cutoff is too new even within the same millisecond", async () => {
    for (const updatedUs of [cutoff, cutoff + 1]) {
      const set = inputs();
      replace(set, "a", { updatedUs });
      const pin = { ...permit, latestMs: Math.floor(cutoff / 1000) };
      const observer = services(set);
      observer.authority = () => ({ caller: pin.owner, registered: pin });
      const report = await createStudyVerifier(pin, observer)();
      expect(report.phase).toBe("compared");
      expect(report.verdict).toEqual(unknown);
    }
  });

  test("the two outputs read one view across concurrent changes and rollback closes it", async () => {
    const set = inputs();
    const api = services(set);
    const request = { deadlineMs: 70, signal: new AbortController().signal };
    const view = await api.begin(permit, request);
    replace(set, "a", { content: "later change" });
    expect(await view.compare()).toEqual([yes]);
    expect(await view.rollback()).toBe(true);
    expect(await view.release()).toBe(true);
    expect(await view.compare()).toBeUndefined();
    expect(await inspect(set)).toEqual(no);
  });

  test("missing fields and extra private fields cannot be mistaken for an absent index", async () => {
    for (const patch of [
      { index: undefined },
      { index: { vector: [], model: "invented" } },
      { index: { vector: [NaN], model: "invented" } },
      { unsupported: "PRIVATE" },
      { createdUs: 10_001.9 },
      { updatedUs: created - 1 },
    ]) {
      const set = inputs();
      const row = set.rows.find((r) => r.id === "b");
      if (!row) throw new Error("Missing fixture record");
      Object.assign(row, patch);
      expect(await inspect(set)).toEqual(unknown);
    }
  });

  test("changing index provenance cannot be mistaken for a valid negative", async () => {
    const set = inputs();
    set.indexRevision = "revision-2";
    expect(await inspect(set)).toEqual(unknown);
  });
});
