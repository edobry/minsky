import { afterEach, beforeEach, expect, test } from "bun:test";
import { startFakeClock, stopFakeClock } from "../test-utils/fake-clock";
import { priorityClient, PriorityRequestError } from "./conductor-priorities";

beforeEach(startFakeClock);
afterEach(stopFakeClock);

function reply(body: unknown, status = 200) {
  return { json: async () => body, ok: status === 200, status };
}

const read = { action: "read", project: "org/one" } as const;
const order = ["web", "core"];
const snapshot = { order, token: "conditional", areas: null, coverage: null };

test("keeps project selection in the JSON body and uses an exact private POST", async () => {
  const calls: unknown[] = [];
  const client = priorityClient(async (path, init) => {
    calls.push([path, init.method, init.cache, JSON.parse(String(init.body))]);
    return reply(snapshot);
  });
  expect(await client(read)).toEqual(snapshot);
  expect(calls).toEqual([["/api/conductor/area-priorities", "POST", "no-store", read]]);
});

test("links the abort signal to the caller when leaving the project", async () => {
  const controller = new AbortController();
  const client = priorityClient(async (_path, init) => {
    controller.abort();
    expect(init.signal?.aborted).toBe(true);
    return reply(snapshot);
  });
  await client(read, controller.signal);
});

test("propagates a stale edit and rejects malformed rankings", async () => {
  const conflict = priorityClient(async () => reply(null, 409));
  await expect(
    conflict({ action: "save", project: read.project, order, expected: snapshot.token })
  ).rejects.toMatchObject({ status: 409 });
  const malformed = priorityClient(async () => reply({ ...snapshot, order: ["web", "web"] }));
  await expect(malformed(read)).rejects.toBeInstanceOf(PriorityRequestError);
});
