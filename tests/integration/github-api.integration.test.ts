/** Exercise Octokit and the production configuration helpers with no ambient credentials. */
import { describe, test, expect, afterEach, beforeEach } from "bun:test";
import { Octokit } from "@octokit/rest";
import {
  createGitHubLabels,
  getGitHubBackendConfig,
} from "@minsky/domain/tasks/githubBackendConfig";
import {
  CustomConfigurationProvider,
  initializeConfiguration,
  isConfigurationInitialized,
  getConfigurationProvider,
  _resetConfigurationForTests,
} from "@minsky/domain/configuration";
import { loadEnvironmentConfiguration } from "@minsky/domain/configuration/sources/environment";

const repo = { owner: "example", repo: "test" };
const todo = "minsky:todo",
  inProgress = "minsky:in-progress";
const requiredLabels = {
  TODO: todo,
  "IN-PROGRESS": inProgress,
  "IN-REVIEW": "minsky:in-review",
  DONE: "minsky:done",
  BLOCKED: "minsky:blocked",
  CLOSED: "minsky:closed",
};
const token = "ghp_fixture";

function client(rejectWrites = false) {
  const created: number[] = [];
  const issues = new Map<
    number,
    { number: number; state: string; title: string; body: string; labels: string[] }
  >();
  const labels = new Set<string>();
  async function transport(url: string, options: RequestInit) {
    const route = decodeURIComponent(new URL(url).pathname);
    const payload = JSON.parse(String(options.body || "{}"));
    const method = options.method;
    const reject = (status: number) => Response.json({ message: "synthetic failure" }, { status });
    if (route === "/user")
      return new Headers(options.headers).get("authorization") === `token ${token}`
        ? Response.json({ login: "example" })
        : reject(401);
    if (route === "/rate_limit")
      return Response.json({ resources: { core: { remaining: 50, limit: 60 } } });
    if (!route.startsWith("/repos/example/test")) return reject(404);
    const [, resource, identifier] = route.slice("/repos/example/test".length).split("/");
    if (!resource) return Response.json({ full_name: "example/test", permissions: { push: true } });
    if (resource === "labels") {
      if (method === "POST") {
        if (rejectWrites) return reject(422);
        labels.add(payload.name);
        return Response.json(payload);
      }
      return identifier && labels.has(identifier)
        ? Response.json({ name: identifier })
        : reject(404);
    }
    if (resource !== "issues") return reject(404);
    if (method === "POST") {
      const number = issues.size + 1;
      const issue = { ...payload, state: "open", number };
      issues.set(number, issue);
      created.push(number);
      return Response.json(issue);
    }
    if (!identifier) return Response.json([...issues.values()]);
    const issue = issues.get(Number(identifier));
    if (!issue) return reject(404);
    if (method === "PATCH") Object.assign(issue, payload);
    return Response.json(issue);
  }
  const octokit = new Octokit({ auth: token, request: { fetch: transport } });
  async function cleanup() {
    const failures: number[] = [];
    for (const number of created) {
      if (!Number.isSafeInteger(number) || number <= 0 || !issues.has(number)) {
        failures.push(number);
        continue;
      }
      try {
        const { data } = await octokit.rest.issues.update({
          ...repo,
          issue_number: number,
          state: "closed",
        });
        if (data.state !== "closed") failures.push(number);
      } catch {
        // intentional-swallow: report failed issue numbers together after all attempts.
        failures.push(number);
      }
    }
    expect(failures).toEqual([]);
    expect([...issues.values()].every((i) => i.state === "closed")).toBe(true);
  }
  return { octokit, cleanup };
}
async function ensureLabels(octokit: Octokit) {
  await createGitHubLabels(octokit, repo.owner, repo.repo, requiredLabels);
  for (const name of Object.values(requiredLabels)) {
    const { data } = await octokit.rest.issues.getLabel({ ...repo, name });
    expect(data.name).toBe(name);
  }
}
describe("GitHub API (offline)", () => {
  let fixture: ReturnType<typeof client>;
  let octokit: Octokit;
  beforeEach(() => {
    fixture = client();
    octokit = fixture.octokit;
  });
  afterEach(async () => fixture.cleanup());
  test("authenticates with the supplied token", async () => {
    expect((await octokit.rest.users.getAuthenticated()).data.login).toBe("example");
  });
  test("has enough quota for issue operations", async () => {
    expect((await octokit.rest.rateLimit.get()).data.resources.core.remaining).toBeGreaterThan(10);
  });
  test("can push to the repository", async () => {
    const { data } = await octokit.rest.repos.get(repo);
    expect(data.full_name).toBe("example/test");
    expect(data.permissions?.push).toBe(true);
  });
  const input = { ...repo, title: "Issue", body: "Test body", labels: [todo] };
  test("lists repository issues", async () => {
    const { data } = await octokit.rest.issues.create(input);
    expect((await octokit.rest.issues.listForRepo({ ...repo, per_page: 10 })).data).toEqual([data]);
  });
  test("creates a numbered open issue", async () => {
    const { data } = await octokit.rest.issues.create(input);
    expect(data).toMatchObject({
      number: 1,
      title: input.title,
      body: input.body,
      state: "open",
      labels: [todo],
    });
  });
  test("persists replacement labels", async () => {
    const { data } = await octokit.rest.issues.create(input);
    const address = { ...repo, issue_number: data.number };
    const updated = await octokit.rest.issues.update({ ...address, labels: [inProgress] });
    expect(updated.data.labels).toEqual([inProgress]);
    expect((await octokit.rest.issues.get(address)).data.labels).toEqual([inProgress]);
  });
  test("retrieves an issue by number", async () => {
    const { data } = await octokit.rest.issues.create(input);
    expect((await octokit.rest.issues.get({ ...repo, issue_number: data.number })).data).toEqual(
      data
    );
  });
  test("creates all missing labels", async () => ensureLabels(octokit));
  test("detects rejected label writes on readback", async () => {
    await expect(ensureLabels(client(true).octokit)).rejects.toMatchObject({ status: 404 });
  });
  test("reports absent credentials with an initialized defaults-only provider", async () => {
    const previous = isConfigurationInitialized() ? getConfigurationProvider() : undefined;
    const provider = new CustomConfigurationProvider({
      sourcesToLoad: ["defaults"],
      enableCache: false,
    });
    await provider.initialize();
    try {
      await initializeConfiguration({ createProvider: async () => provider });
      expect(getGitHubBackendConfig("/synthetic")).toBeNull();
    } finally {
      if (previous) await initializeConfiguration({ createProvider: async () => previous });
      else _resetConfigurationForTests();
    }
  });
  test("maps both GitHub token environment variables", () => {
    for (const name of ["GITHUB_TOKEN", "GH_TOKEN"]) {
      expect(loadEnvironmentConfiguration({ [name]: token }).github?.token).toBe(token);
    }
  });
  test("rejects an absent issue", async () => {
    await expect(octokit.rest.issues.get({ ...repo, issue_number: 999999 })).rejects.toMatchObject({
      status: 404,
    });
  });
  test("rejects an invalid repository", async () => {
    await expect(
      octokit.rest.repos.get({ owner: "invalid", repo: "missing" })
    ).rejects.toMatchObject({ status: 404 });
  });
});
