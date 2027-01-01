import { expect, test } from "bun:test";
import { PersistenceUnavailableError } from "@minsky/domain/persistence/unconfigured-provider";
import type { ScopeResolutionOutcome } from "@minsky/domain/project/scope-resolver";
import {
  GroupedPriorityError,
  type PrioritySnapshot,
} from "@minsky/domain/capacity/area-order-store";
import { CONDUCTOR_PRIORITIES_PATH } from "./conductor-claude-reading";
import {
  answerPrivatePriorities,
  answerPriorities,
  type AreaPrioritySources,
  type PrioritySources,
} from "./conductor-priorities";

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

const POLICY = {
  version: 2 as const,
  projectId: ID,
  groups: [{ areas: [CORE, "web"], unresolved: ["pending"] }],
  chats: [],
  excluded: [],
};
const POLICY_READ = { ...READ, action: "read-policy" };
const POLICY_SAVE = { ...READ, action: "save-policy", expected: CURRENT.token, policy: POLICY };
const POLICY_PREVIEW = { ...POLICY_SAVE, action: "preview-policy" };
const SINCE = "2026-01-01T00:00:00.000Z";
const HOLDER = "a2e36f69-3f16-458a-9f37-febf89a88712";
const holder = { holder: HOLDER, app: "codex", since: SINCE, phase: "active", log: [] } as const;
const exception = {
  area: CORE,
  app: "codex",
  conversation: HOLDER,
  binding: { kind: "holder", since: SINCE, tenure: 7, revision: "one" },
  exemption: {
    scope: "review",
    effect: "exempt-from-pacing",
    startsAt: Date.parse(SINCE),
    evidence: "operator-1",
    review: { kind: "until-superseded" },
  },
} as const;

function policySources() {
  const deps = sources();
  const calls = { saves: 0, reads: 0, register: 0 };
  const initial: PrioritySnapshot = {
    state: "legacy",
    token: CURRENT.token,
    policy: { ...POLICY, groups: [{ areas: [CORE], unresolved: [] }] },
  };
  let value = initial;
  const access: PrioritySources = {
    read: async (id) => {
      expect(id).toBe(ID);
      calls.reads++;
      return value;
    },
    save: async (id, token, policy) => {
      expect(id).toBe(ID);
      expect(token).toBe(value.token);
      calls.saves++;
      value = { token: "next", state: "saved", policy };
      return value;
    },
    evidence: async (projectId) => {
      calls.register++;
      return {
        projectId,
        now: Date.parse(SINCE),
        register: {
          core: { ...holder, log: [] },
          web: { ...holder, holder: "6fb0fbbd-63c8-44df-8297-7e9414de301e", log: [] },
        },
        currentOwner: (project, area) =>
          project === ID && area === CORE
            ? {
                revision: "one",
                recipient: {
                  area,
                  app: "codex",
                  holder: HOLDER,
                  chat: "Core",
                  since: SINCE,
                  tenure: 7,
                },
              }
            : undefined,
        direct: [],
        periods: [],
      };
    },
  };
  return { deps: { ...deps, priority: access }, calls };
}

test("preview is read only, conditional save reads back the new groups and the current holder", async () => {
  const { deps, calls } = policySources();
  expect(await answerPriorities(POLICY_PREVIEW, deps)).toMatchObject({
    status: 200,
    body: {
      saved: { state: "legacy", token: CURRENT.token },
      preview: { ranked: [[CORE, "web"]], unresolved: ["pending"] },
    },
  });
  expect(calls.saves).toBe(0);
  const policy = { ...POLICY, chats: [exception] };
  expect(await answerPriorities({ ...POLICY_SAVE, policy }, deps)).toMatchObject({
    status: 200,
    body: {
      saved: { state: "saved", token: "next", policy },
      effective: { chats: [{ verified: true, exemption: "effective" }] },
    },
  });
  deps.priority.evidence = async (projectId) => ({
    projectId,
    now: Date.parse(SINCE) + 2,
    register: null,
    currentOwner: () => undefined,
    direct: [],
    periods: [],
  });
  expect(await answerPriorities(POLICY_READ, deps)).toMatchObject({
    status: 200,
    body: {
      saved: { state: "saved", policy },
      effective: { ranked: null, chats: [{ verified: false }] },
    },
  });
  expect(calls.saves).toBe(1);
});

test("the private handler refuses a different origin before a project, preference or roster read", async () => {
  const { deps, calls } = policySources();
  let resolutions = 0;
  deps.resolve = async (slug) => {
    resolutions++;
    return { kind: "resolved", slug, projectId: ID };
  };
  const path = CONDUCTOR_PRIORITIES_PATH;
  const request = {
    method: "POST",
    originalUrl: path,
    path,
    socket: { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1", localPort: 9123 },
    headers: {
      host: "localhost:9123",
      origin: "http://localhost:1234",
      "content-type": "application/json",
    },
  };
  const context = { identityPolicy: null, mainPort: 9123 };
  for (const body of [POLICY_READ, POLICY_PREVIEW, POLICY_SAVE]) {
    expect((await answerPrivatePriorities({ ...request, body }, context, deps)).status).toBe(403);
  }
  expect(resolutions).toBe(0);
  expect(calls).toEqual({ saves: 0, reads: 0, register: 0 });
  request.headers.origin = "http://localhost:9123";
  expect(
    (await answerPrivatePriorities({ ...request, body: POLICY_PREVIEW }, context, deps)).status
  ).toBe(200);
  expect(calls.saves).toBe(0);
});

test("rejects stale edits, foreign projects, unverified additions and injected authority", async () => {
  const { deps, calls } = policySources();
  const changes = [
    { ...POLICY, projectId: HOLDER },
    { ...POLICY, groups: [{ areas: ["unregistered"], unresolved: [] }] },
    { ...POLICY, excluded: ["unregistered"] },
    { ...POLICY, chats: [{ ...exception, conversation: ID }] },
    { ...POLICY, chats: [{ ...exception, binding: { kind: "direct", reference: "fake" } }] },
  ];
  for (const base of [POLICY_PREVIEW, POLICY_SAVE]) {
    for (const policy of changes) {
      expect((await answerPriorities({ ...base, policy }, deps)).status).toBe(400);
    }
    expect((await answerPriorities({ ...base, register: {} }, deps)).status).toBe(400);
    expect((await answerPriorities({ ...base, expected: "stale" }, deps)).status).toBe(409);
  }
  expect(calls.saves).toBe(0);
  deps.priority.save = async () => null;
  expect((await answerPriorities(POLICY_SAVE, deps)).status).toBe(409);
});

test("a damaged value cannot authorize a rewrite and a legacy client gets an explicit conflict", async () => {
  const { deps, calls } = policySources();
  deps.priority.read = async () => {
    throw new Error("private data");
  };
  for (const input of [POLICY_PREVIEW, POLICY_READ, POLICY_SAVE]) {
    expect(await answerPriorities(input, deps)).toEqual({
      status: 503,
      body: { status: "unavailable" },
    });
  }
  expect(calls.saves).toBe(0);
  deps.store.read = async () => {
    throw new GroupedPriorityError();
  };
  for (const body of [READ, SAVE]) {
    expect(await answerPriorities(body, deps)).toEqual({
      status: 409,
      body: { status: "grouped-policy" },
    });
  }
});
