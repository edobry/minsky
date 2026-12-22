/**
 * Tests for changeset-commands.ts repo-param resolution (mt#2745).
 *
 * Before mt#2745, all four changeset handlers (`list` / `search` / `get` /
 * `info`) declared `repo: CommonParameters.repo` but called
 * `getRepositoryBackendFromConfig()` unconditionally — `params.repo` was never
 * read, so callers naming a repo were silently routed to the ambient one.
 * The fix routes resolution through `resolveChangesetRepoUrl`, which honors
 * an explicit repo via `resolveRepositoryAndBackend({ repoParam })` (the same
 * `--repo` semantic as the rest of the CLI) and falls back to ambient config
 * resolution otherwise.
 *
 * Tests use the domain module's own `RepositoryBackendDetectionDeps` injection
 * seam (execSync / getConfiguration) — no module mocks needed.
 */

import { describe, test, expect } from "bun:test";
import {
  changesetLinkScope,
  createChangesetListExecute,
  resolveChangesetRepoUrl,
  withChangesetLinks,
} from "./changeset-commands";
import type { RepositoryBackendDetectionDeps } from "@minsky/domain/session/repository-backend-detection";

const OTHER_REPO = "https://github.com/other-org/other-repo.git";
const AMBIENT_REPO = "https://github.com/ambient-org/ambient-repo.git";

/**
 * Deps whose every member throws — proving a branch was NOT consulted.
 * The repoParam short-circuit must return before any config read or git probe.
 */
const throwingDeps: RepositoryBackendDetectionDeps = {
  execGit: () => {
    throw new Error("execSync must not be called on the repoParam short-circuit");
  },
  getConfiguration: () => {
    throw new Error("getConfiguration must not be called on the repoParam short-circuit");
  },
};

/** Deps that resolve the ambient repo from injected config (no git probes). */
const ambientDeps: RepositoryBackendDetectionDeps = {
  execGit: () => {
    throw new Error("execSync must not be called when config resolves the backend");
  },
  getConfiguration: () => ({
    repository: {
      backend: "github",
      url: AMBIENT_REPO,
      github: { owner: "ambient-org", repo: "ambient-repo" },
    },
  }),
};

describe("resolveChangesetRepoUrl (mt#2745)", () => {
  test("honors an explicit repo param — returns the named repo, not the ambient one", async () => {
    const repoUrl = await resolveChangesetRepoUrl(OTHER_REPO, throwingDeps);
    expect(repoUrl).toBe(OTHER_REPO);
  });

  test("repoParam short-circuit consults neither config nor git probes", async () => {
    // throwingDeps would reject the promise if either seam were touched.
    await expect(resolveChangesetRepoUrl(OTHER_REPO, throwingDeps)).resolves.toBe(OTHER_REPO);
  });

  test("ambient path (repo absent) resolves from configuration, unchanged", async () => {
    const repoUrl = await resolveChangesetRepoUrl(undefined, ambientDeps);
    expect(repoUrl).toBe(AMBIENT_REPO);
  });

  test("explicit repo wins over ambient config when both are available", async () => {
    const repoUrl = await resolveChangesetRepoUrl(OTHER_REPO, ambientDeps);
    expect(repoUrl).toBe(OTHER_REPO);
  });
});

describe("changeset handlers are bound to the repo-aware resolver (mt#2745)", () => {
  test("all four registered changeset commands declare repo AND route through resolveChangesetRepoUrl", async () => {
    // Register into the global shared registry (test cleanup resets it), then
    // assert each command (a) declares the `repo` param and (b) its execute
    // source routes through the shared resolver. The toString() containment
    // check is a deliberate lightweight structural binding — the resolver's
    // behavior is unit-tested above; this guards against a handler regressing
    // to the old unconditional getRepositoryBackendFromConfig() call.
    const { registerChangesetCommands } = await import("./changeset-commands");
    const { sharedCommandRegistry } = await import("../../command-registry");

    if (!sharedCommandRegistry.hasCommand("changeset.list")) {
      registerChangesetCommands();
    }

    for (const id of ["changeset.list", "changeset.search", "changeset.get", "changeset.info"]) {
      const cmd = sharedCommandRegistry.getCommand(id);
      expect(cmd).toBeDefined();
      expect(cmd?.parameters?.repo).toBeDefined();
      expect(cmd?.execute.toString()).toContain("resolveChangesetRepoUrl");
    }
  });
});

// mt#5462: JSON results carry a web link per changeset when a base is configured.
describe("withChangesetLinks", () => {
  const COCKPIT = "http://my-node.tail1234.ts.net:3737";
  const bases = { cockpitUrl: COCKPIT };
  const ambient = changesetLinkScope(undefined, AMBIENT_REPO);

  test("default-project rows link to the cockpit's changeset page by PR number", () => {
    const changesets = [
      { id: "4004", title: "one" },
      { id: "3991", title: "two" },
    ];
    expect(withChangesetLinks(changesets, bases, ambient)).toEqual([
      { id: "4004", title: "one", link: `${COCKPIT}/changeset/4004` },
      { id: "3991", title: "two", link: `${COCKPIT}/changeset/3991` },
    ]);
  });

  // A bare number in a link means the DEFAULT project's PR, so a row read from a
  // named repository must not link by it: it would open a different PR.
  test("rows from an explicitly named repository link by the qualified id", () => {
    const scope = changesetLinkScope(OTHER_REPO, OTHER_REPO);
    const [changeset] = withChangesetLinks([{ id: "4004" }], bases, scope);
    expect(changeset?.link).toBe(`${COCKPIT}/changeset/other-org%2Fother-repo%234004`);
    expect(changeset?.link).not.toBe(`${COCKPIT}/changeset/4004`);
  });

  test("rows from a named repository that cannot be expressed get no link", () => {
    const scope = changesetLinkScope("/some/local/path", "/some/local/path");
    const [changeset] = withChangesetLinks([{ id: "4004" }], bases, scope);
    expect(changeset && "link" in changeset).toBe(false);
  });

  test("an id that is not a PR number gets no link", () => {
    const [changeset] = withChangesetLinks([{ id: "not-a-number" }], bases, ambient);
    expect(changeset && "link" in changeset).toBe(false);
  });

  test("with no base configured every changeset is the same object, unchanged", () => {
    const changesets = [{ id: "4004", title: "one" }];
    const result = withChangesetLinks(changesets, {}, ambient);
    expect(result).toEqual(changesets);
    expect(result[0] === changesets[0]).toBe(true);
  });
});

describe("changesetLinkScope", () => {
  test("no repo param is the default project; a repo param is explicit", () => {
    expect(changesetLinkScope(undefined, AMBIENT_REPO)).toEqual({ kind: "ambient" });
    expect(changesetLinkScope(OTHER_REPO, OTHER_REPO)).toEqual({
      kind: "explicit",
      repoUrl: OTHER_REPO,
    });
  });
});

// mt#5772: `summary: true` returns compact rows. A repo param is passed so that
// repository resolution reads no ambient configuration.
describe("changeset.list summary mode", () => {
  const row = {
    id: "4004",
    title: "one",
    status: "open" as const,
    sourceBranch: "task/mt-1",
    targetBranch: "main",
    author: "someone",
    updatedAt: "2026-01-02T00:00:00Z",
  };
  const full = { id: "4004", title: "one", platform: "github-pr", reviews: [], commits: [] };

  function deps(truncated: boolean) {
    const calls: string[] = [];
    const service = {
      list: async () => {
        calls.push("list");
        return [full];
      },
      listSummaries: async () => {
        calls.push("listSummaries");
        return { rows: [row], limit: 100, truncated };
      },
      getPlatform: async () => "github-pr",
    };
    return {
      calls,
      deps: {
        createService: async () => service,
        loadLinkBases: async () => ({}),
      } as unknown as NonNullable<Parameters<typeof createChangesetListExecute>[0]>,
    };
  }

  test("returns only the listed fields and says it is a summary", async () => {
    const { calls, deps: injected } = deps(false);
    const result = await createChangesetListExecute(injected)({
      repo: OTHER_REPO,
      summary: true,
      json: true,
    });

    expect(calls).toEqual(["listSummaries"]);
    expect(result).toEqual({
      success: true,
      data: {
        summary: true,
        changesets: [row],
        count: 1,
        limit: 100,
        truncated: false,
        repository: OTHER_REPO,
        platform: "github-pr",
      },
    });
  });

  test("a list that fills the limit reports that it may be cut", async () => {
    const { deps: injected } = deps(true);
    const result = await createChangesetListExecute(injected)({
      repo: OTHER_REPO,
      summary: true,
      json: true,
    });
    expect(result.data).toMatchObject({ truncated: true, limit: 100 });
    expect((result.data as { notice?: string }).notice).toContain("may be cut");
  });

  test("without summary the result keeps its shape", async () => {
    const { calls, deps: injected } = deps(false);
    const result = await createChangesetListExecute(injected)({ repo: OTHER_REPO, json: true });

    expect(calls).toEqual(["list"]);
    expect(result).toEqual({
      success: true,
      data: {
        changesets: [full],
        count: 1,
        repository: OTHER_REPO,
        platform: "github-pr",
      },
    });
  });
});
