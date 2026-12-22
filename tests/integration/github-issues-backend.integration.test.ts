/** Offline Octokit transport. The backend and its label bootstrap use the same client. */
import { describe, test, expect } from "bun:test";
import { Octokit } from "@octokit/rest";
import { createGitHubIssuesTaskBackend } from "@minsky/domain/tasks/githubIssuesTaskBackend";
import { createGitHubLabels } from "@minsky/domain/tasks/githubBackendConfig";
import { TASK_STATUS, type TaskStatus } from "@minsky/domain/tasks/taskConstants";

const repo = { owner: "example", repo: "test" };
const todo = "minsky:todo";
const needed = [
  "todo",
  "planning",
  "ready",
  "in-progress",
  "in-review",
  "done",
  "blocked",
  "closed",
].map((s) => `minsky:${s}`);
const batchSize = 5;
const minimumQuota = 10;

function numberOf(id: string) {
  const match = /^gh#([1-9]\d*)$/.exec(id);
  const number = Number(match?.[1]);
  if (!Number.isSafeInteger(number)) throw new Error("Invalid GitHub issue ID");
  return number;
}

type Fault =
  | "timeout"
  | "drop status"
  | "reject label"
  | "reject third"
  | "reject cleanup"
  | "bad id"
  | "missing id";
function fixture(fault?: Fault, remaining = 50) {
  const attempts: number[] = [];
  const created: string[] = [];
  const seed = {
    id: 1,
    number: 1,
    title: "unrelated",
    body: "",
    labels: [] as string[],
    state: "open",
    created_at: "2025-01-01",
    updated_at: "2025-01-01",
    assignees: [],
  };
  const issues = new Map([[1, seed]]);
  const labels = new Set<string>();
  let writes = 0;
  async function transport(url: string, options: RequestInit) {
    const route = decodeURIComponent(new URL(url).pathname);
    const method = options.method;
    const reject = (status: number) =>
      Response.json({ message: "synthetic rejection" }, { status });
    if (route === "/rate_limit") return Response.json({ resources: { core: { remaining } } });
    const base = "/repos/example/test";
    if (!route.startsWith(`${base}/`)) return reject(404);
    const [, resource, identifier] = route.slice(base.length).split("/");
    const payload = JSON.parse(String(options.body || "{}"));
    if (resource === "labels") {
      if (method === "POST") {
        if (fault === "reject label" && payload.name === todo) return reject(422);
        labels.add(payload.name);
        return Response.json(payload);
      }
      return identifier && labels.has(identifier)
        ? Response.json({ name: identifier })
        : reject(404);
    }
    if (resource !== "issues") return reject(404);
    if (method === "POST") {
      writes++;
      if (fault === "timeout")
        throw new DOMException("synthetic deadline exceeded", "TimeoutError");
      if (fault === "reject third" && writes === 3) return reject(422);
      const number = issues.size + 1;
      const issue = { ...seed, ...payload, id: number, number };
      issues.set(number, issue);
      // Record at the transport boundary, even if parsing or a later assertion fails.
      created.push(`gh#${number}`);
      if (fault === "bad id") return Response.json({ ...issue, number: "1junk" });
      if (fault === "missing id") return Response.json({ ...issue, number: undefined });
      return Response.json(issue);
    }
    if (!identifier) return Response.json([...issues.values()]);
    const issue = issues.get(Number(identifier));
    if (!issue) return reject(404);
    if (method === "PATCH") {
      if (!payload.labels) {
        attempts.push(issue.number);
        if (fault === "reject cleanup" && issue.number === 2) return reject(422);
      }
      // Echo the requested labels, but leave the stored issue unchanged.
      if (fault === "drop status" && payload.labels) return Response.json({ ...issue, ...payload });
      Object.assign(issue, payload);
    }
    return Response.json(issue);
  }
  const octokit = new Octokit({ request: { fetch: transport } });
  let ready: Promise<void> | undefined;
  const backend = createGitHubIssuesTaskBackend({
    ...repo,
    name: "github-issues",
    workspacePath: "/synthetic",
    githubToken: "fixture",
    octokit,
    createGitHubLabelsFn: (...args) => (ready = createGitHubLabels(...args)),
  });
  async function checkLabels() {
    if (!ready) throw new Error("Label initialization never started");
    await ready;
    for (const name of needed) {
      const { data } = await octokit.rest.issues.getLabel({ ...repo, name });
      expect(data.name).toBe(name);
    }
  }
  async function create(title = "Task", spec = "") {
    const task = await backend.createTaskFromTitleAndSpec(title, spec);
    const number = numberOf(task.id);
    if (!created.includes(task.id) || issues.get(number)?.title !== title)
      throw new Error("Unowned issue");
    return task;
  }
  async function batch() {
    const { data } = await octokit.rest.rateLimit.get();
    if (data.resources.core.remaining < minimumQuota) throw new Error("Insufficient quota");
    const results = await Promise.allSettled(
      Array.from({ length: batchSize }, (_, i) => create(`Task ${i}`))
    );
    return results.map((result) => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
  }
  async function run(check: () => Promise<void>) {
    try {
      await checkLabels();
      await check();
    } finally {
      await cleanup();
    }
  }
  async function cleanup() {
    const failed: string[] = [];
    for (const id of created) {
      try {
        const { data } = await octokit.rest.issues.update({
          ...repo,
          issue_number: numberOf(id),
          state: "closed",
        });
        if (data.state !== "closed") failed.push(id);
      } catch {
        // intentional-swallow: report all failed IDs after the remaining close attempts.
        failed.push(id);
      }
    }
    expect(attempts).toEqual(created.map(numberOf));
    expect(issues.get(1)?.state).toBe("open");
    if (failed.length) throw new Error(`Cleanup failed for ${failed.join(", ")}`);
    expect([...issues.values()].filter((i) => i.state === "open")).toEqual([seed]);
  }
  async function read(id: string) {
    return (await octokit.rest.issues.get({ ...repo, issue_number: numberOf(id) })).data;
  }
  async function transition(id: string, status: TaskStatus) {
    expect(await backend.setTaskStatus(id, status)).toEqual({ recordsAffected: 1 });
    const issue = await read(id);
    const expected = `minsky:${status.toLowerCase()}`;
    if (!issue.labels.includes(expected)) throw new Error("Status label was not persisted");
    expect(issue.labels).toEqual([expected]);
    expect(issue.state).toBe(status === TASK_STATUS.DONE ? "closed" : "open");
    expect(await backend.getTaskStatus(id)).toBe(status);
  }
  return { run, create, backend, read, batch, transition, attempts, created };
}

describe("GitHub issues backend (offline)", () => {
  test("creates an open TODO issue with the full spec", async () => {
    const f = fixture();
    await f.run(async () => {
      const title = "Test task",
        spec = "First paragraph\n\nSecond paragraph";
      const task = await f.create(title, spec);
      expect(task).toMatchObject({ id: "gh#2", title, spec, status: TASK_STATUS.TODO });
      expect(await f.read(task.id)).toMatchObject({
        title,
        body: spec,
        state: "open",
        labels: [todo],
      });
    });
  });
  test("accepts a minimal title", async () => {
    const f = fixture();
    await f.run(async () => {
      expect(await f.create()).toMatchObject({
        id: "gh#2",
        title: "Task",
        status: TASK_STATUS.TODO,
      });
    });
  });
  test("replaces the TODO label with in-progress", async () => {
    const f = fixture();
    await f.run(async () => f.transition((await f.create()).id, TASK_STATUS.IN_PROGRESS));
  });
  test("persists every transition through completion", async () => {
    const f = fixture();
    await f.run(async () => {
      const { id } = await f.create();
      for (const status of [TASK_STATUS.IN_PROGRESS, TASK_STATUS.IN_REVIEW, TASK_STATUS.DONE])
        await f.transition(id, status);
    });
  });
  test("detects a successful response with a dropped status write", async () => {
    const f = fixture("drop status");
    await expect(
      f.run(async () => f.transition((await f.create()).id, TASK_STATUS.IN_PROGRESS))
    ).rejects.toThrow("Status label was not persisted");
  });
  test("lists the created task with its spec", async () => {
    const f = fixture();
    await f.run(async () => {
      const { id } = await f.create("Listed", "Task spec");
      expect(await f.backend.listTasks()).toMatchObject([
        { id, title: "Listed", spec: "Task spec" },
      ]);
    });
  });
  test("retrieves a task by qualified ID", async () => {
    const f = fixture();
    await f.run(async () => {
      const task = await f.create();
      expect(await f.backend.getTask(task.id)).toMatchObject({ id: task.id, title: task.title });
    });
  });
  test("distinguishes invalid and absent issues from failed requests", async () => {
    const f = fixture();
    await f.run(async () => {
      for (const id of ["999999", "gh#999999", "invalid"])
        expect(await f.backend.getTask(id)).toBeNull();
    });
  });
  for (const fault of ["bad id", "missing id"] as const)
    test(`rejects ${fault} without closing an unrelated issue`, async () => {
      const f = fixture(fault);
      await expect(
        f.run(async () => {
          await f.create();
        })
      ).rejects.toThrow("Invalid GitHub issue ID");
      expect(f.attempts).toEqual([2]);
    });
  test("propagates a create timeout", async () => {
    const f = fixture("timeout");
    await expect(
      f.run(async () => {
        await f.create();
      })
    ).rejects.toThrow("synthetic deadline exceeded");
  });
  test("creates five distinct tasks with sufficient quota", async () => {
    const f = fixture();
    await f.run(async () => {
      const tasks = await f.batch();
      expect(tasks).toHaveLength(batchSize);
      expect(new Set(tasks.map((t) => t.id)).size).toBe(batchSize);
    });
  });
  test("rejects a low quota before any writes to issues", async () => {
    const f = fixture(undefined, 5);
    await expect(
      f.run(async () => {
        await f.batch();
      })
    ).rejects.toThrow("Insufficient quota");
    expect(f.created).toEqual([]);
  });
  test("waits for every sibling after a rejected create", async () => {
    const f = fixture("reject third");
    await expect(
      f.run(async () => {
        await f.batch();
      })
    ).rejects.toMatchObject({ status: 422 });
    expect(f.attempts).toEqual([2, 3, 4, 5]);
  });
  test("cleans up after a mid-batch check fails", async () => {
    const f = fixture();
    await expect(
      f.run(async () => {
        await f.create();
        await f.create();
        throw new Error("failed check");
      })
    ).rejects.toThrow("failed check");
    expect(f.attempts).toEqual([2, 3]);
  });
  test("reports failed closes and continues cleanup", async () => {
    const f = fixture("reject cleanup");
    await expect(
      f.run(async () => {
        await f.create();
        await f.create();
      })
    ).rejects.toThrow("Cleanup failed for gh#2");
    expect(f.attempts).toEqual([2, 3]);
  });
  test("creates every required label during startup", async () => {
    const f = fixture();
    await f.run(async () => {
      expect(f.created).toEqual([]);
    });
  });
  test("detects a missing required label after a rejected write", async () => {
    const f = fixture("reject label");
    await expect(
      f.run(async () => {
        throw new Error("unexpected startup");
      })
    ).rejects.toMatchObject({ status: 404 });
  });
});
