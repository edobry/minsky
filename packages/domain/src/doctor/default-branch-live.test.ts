import { describe, expect, test } from "bun:test";
import {
  CREATE_MUTATION,
  UPDATE_MUTATION,
  applyProtectionMutation,
  planProtectionMutation,
  readDefaultBranchProtection,
} from "./default-branch-live";
import { RECORDED_READS, type RecordedResponse } from "./default-branch-recorded.fixtures";
import {
  compareRules,
  evaluateProtection,
  wantedRules,
  type DefaultBranchRead,
  type RepositoryProfile,
} from "./default-branch-standard";

const TOKEN = "test-token-never-shown";
const MINSKY = "edobry/minsky";
const UNPROTECTED = "edobry/peezombie.me";
const PRIVATE = "edobry/Minsky-Infra";
const BUILD = "build";
const UPGRADE_MESSAGE =
  "Upgrade to GitHub Pro or make this repository public to enable this feature.";

interface SeenRequest {
  url: string;
  method: string;
  body: { query?: string; variables?: Record<string, unknown> } | null;
}

/** A `fetch` that answers with the given responses in order and remembers what was asked. */
function replay(responses: Array<Pick<RecordedResponse, "status" | "body">>) {
  const seen: SeenRequest[] = [];
  let index = 0;
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    seen.push({
      url,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    });
    const next = responses[index++];
    if (!next) throw new Error(`unexpected request ${index} to ${url}`);
    return new Response(JSON.stringify(next.body), { status: next.status });
  }) as unknown as typeof fetch;
  return { fetchImpl, seen };
}

function recorded(repo: string): RecordedResponse[] {
  const responses = RECORDED_READS[repo];
  if (!responses) throw new Error(`no recording for ${repo}`);
  return responses;
}

async function readRecorded(repo: string): Promise<DefaultBranchRead> {
  return readDefaultBranchProtection(repo, TOKEN, replay(recorded(repo)));
}

type ReadRepository = Extract<DefaultBranchRead, { kind: "read" }>;

async function readRepository(repo: string): Promise<ReadRepository> {
  const read = await readRecorded(repo);
  if (read.kind !== "read") throw new Error(`expected a read, got ${read.kind}`);
  return read;
}

function differencesFor(read: ReadRepository, profile: RepositoryProfile) {
  return compareRules(wantedRules(profile), read.rules);
}

/** The Minsky repository's declaration, as written in its `.minsky/config.yaml`. */
const MINSKY_PROFILE: RepositoryProfile = {
  pullRequests: true,
  requiredChecks: [
    BUILD,
    "Prevent Placeholder Tests",
    "cold-start-migrate",
    "minsky-reviewer/approval",
  ],
};

describe("readDefaultBranchProtection against GitHub's recorded answers", () => {
  test("the Minsky repository: its rule is read and meets its own declaration", async () => {
    const read = await readRepository(MINSKY);
    expect(read.defaultBranch).toBe("main");
    expect(read.rules).toMatchObject({
      allowsForcePushes: false,
      requiresStrictStatusChecks: true,
    });
    expect(read.ruleSetCount).toBe(0);
    expect(evaluateProtection(read, MINSKY_PROFILE)).toEqual({ kind: "compliant" });
  });

  test("an unprotected public repository: read, no rule, with the checks seen on its newest commit", async () => {
    const read = await readRepository(UNPROTECTED);
    expect(read.rules).toBeNull();
    expect(read.ruleId).toBeNull();
    expect(read.observedChecks).toEqual([BUILD]);
    expect(evaluateProtection(read, {})).toMatchObject({ kind: "drift", unprotected: true });
  });

  test("a private repository on the free plan: refused by the plan, not 'no rule'", async () => {
    const read = await readRecorded(PRIVATE);
    expect(read).toEqual({ kind: "plan-refused", repo: PRIVATE, message: UPGRADE_MESSAGE });
  });

  test("asks GraphQL for the named repository, then the rule-set listing", async () => {
    const { fetchImpl, seen } = replay(recorded(UNPROTECTED));
    await readDefaultBranchProtection(UNPROTECTED, TOKEN, { fetchImpl });
    expect(seen.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
      "POST /graphql",
      "GET /repos/edobry/peezombie.me/rulesets",
    ]);
    expect(seen[0]?.body?.variables).toEqual({ owner: "edobry", name: "peezombie.me" });
  });

  test("the token is in no result", async () => {
    for (const repo of Object.keys(RECORDED_READS)) {
      expect(JSON.stringify(await readRecorded(repo))).not.toContain(TOKEN);
    }
  });
});

describe("readDefaultBranchProtection when the read fails", () => {
  test("a rejected token is 'could not be read'", async () => {
    const read = await readDefaultBranchProtection(
      MINSKY,
      TOKEN,
      replay([{ status: 401, body: {} }])
    );
    expect(read).toMatchObject({ kind: "unreadable" });
    expect(evaluateProtection(read, {}).kind).toBe("undetermined");
  });

  test("a repository the token cannot see is 'could not be read'", async () => {
    const body = { data: { repository: null }, errors: [{ type: "NOT_FOUND", message: "nope" }] };
    const read = await readDefaultBranchProtection(MINSKY, TOKEN, replay([{ status: 200, body }]));
    expect(read.kind).toBe("unreadable");
  });

  test("a network failure is 'could not be read'", async () => {
    const fetchImpl = (async () => {
      throw new Error("socket closed");
    }) as unknown as typeof fetch;
    const read = await readDefaultBranchProtection(MINSKY, TOKEN, { fetchImpl });
    expect(read).toMatchObject({ kind: "unreadable", reason: "the request failed: socket closed" });
  });

  test("a name that is not owner/name asks GitHub nothing", async () => {
    const { fetchImpl, seen } = replay([]);
    const read = await readDefaultBranchProtection("just-a-name", TOKEN, { fetchImpl });
    expect(read.kind).toBe("unreadable");
    expect(seen).toHaveLength(0);
  });

  test("an unreadable rule-set listing is unknown, never zero", async () => {
    const [graphql] = recorded(UNPROTECTED);
    const responses = [
      graphql as RecordedResponse,
      { status: 404, body: { message: "Not Found" } },
    ];
    const read = await readDefaultBranchProtection(UNPROTECTED, TOKEN, replay(responses));
    expect(read).toMatchObject({ kind: "read", ruleSetCount: null });
    expect(evaluateProtection(read, {}).kind).toBe("undetermined");
  });

  test("only active branch rule sets are counted", async () => {
    const [graphql] = recorded(UNPROTECTED);
    const sets = [
      { id: 1, target: "branch", enforcement: "active" },
      { id: 2, target: "branch", enforcement: "disabled" },
      { id: 3, target: "tag", enforcement: "active" },
    ];
    const responses = [graphql as RecordedResponse, { status: 200, body: sets }];
    const read = await readDefaultBranchProtection(UNPROTECTED, TOKEN, replay(responses));
    expect(read).toMatchObject({ kind: "read", ruleSetCount: 1 });
  });
});

describe("planProtectionMutation", () => {
  test("no rule: creates one for the default branch with every wanted part", async () => {
    const read = await readRepository(UNPROTECTED);
    const profile = { pullRequests: true, requiredChecks: [BUILD] };
    const mutation = planProtectionMutation(read, differencesFor(read, profile));
    expect(mutation).toEqual({
      kind: "create",
      left: [],
      input: {
        repositoryId: read.repositoryId,
        pattern: "main",
        allowsForcePushes: false,
        allowsDeletions: false,
        requiresApprovingReviews: true,
        requiredApprovingReviewCount: 0,
        dismissesStaleReviews: true,
        requiresStatusChecks: true,
        requiredStatusChecks: [{ context: BUILD }],
        requiresStrictStatusChecks: true,
      },
    });
  });

  test("a rule that meets the standard: nothing to write", async () => {
    const read = await readRepository(MINSKY);
    expect(planProtectionMutation(read, differencesFor(read, MINSKY_PROFILE))).toBeNull();
  });

  test("an existing rule: only the differing field is sent, nothing else is touched", async () => {
    const live = await readRepository(MINSKY);
    const read: ReadRepository = {
      ...live,
      rules: live.rules && { ...live.rules, allowsForcePushes: true },
    };
    const mutation = planProtectionMutation(read, differencesFor(read, MINSKY_PROFILE));
    expect(mutation).toEqual({
      kind: "update",
      left: [],
      input: { branchProtectionRuleId: live.ruleId, allowsForcePushes: false },
    });
  });

  test("a missing check is added with the existing App bindings kept", async () => {
    const live = await readRepository(MINSKY);
    const named = live.checkBindings.filter((binding) => binding.appId !== null);
    const read: ReadRepository = {
      ...live,
      checkBindings: named,
      rules: live.rules && { ...live.rules, requiredChecks: named.map((b) => b.context) },
    };
    const profile = { pullRequests: true, requiredChecks: [BUILD, "lint"] };
    const mutation = planProtectionMutation(read, differencesFor(read, profile));
    expect(mutation?.input.requiredStatusChecks).toEqual([...named, { context: "lint" }]);
    expect(mutation?.left).toEqual([]);
  });

  test("a missing check is NOT added when an existing check's App cannot be named", async () => {
    const read = await readRepository(MINSKY);
    expect(read.checkBindings.some((binding) => binding.appId === null)).toBe(true);
    const profile = { ...MINSKY_PROFILE, requiredChecks: [BUILD, "lint"] };
    const mutation = planProtectionMutation(read, differencesFor(read, profile));
    expect(mutation?.input).toEqual({});
    expect(mutation?.left.map((entry) => entry.difference.rule)).toEqual(["requiredChecks"]);
  });
});

// The mutation answers below are written from GitHub's GraphQL schema, not
// recorded: no mutation was run against a real repository for this task.
describe("applyProtectionMutation", () => {
  const create = {
    kind: "create" as const,
    left: [],
    input: { repositoryId: "R_1", pattern: "main", allowsForcePushes: false },
  };
  const created = {
    data: {
      createBranchProtectionRule: { branchProtectionRule: { id: "BPR_1", pattern: "main" } },
    },
  };

  test("sends the create mutation with the planned input", async () => {
    const { fetchImpl, seen } = replay([{ status: 200, body: created }]);
    expect(await applyProtectionMutation(create, TOKEN, { fetchImpl })).toEqual({
      kind: "applied",
    });
    expect(seen[0]?.body).toEqual({ query: CREATE_MUTATION, variables: { input: create.input } });
  });

  test("sends the update mutation for an existing rule", async () => {
    const update = {
      kind: "update" as const,
      left: [],
      input: { branchProtectionRuleId: "BPR_1" },
    };
    const { fetchImpl, seen } = replay([{ status: 200, body: { data: {} } }]);
    await applyProtectionMutation(update, TOKEN, { fetchImpl });
    expect(seen[0]?.body?.query).toBe(UPDATE_MUTATION);
  });

  test("an empty input sends nothing", async () => {
    const { fetchImpl, seen } = replay([]);
    const result = await applyProtectionMutation({ ...create, input: {} }, TOKEN, { fetchImpl });
    expect(result).toEqual({ kind: "nothing-to-write" });
    expect(seen).toHaveLength(0);
  });

  test("GitHub's plan refusal is told apart from any other failure", async () => {
    const refused = { data: null, errors: [{ type: "FORBIDDEN", message: UPGRADE_MESSAGE }] };
    const refusal = await applyProtectionMutation(
      create,
      TOKEN,
      replay([{ status: 200, body: refused }])
    );
    expect(refusal).toEqual({ kind: "plan-refused", message: UPGRADE_MESSAGE });

    const other = {
      data: null,
      errors: [{ type: "FORBIDDEN", message: "Resource not accessible" }],
    };
    const failure = await applyProtectionMutation(
      create,
      TOKEN,
      replay([{ status: 200, body: other }])
    );
    expect(failure).toEqual({ kind: "failed", reason: "GitHub answered: Resource not accessible" });
  });

  test("an HTTP error is a failure, never 'applied'", async () => {
    const result = await applyProtectionMutation(
      create,
      TOKEN,
      replay([{ status: 502, body: {} }])
    );
    expect(result).toEqual({ kind: "failed", reason: "GitHub answered HTTP 502" });
  });
});

describe("what the read and the plan do not take for granted", () => {
  test("the rule's pattern is read", async () => {
    expect((await readRepository(MINSKY)).rulePattern).toBe("main");
  });

  test("a rule whose pattern covers other branches is not written to", async () => {
    const live = await readRepository(MINSKY);
    const read: ReadRepository = {
      ...live,
      rulePattern: "*",
      rules: live.rules && { ...live.rules, allowsForcePushes: true },
    };
    const mutation = planProtectionMutation(read, differencesFor(read, MINSKY_PROFILE));
    expect(mutation?.input).toEqual({});
    expect(mutation?.left.map((entry) => entry.difference.rule)).toEqual(["allowsForcePushes"]);
    expect(mutation?.left[0]?.reason).toContain('the pattern "*"');
    // Nothing is sent: a request here would throw "unexpected request".
    const { fetchImpl, seen } = replay([]);
    if (!mutation) throw new Error("expected a plan that leaves everything");
    expect(await applyProtectionMutation(mutation, TOKEN, { fetchImpl })).toEqual({
      kind: "nothing-to-write",
    });
    expect(seen).toHaveLength(0);
  });

  test("no rule, answered to a token that is not an administrator, is unreadable and not 'no rule'", async () => {
    // GitHub's recorded answer for the unprotected repository with one field changed by hand:
    // whether GitHub hides a rule from such a token was not verified, so its "no rule" is not believed.
    const [graphql, ruleSets] = structuredClone(recorded(UNPROTECTED));
    if (!graphql || !ruleSets) throw new Error("recording incomplete");
    const body = graphql.body as { data: { repository: { viewerCanAdminister: boolean } } };
    expect(body.data.repository.viewerCanAdminister).toBe(true);
    body.data.repository.viewerCanAdminister = false;
    const read = await readDefaultBranchProtection(UNPROTECTED, TOKEN, replay([graphql, ruleSets]));
    expect(read.kind).toBe("unreadable");
    expect(evaluateProtection(read, {})).toMatchObject({ kind: "undetermined" });
  });
});
