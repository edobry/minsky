import { expect, test } from "bun:test";
import { PersistenceUnavailableError } from "@minsky/domain/persistence/unconfigured-provider";
import type { ScopeResolutionOutcome } from "@minsky/domain/project/scope-resolver";
import { answerPriorities, type AreaPrioritySources } from "./conductor-priorities";

const ID = "2a343824-e953-4099-8aaa-889c50ea7395";
const PROJECT = "org/repo";
const CORE = "core";
const READ = { action: "read", project: PROJECT };
const CURRENT = { order: [CORE], token: "current" };
const SAVE = { ...READ, action: "save", expected: CURRENT.token, order: [CORE, "web"] };

function sources(): AreaPrioritySources {
  return {
    resolve: async (slug) =>
      slug === PROJECT ? { kind: "resolved", slug, projectId: ID } : { kind: "no-row", slug },
    areas: async () => [
      { key: CORE, phase: "active" },
      { key: "web", phase: "released" },
    ],
    tasks: async (project) => {
      expect(project).toBe(ID);
      return [{ status: "READY", tags: ["area:core", "test"] }];
    },
    store: {
      read: async () => CURRENT,
      save: async (project, token, order) => {
        expect(project).toBe(ID);
        expect(token).toBe(CURRENT.token);
        return { order: [...order], token: "next" };
      },
    },
  };
}

test("reads scoped tag coverage and returns the new order after a conditional save", async () => {
  const deps = sources();
  expect(await answerPriorities(READ, deps)).toMatchObject({
    status: 200,
    body: {
      ...CURRENT,
      coverage: {
        byArea: [
          { key: CORE, ready: 1 },
          { key: "web", ready: 0 },
        ],
      },
    },
  });
  expect(await answerPriorities(SAVE, deps)).toMatchObject({
    status: 200,
    body: { order: SAVE.order, token: "next" },
  });
});

test("refuses unknown or all projects, malformed requests and unregistered additions before saving", async () => {
  const deps = sources();
  let saves = 0;
  deps.store.save = async () => {
    saves++;
    return null;
  };
  for (const body of [
    { ...SAVE, project: "all" },
    { ...READ, project: "missing" },
    { ...SAVE, project: "missing" },
    { ...SAVE, project: "" },
    { ...SAVE, order: [CORE, CORE] },
    { ...SAVE, order: ["new"] },
    { ...SAVE, expected: undefined },
    { ...SAVE, dispatch: true },
  ]) {
    expect((await answerPriorities(body, deps)).status).toBe(400);
  }
  expect(saves).toBe(0);
});

test("distinguishes a missing project from an unavailable lookup before opening the store", async () => {
  const deps = sources();
  let reads = 0;
  deps.store.read = async () => {
    reads++;
    return CURRENT;
  };
  const failures: ScopeResolutionOutcome[] = [
    { kind: "invalid-db-handle", slug: PROJECT, received: "null" },
    { kind: "query-failed", slug: PROJECT, error: "private" },
  ];
  for (const request of [READ, SAVE]) {
    deps.resolve = async (slug) => ({ kind: "no-row", slug });
    expect(await answerPriorities(request, deps)).toEqual({
      status: 400,
      body: { status: "invalid" },
    });
    for (const failure of failures) {
      deps.resolve = async () => failure;
      expect(await answerPriorities(request, deps)).toEqual({
        status: 503,
        body: { status: "unavailable" },
      });
    }
    deps.resolve = async () => {
      throw new PersistenceUnavailableError("private");
    };
    expect((await answerPriorities(request, deps)).status).toBe(503);
  }
  expect(reads).toBe(0);
});

test("rejects a stale tab both before and during the write", async () => {
  const deps = sources();
  expect((await answerPriorities({ ...SAVE, expected: "old" }, deps)).status).toBe(409);
  deps.store.save = async () => null;
  expect((await answerPriorities(SAVE, deps)).status).toBe(409);
});

test("keeps a database diagnosis out of both the read and saved preference", async () => {
  const deps = sources();
  deps.tasks = async () => {
    throw new PersistenceUnavailableError("private database diagnosis");
  };
  const areas = await deps.areas();

  for (const request of [READ, SAVE]) {
    const reply = await answerPriorities(request, deps);
    const order = request === READ ? CURRENT : { order: SAVE.order, token: "next" };
    expect(reply).toEqual({ status: 200, body: { ...order, areas, coverage: null } });
  }
});

test("keeps the order readable when task or ownership data is unavailable", async () => {
  const deps = sources();
  const missing = async (): Promise<never> => {
    throw new Error("private");
  };
  deps.tasks = missing;
  const current = await answerPriorities(READ, deps);
  expect(current.body).toMatchObject({ ...CURRENT, coverage: null, areas: await deps.areas() });
  deps.areas = missing;
  expect((await answerPriorities(READ, deps)).body).toEqual({
    ...CURRENT,
    areas: null,
    coverage: null,
  });
  expect((await answerPriorities(SAVE, deps)).status).toBe(400);
  deps.store.read = missing;
  expect(await answerPriorities(READ, deps)).toEqual({
    status: 503,
    body: { status: "unavailable" },
  });
});
