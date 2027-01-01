import { describe, expect, test } from "bun:test";
import { runQueue } from "./queue";

const FIRST = "b1";
const NEXT = "b2";
const OWNER = { area: "demo", holder: "h1", app: "codex", since: "t1" };
const active = {
  holder: OWNER.holder,
  app: OWNER.app,
  since: OWNER.since,
  phase: "active",
  log: [],
};
const owners = JSON.stringify({ demo: active });
const boundaryArg = "--boundary";
const DONE = "done";
const RUNNING = "running";
const BLOCKED = "blocked";
const WAITING = "waiting";
const ELIGIBLE = "eligible";
const REVIEW = "review";
const STOP = "stop";
const A = "a1";
const B = "a2";
const C = "a3";
const D = "a4";
const E = "a5";
const live = { executor: "worker1" };
const hold = { release: "r1" };
const wait = { owner: "h2", wake: "w1" };

function row(id: string, state: string, extra = {}) {
  return { id, state, boundary: FIRST, fresh: true, evidence: `e-${id}`, ...extra };
}
const completed = row(A, DONE);
const held = row(B, BLOCKED, hold);
const waiting = row(C, WAITING, wait);
const executable = [row(D, ELIGIBLE), row(E, ELIGIBLE)];
const covered = [completed, held, waiting];
const batch = [...covered, ...executable];
function snapshot(dispositions: ReturnType<typeof row>[], overrides = {}) {
  return {
    ...OWNER,
    boundary: FIRST,
    expected: dispositions.map((x) => x.id),
    dispositions,
    ...overrides,
  };
}
const run = (data: unknown, expected = FIRST, register = owners) =>
  runQueue([boundaryArg, expected], register, JSON.stringify(data));
const review = { code: 2, report: { decision: REVIEW } };

describe("accounting for the whole boundary", () => {
  test.each([FIRST, NEXT])(
    "reports both available actions after a batch or ordinary reply at %s",
    async (boundary) => {
      const rows = batch.map((entry) => ({
        ...entry,
        boundary,
        evidence: `${entry.evidence}-${boundary}`,
      }));
      expect(await run(snapshot(rows, { boundary }), boundary)).toEqual({
        code: 1,
        report: { decision: "continue", eligible: [D, E], running: [], review: [] },
      });
    }
  );

  test.each([D, E])(
    "reports omitted action %s without hiding available siblings",
    async (omitted) => {
      const input = snapshot(batch, { dispositions: batch.filter((x) => x.id !== omitted) });
      expect(await run(input)).toEqual({
        code: 2,
        report: {
          decision: REVIEW,
          eligible: [omitted === D ? E : D],
          running: [],
          review: [omitted],
        },
      });
    }
  );

  test("distinguishes active work to follow from a covered stop", async () => {
    const running = row(D, RUNNING, live);
    expect(await run(snapshot([...covered, running]))).toEqual({
      code: 1,
      report: { decision: "follow", eligible: [], running: [D], review: [] },
    });
    expect(await run(snapshot([...covered, running, row(E, ELIGIBLE)]))).toEqual({
      code: 1,
      report: { decision: "continue", eligible: [E], running: [D], review: [] },
    });
  });

  test.each([[held], [waiting], [completed], covered].map((entries) => ({ entries })))(
    "accepts only covered actions %j",
    async ({ entries }) => {
      expect(await run(snapshot(entries))).toEqual({
        code: 0,
        report: { decision: STOP, eligible: [], running: [], review: [] },
      });
    }
  );

  test.each([
    snapshot([]),
    snapshot([completed, completed]),
    snapshot([completed], { expected: [A, A] }),
    snapshot([completed], { dispositions: [completed, held] }),
    snapshot([completed], { dispositions: [completed, row(A, ELIGIBLE)] }),
    snapshot([completed], { dispositions: [null] }),
    snapshot([completed], { dispositions: [row(A, "unknown")] }),
    snapshot([completed], { dispositions: [row(A, DONE, { fresh: false })] }),
    snapshot([completed], { dispositions: [row(A, DONE, { boundary: NEXT })] }),
    snapshot([completed], { dispositions: [row(A, DONE, { ...live })] }),
    snapshot([completed], { boundary: NEXT }),
    snapshot([completed, row(B, BLOCKED, { ...hold, evidence: completed.evidence })]),
    snapshot([row(A, WAITING, { owner: "x1" })]),
    snapshot([row(A, WAITING, { wake: "w1" })]),
    snapshot([row(A, WAITING, { ...wait, wake: "unknown" })]),
    snapshot([row(A, BLOCKED)]),
    snapshot([row(A, RUNNING)]),
    snapshot([row(A, RUNNING, { executor: "none" })]),
    snapshot([row(A, "scheduled")]),
  ])("requires review for incomplete or conflicting accounting %j", async (data) => {
    expect(await run(data)).toMatchObject(review);
  });

  test.each(covered.concat([row(D, RUNNING, live), row(E, ELIGIBLE)]))(
    "requires evidence per action for $state",
    async (item) => {
      for (const evidence of [undefined, "", "unknown", item.id, false]) {
        expect(
          await run(
            snapshot([{ ...item, evidence: item.evidence }], {
              dispositions: [{ ...item, evidence }],
            })
          )
        ).toMatchObject(review);
      }
    }
  );
});

describe("authority and private output", () => {
  test("rejects a previous snapshot even if all its internal boundaries agree", async () => {
    expect(await run(snapshot(covered), NEXT)).toMatchObject(review);
  });
  test.each([{ holder: "h2" }, { since: "t2" }, { area: "other" }, { app: "claude" }])(
    "requires matching tenure %j",
    async (patch) => {
      expect(await run(snapshot(covered, patch))).toMatchObject(review);
    }
  );
  test.each([
    { demo: { ...active, phase: "preparing", next: { id: "h3", app: OWNER.app } } },
    { demo: active, other: active },
    { demo: { ...active, log: false } },
    { demo: { ...active, since: "t2" } },
    { demo: { ...active, holder: "h2" } },
  ])("fails closed on invalid or ambiguous ownership %j", async (data) => {
    expect(await run(snapshot(covered), FIRST, JSON.stringify(data))).toMatchObject(review);
  });
  test("does not echo evidence, undeclared IDs or parsing errors", async () => {
    const privateToken = "private-marker";
    const valid = snapshot([row(A, DONE, { evidence: privateToken })]);
    expect(await run(valid)).toEqual({
      code: 0,
      report: { decision: STOP, eligible: [], running: [], review: [] },
    });
    const args = [boundaryArg, FIRST];
    const failures = [
      await run({ ...valid, dispositions: [completed, row(privateToken, DONE)] }),
      await run(snapshot([row("unsafe input", ELIGIBLE)])),
      await runQueue(args, owners, privateToken),
      await runQueue(args, privateToken, JSON.stringify(valid)),
      await runQueue([], owners, JSON.stringify(valid)),
      await runQueue([...args, ...args], owners, JSON.stringify(valid)),
    ];
    for (const failure of failures) {
      expect(failure).toMatchObject(review);
      expect(JSON.stringify(failure)).not.toContain(privateToken);
      expect(JSON.stringify(failure)).not.toContain("unsafe input");
    }
  });

  test("rejects repeated JSON keys before a last value can hide an earlier disposition", async () => {
    const raw = JSON.stringify(snapshot([completed]));
    expect(
      await runQueue(
        [boundaryArg, FIRST],
        owners,
        raw.replace('"state":', '"st\\u0061te":"eligible","state":')
      )
    ).toMatchObject(review);
    expect(
      await runQueue(
        [boundaryArg, FIRST],
        owners.replace('"holder":', '"holder":"h3","holder":'),
        raw
      )
    ).toMatchObject(review);
  });
});

describe("independent review of the holder's inventory", () => {
  const args = [boundaryArg, FIRST, "--compare"];
  const check = (id: string) => ({ id, fresh: true, evidence: `check-${id}` });
  const assessment = { ...OWNER, boundary: FIRST, eligible: [check(D)] };
  const compare = (data: unknown, patch = {}) =>
    runQueue(args, owners, JSON.stringify({ snapshot: data, review: { ...assessment, ...patch } }));
  const compared = { compared: true, missing: 0 };

  test("detects work omitted from both lists without printing its private identifier", async () => {
    const data = snapshot([completed, held]);
    expect((await run(data)).report.decision).toBe(STOP);
    expect(await compare(data)).toEqual({
      code: 2,
      report: {
        decision: REVIEW,
        eligible: [],
        running: [],
        review: [],
        compared: true,
        missing: 1,
      },
    });
  });

  test.each(covered)("disputes $state while retaining other eligible work", async (item) => {
    expect(await compare(snapshot(batch), { eligible: [check(item.id)] })).toEqual({
      code: 2,
      report: { decision: REVIEW, eligible: [D, E], running: [], review: [item.id], ...compared },
    });
  });

  test("follows existing work and leaves an unrelated hold intact", async () => {
    expect(await compare(snapshot([held, row(D, RUNNING, live)]))).toEqual({
      code: 1,
      report: { decision: "follow", eligible: [], running: [D], review: [], ...compared },
    });
  });

  test("retains snapshot order even when the independent list is reversed", async () => {
    expect(await compare(snapshot(batch), { eligible: [check(E), check(D)] })).toEqual({
      code: 1,
      report: { decision: "continue", eligible: [D, E], running: [], review: [], ...compared },
    });
  });

  test("does not clear missing evidence for a different step", async () => {
    expect(await compare(snapshot(batch, { dispositions: executable }))).toEqual({
      code: 2,
      report: { decision: REVIEW, eligible: [D, E], running: [], review: [A, B, C], ...compared },
    });
  });

  test.each([
    { area: "other" },
    { holder: "h2" },
    { app: "claude" },
    { since: "t2" },
    { boundary: NEXT },
    { eligible: [] },
    { eligible: [check(D), check(D)] },
    { eligible: [{ ...check(D), fresh: false }] },
    { eligible: [check("bad id")] },
    ...["", "unknown", FIRST, D, E].map((evidence) => ({ eligible: [{ ...check(D), evidence }] })),
    { eligible: [check(D), { ...check(E), evidence: check(D).evidence }] },
  ])("rejects an invalid comparison without reflecting inputs %j", async (patch) => {
    expect(await compare(snapshot(batch), patch)).toEqual({
      code: 2,
      report: { decision: REVIEW, eligible: [], running: [], review: [] },
    });
  });

  test("requires the flag and independent input together", async () => {
    expect(await runQueue(args, owners, JSON.stringify(snapshot(covered)))).toMatchObject(review);
    expect(await run({ snapshot: snapshot(covered), review: assessment })).toMatchObject(review);
  });

  test("rejects evidence belonging to another action across lists", async () => {
    for (const id of [D, "omitted"]) {
      expect(
        await compare(snapshot(batch), {
          eligible: [{ ...check(id), evidence: completed.evidence }],
        })
      ).toEqual({
        code: 2,
        report: { decision: REVIEW, eligible: [], running: [], review: [] },
      });
    }
  });

  test("allows both readers to cite the same evidence for the same action", async () => {
    const item = row(D, ELIGIBLE);
    expect(
      await compare(snapshot([item]), { eligible: [{ ...check(D), evidence: item.evidence }] })
    ).toMatchObject({
      code: 1,
      report: { decision: "continue", eligible: [D], compared: true },
    });
  });

  test("rejects holder evidence that is an independent action identifier", async () => {
    expect(await compare(snapshot([row(A, DONE, { evidence: D })]))).toEqual({
      code: 2,
      report: { decision: REVIEW, eligible: [], running: [], review: [] },
    });
  });
});
