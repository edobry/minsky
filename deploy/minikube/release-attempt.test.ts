import { expect, test } from "bun:test";
import { ReleaseAttempt } from "./release-attempt";

const FIRST = "00000000-0000-4000-8000-000000000001";
const SECOND = "00000000-0000-4000-8000-000000000002";
const NAMESPACE = "test";
const POLICY = "NetworkPolicy";
const JOB = "Job";
const ok = (out = "") => ({ code: 0, out, err: "" });
const refused = { code: 1, out: "", err: "conflict" };

function lab() {
  const objects = new Map<string, string>();
  const deletes: Array<() => boolean> = [];
  const warnings: string[] = [];
  let next = 0;
  const state = { delay: false, fail: "", refuseDelete: false, stuck: false, loseReply: false };
  const run = (
    id: string,
    service: "ops" | "reviewer" = "reviewer",
    phase: "trial" | "migrate" = "migrate"
  ) =>
    new ReleaseAttempt(
      service,
      phase,
      id,
      NAMESPACE,
      async (args, input) => {
        if (args[0] === "wait") return state.stuck || state.delay ? refused : ok();
        if (args[0] === "create") {
          const { metadata, kind } = JSON.parse(input);
          const name = metadata.name;
          if (objects.has(name) || state.fail === name) return refused;
          const uid = String(++next);
          objects.set(name, uid);
          if (state.loseReply) return ok("{}");
          return ok(JSON.stringify({ kind, metadata: { ...metadata, uid } }));
        }
        if (args[0] !== "delete" || args[1] !== "--raw") throw new Error("unexpected request");
        const name = args[2].split("/").at(-1);
        if (!name) throw new Error("Missing resource name");
        const { uid } = JSON.parse(input).preconditions;
        const remove = () => objects.get(name) === uid && objects.delete(name);
        if (state.refuseDelete) return refused;
        if (state.delay) deletes.push(remove);
        else if (!remove()) return refused;
        return ok();
      },
      (line) => warnings.push(line)
    );
  return { run, objects, state, deletes, warnings };
}

const create = (run: ReleaseAttempt, kind: "NetworkPolicy" | "Job" | "Pod", name: string) =>
  run.create({ kind, metadata: { name } });

test.each(["trial", "migrate"] as const)(
  "delayed %s cleanup cannot remove a successor or another service",
  async (phase) => {
    const { run, state, deletes, objects } = lab();
    const first = run(FIRST, "reviewer", phase);
    const second = run(SECOND, "reviewer", phase);
    const ops = run(FIRST, "ops", phase);
    const start = async (attempt: ReleaseAttempt) => {
      await create(attempt, POLICY, `${attempt.name}-database`);
      await create(attempt, phase === "trial" ? "Pod" : JOB, attempt.name);
    };
    await start(first);
    state.delay = true;
    await first.cleanup();
    await start(second);
    await start(ops);
    expect(deletes.map((remove) => remove())).toEqual([true, true]);
    expect([...objects.keys()]).toEqual([
      `${second.name}-database`,
      second.name,
      `${ops.name}-database`,
      ops.name,
    ]);
    expect(first.labels).not.toEqual(second.labels);
    expect(first.labels).not.toEqual(ops.labels);
  }
);

test("a lost create receipt leaves the unconfirmed Job intact and warns", async () => {
  const { run, objects, state, warnings } = lab();
  const attempt = run(FIRST);
  state.loseReply = true;
  await expect(create(attempt, JOB, attempt.name)).rejects.toThrow("create");
  await attempt.cleanup();
  expect(objects.has(attempt.name)).toBe(true);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain(attempt.name);
});

test("a rejected second policy leaves only the first one to clean up", async () => {
  const { run, objects, state, warnings } = lab();
  const attempt = run(FIRST);
  await create(attempt, POLICY, attempt.name);
  state.fail = `${attempt.name}-database`;
  await expect(create(attempt, POLICY, state.fail)).rejects.toThrow("create");
  await attempt.cleanup();
  expect(objects.size).toBe(0);
  expect(warnings).toHaveLength(1);
});

test("a refused create never arms a delete for another run", async () => {
  const { run, objects, deletes, state } = lab();
  const first = run(FIRST);
  await create(first, JOB, first.name);
  const collision = run(FIRST);
  await expect(create(collision, JOB, first.name)).rejects.toThrow("create");
  state.delay = true;
  await collision.cleanup();
  expect(deletes).toHaveLength(0);
  expect(objects.size).toBe(1);
});

test("a reused name cannot authorize completion or deletion", async () => {
  const { run, objects, warnings } = lab();
  const attempt = run(FIRST);
  const owns = await create(attempt, JOB, attempt.name);
  const metadata = { name: attempt.name, uid: objects.get(attempt.name) };
  expect(owns({ metadata })).toBe(true);
  objects.set(attempt.name, "replacement");
  expect(owns({ metadata: { ...metadata, uid: "replacement" } })).toBe(false);
  expect(owns({ metadata: { ...metadata, deletionTimestamp: "2026-12-26T00:00:00Z" } })).toBe(
    false
  );
  await attempt.cleanup();
  expect(objects.get(attempt.name)).toBe("replacement");
  expect(warnings).toHaveLength(1);
});

test("a successful request does not prove the resource is gone", async () => {
  const { run, state, warnings } = lab();
  const attempt = run(FIRST);
  await create(attempt, JOB, attempt.name);
  state.stuck = true;
  await attempt.cleanup();
  expect(warnings).toHaveLength(1);
});

test("every failed cleanup is reported even after an earlier failure", async () => {
  const { run, state, warnings } = lab();
  const attempt = run(FIRST);
  await create(attempt, POLICY, `${attempt.name}-database`);
  await create(attempt, JOB, attempt.name);
  state.refuseDelete = true;
  await attempt.cleanup();
  expect(warnings).toHaveLength(2);
});
