/**
 * Tests for validate command helpers.
 *
 * Covers `discoverTypecheckWorkspaces` — the workspace-discovery logic that makes
 * `validate.typecheck` cover sub-workspaces with their own `typecheck` script
 * (mt#2256). The discovery logic is exercised against an INJECTED in-memory filesystem
 * (no real fs) so the unit test is deterministic and race-free; the real-fs path is
 * covered end-to-end by `scripts/smoke-validate-typecheck-workspaces.ts`.
 */

import { describe, test, expect } from "bun:test";
import {
  discoverTypecheckWorkspaces,
  discoverStandaloneTypecheckProjects,
  resolveValidateWorkspace,
  buildSessionDirResolver,
  lintParams,
  typecheckParams,
  type WorkspaceFs,
} from "./validate";
import { listTypecheckProjects } from "../../../utils/typecheck-projects";

const ROOT = "/repo";

/**
 * Build an injectable {@link WorkspaceFs} over an in-memory tree.
 *
 * @param files Map of absolute path → file contents. Directory listings are derived from
 *              the set of file paths, so no explicit directory entries are needed.
 */
function memFs(files: Record<string, string>): WorkspaceFs {
  const paths = Object.keys(files);
  return {
    readFile: async (path) => {
      if (path in files) {
        return files[path] as string;
      }
      throw new Error(`ENOENT: ${path}`);
    },
    readdir: async (dir) => {
      const prefix = dir.endsWith("/") ? dir : `${dir}/`;
      const children = new Set<string>();
      for (const p of paths) {
        if (p.startsWith(prefix)) {
          const rest = p.slice(prefix.length);
          const segment = rest.split("/")[0];
          if (segment) {
            children.add(segment);
          }
        }
      }
      if (children.size === 0) {
        throw new Error(`ENOENT: ${dir}`);
      }
      return [...children];
    },
    exists: async (path) => paths.some((p) => p === path),
  };
}

function rootPkg(workspaces: unknown): string {
  return JSON.stringify({ name: "root", workspaces });
}

function wsPkg(name: string, typecheck?: string): string {
  return JSON.stringify({ name, scripts: typecheck ? { typecheck } : {} });
}

const TSC = "tsc --noEmit";
const TSCONFIG = JSON.stringify({ compilerOptions: { noEmit: true } });
const REVIEWER = "services/reviewer";

describe("discoverTypecheckWorkspaces", () => {
  test("includes only workspaces with their own typecheck script AND a tsconfig", async () => {
    const fs = memFs({
      [`${ROOT}/package.json`]: rootPkg(["packages/*", "services/*"]),
      // Has typecheck script + tsconfig → included
      [`${ROOT}/services/reviewer/package.json`]: wsPkg("reviewer", TSC),
      [`${ROOT}/services/reviewer/tsconfig.json`]: TSCONFIG,
      // Has tsconfig but no typecheck script → excluded
      [`${ROOT}/services/cockpit/package.json`]: wsPkg("cockpit"),
      [`${ROOT}/services/cockpit/tsconfig.json`]: TSCONFIG,
      [`${ROOT}/packages/domain/package.json`]: wsPkg("domain"),
      [`${ROOT}/packages/domain/tsconfig.json`]: TSCONFIG,
      // Has typecheck script but no tsconfig → excluded
      [`${ROOT}/packages/shared/package.json`]: wsPkg("shared", TSC),
    });

    expect(await discoverTypecheckWorkspaces(ROOT, fs)).toEqual([REVIEWER]);
  });

  test("returns sorted results across multiple matching workspaces", async () => {
    const fs = memFs({
      [`${ROOT}/package.json`]: rootPkg(["services/*"]),
      [`${ROOT}/services/zeta/package.json`]: wsPkg("zeta", TSC),
      [`${ROOT}/services/zeta/tsconfig.json`]: TSCONFIG,
      [`${ROOT}/services/alpha/package.json`]: wsPkg("alpha", TSC),
      [`${ROOT}/services/alpha/tsconfig.json`]: TSCONFIG,
    });

    expect(await discoverTypecheckWorkspaces(ROOT, fs)).toEqual([
      "services/alpha",
      "services/zeta",
    ]);
  });

  test("supports the object form of `workspaces` ({ packages: [...] })", async () => {
    const fs = memFs({
      [`${ROOT}/package.json`]: rootPkg({ packages: ["services/*"] }),
      [`${ROOT}/services/reviewer/package.json`]: wsPkg("reviewer", TSC),
      [`${ROOT}/services/reviewer/tsconfig.json`]: TSCONFIG,
    });

    expect(await discoverTypecheckWorkspaces(ROOT, fs)).toEqual([REVIEWER]);
  });

  test("supports literal (non-glob) workspace paths", async () => {
    const fs = memFs({
      [`${ROOT}/package.json`]: rootPkg(["services/reviewer"]),
      [`${ROOT}/services/reviewer/package.json`]: wsPkg("reviewer", TSC),
      [`${ROOT}/services/reviewer/tsconfig.json`]: TSCONFIG,
    });

    expect(await discoverTypecheckWorkspaces(ROOT, fs)).toEqual([REVIEWER]);
  });

  test("conservatively skips unsupported glob patterns (** and embedded globs)", async () => {
    const fs = memFs({
      [`${ROOT}/package.json`]: rootPkg(["packages/**", "svc-*/inner"]),
      [`${ROOT}/packages/domain/package.json`]: wsPkg("domain", TSC),
      [`${ROOT}/packages/domain/tsconfig.json`]: TSCONFIG,
    });

    expect(await discoverTypecheckWorkspaces(ROOT, fs)).toEqual([]);
  });

  test("skips heavy/irrelevant dirs (node_modules, dist, dot-dirs) when enumerating a glob", async () => {
    const fs = memFs({
      [`${ROOT}/package.json`]: rootPkg(["services/*"]),
      // Legit workspace
      [`${ROOT}/services/reviewer/package.json`]: wsPkg("reviewer", TSC),
      [`${ROOT}/services/reviewer/tsconfig.json`]: TSCONFIG,
      // Heavy / irrelevant siblings that happen to match the glob — must be skipped before probing
      [`${ROOT}/services/node_modules/some-pkg/package.json`]: wsPkg("some-pkg", TSC),
      [`${ROOT}/services/node_modules/some-pkg/tsconfig.json`]: TSCONFIG,
      [`${ROOT}/services/.cache/package.json`]: wsPkg("cache", TSC),
      [`${ROOT}/services/.cache/tsconfig.json`]: TSCONFIG,
      [`${ROOT}/services/dist/package.json`]: wsPkg("dist", TSC),
      [`${ROOT}/services/dist/tsconfig.json`]: TSCONFIG,
    });

    expect(await discoverTypecheckWorkspaces(ROOT, fs)).toEqual([REVIEWER]);
  });

  test("fail-open: missing root package.json yields empty list", async () => {
    const fs = memFs({});
    expect(await discoverTypecheckWorkspaces(ROOT, fs)).toEqual([]);
  });

  test("fail-open: a workspace with unreadable package.json is skipped, others discovered", async () => {
    const fs = memFs({
      [`${ROOT}/package.json`]: rootPkg(["services/*"]),
      [`${ROOT}/services/good/package.json`]: wsPkg("good", TSC),
      [`${ROOT}/services/good/tsconfig.json`]: TSCONFIG,
      // Broken package.json (invalid JSON) but has a tsconfig
      [`${ROOT}/services/bad/package.json`]: "{ not valid json",
      [`${ROOT}/services/bad/tsconfig.json`]: TSCONFIG,
    });

    expect(await discoverTypecheckWorkspaces(ROOT, fs)).toEqual(["services/good"]);
  });
});

describe("discoverStandaloneTypecheckProjects", () => {
  /** Root package.json carrying only a `scripts` map — the declaration this discovery reads. */
  function scriptsPkg(scripts: Record<string, string>): string {
    return JSON.stringify({ name: "root", scripts });
  }

  const HOOKS_PROJECT = "tsconfig.hooks.json";
  const SCRIPTS_PROJECT = "tsconfig.scripts.json";
  const HOOKS_SCRIPT = `tsgo --noEmit -p ${HOOKS_PROJECT}`;

  test("finds the tsconfig each typecheck:* script names via -p", async () => {
    const fs = memFs({
      [`${ROOT}/package.json`]: scriptsPkg({
        typecheck: "bun run typecheck:root && bun run typecheck:hooks",
        "typecheck:root": "tsgo --noEmit",
        "typecheck:hooks": HOOKS_SCRIPT,
        "typecheck:scripts": `tsgo --noEmit -p ${SCRIPTS_PROJECT}`,
      }),
      [`${ROOT}/${HOOKS_PROJECT}`]: TSCONFIG,
      [`${ROOT}/${SCRIPTS_PROJECT}`]: TSCONFIG,
    });

    expect((await discoverStandaloneTypecheckProjects(ROOT, fs)).projects).toEqual([
      HOOKS_PROJECT,
      SCRIPTS_PROJECT,
    ]);
  });

  test("skips typecheck:root — it has no -p, and the root project is checked directly", async () => {
    const fs = memFs({
      [`${ROOT}/package.json`]: scriptsPkg({ "typecheck:root": "tsgo --noEmit" }),
    });

    expect((await discoverStandaloneTypecheckProjects(ROOT, fs)).projects).toEqual([]);
  });

  test("ignores non-typecheck scripts that happen to pass -p", async () => {
    const fs = memFs({
      [`${ROOT}/package.json`]: scriptsPkg({ build: "some-tool -p build.config.json" }),
      [`${ROOT}/build.config.json`]: TSCONFIG,
    });

    expect((await discoverStandaloneTypecheckProjects(ROOT, fs)).projects).toEqual([]);
  });

  test("accepts --project, the equals forms, and quoted paths", async () => {
    const fs = memFs({
      [`${ROOT}/package.json`]: scriptsPkg({
        "typecheck:a": 'tsgo --noEmit --project "tsconfig.a.json"',
        "typecheck:b": "tsgo --noEmit -p 'tsconfig.b.json'",
        // Equals form — npm/bun scripts use it interchangeably with the space form. A project
        // declared this way used to be dropped silently (PR #2372 R1 BLOCKING).
        "typecheck:c": "tsgo --noEmit --project=tsconfig.c.json",
        "typecheck:d": 'tsgo --noEmit -p="tsconfig.d.json"',
      }),
      [`${ROOT}/tsconfig.a.json`]: TSCONFIG,
      [`${ROOT}/tsconfig.b.json`]: TSCONFIG,
      [`${ROOT}/tsconfig.c.json`]: TSCONFIG,
      [`${ROOT}/tsconfig.d.json`]: TSCONFIG,
    });

    expect((await discoverStandaloneTypecheckProjects(ROOT, fs)).projects).toEqual([
      "tsconfig.a.json",
      "tsconfig.b.json",
      "tsconfig.c.json",
      "tsconfig.d.json",
    ]);
  });

  test("skips a declared project whose tsconfig does not exist", async () => {
    const fs = memFs({
      [`${ROOT}/package.json`]: scriptsPkg({
        "typecheck:gone": "tsgo --noEmit -p tsconfig.gone.json",
        "typecheck:hooks": HOOKS_SCRIPT,
      }),
      [`${ROOT}/${HOOKS_PROJECT}`]: TSCONFIG,
    });

    expect((await discoverStandaloneTypecheckProjects(ROOT, fs)).projects).toEqual([HOOKS_PROJECT]);
  });

  test("deduplicates a project two scripts both name", async () => {
    const fs = memFs({
      [`${ROOT}/package.json`]: scriptsPkg({
        "typecheck:hooks": HOOKS_SCRIPT,
        "typecheck:hooks-watch": `${HOOKS_SCRIPT} --watch`,
      }),
      [`${ROOT}/${HOOKS_PROJECT}`]: TSCONFIG,
    });

    expect((await discoverStandaloneTypecheckProjects(ROOT, fs)).projects).toEqual([HOOKS_PROJECT]);
  });

  test("fails open to [] when the root package.json is missing or unparseable", async () => {
    expect((await discoverStandaloneTypecheckProjects(ROOT, memFs({}))).projects).toEqual([]);
    expect(
      (await discoverStandaloneTypecheckProjects(ROOT, memFs({ [`${ROOT}/package.json`]: "{{{" })))
        .projects
    ).toEqual([]);
  });

  // mt#3895: `infra/` is discovered (its tsconfig is tracked) but a root `bun install` never
  // populates it — its deps come from `pulumi install`. Running it anyway reported two TS2307
  // module-resolution errors in every session that had not run that command.
  describe("uninstalled non-workspace sub-project (mt#3895)", () => {
    const INFRA_PROJECT = "infra/tsconfig.json";

    function withInfra(extra: Record<string, string>) {
      return memFs({
        [`${ROOT}/package.json`]: JSON.stringify({
          name: "root",
          workspaces: ["packages/*", "services/*"],
          scripts: {
            "typecheck:hooks": HOOKS_SCRIPT,
            "typecheck:infra": `tsgo --noEmit -p ${INFRA_PROJECT}`,
          },
        }),
        [`${ROOT}/${HOOKS_PROJECT}`]: TSCONFIG,
        [`${ROOT}/${INFRA_PROJECT}`]: TSCONFIG,
        ...extra,
      });
    }

    test("skips it, and reports the skip with a reason naming the install", async () => {
      const result = await discoverStandaloneTypecheckProjects(
        ROOT,
        withInfra({ [`${ROOT}/infra/package.json`]: JSON.stringify({ name: "minsky-infra" }) })
      );

      expect(result.projects).toEqual([HOOKS_PROJECT]);
      expect(result.skipped).toHaveLength(1);
      expect(result.skipped[0]?.project).toBe(INFRA_PROJECT);
      expect(result.skipped[0]?.reason).toContain("pulumi install");
    });

    test("runs it once its node_modules exists", async () => {
      const result = await discoverStandaloneTypecheckProjects(
        ROOT,
        withInfra({
          [`${ROOT}/infra/package.json`]: JSON.stringify({ name: "minsky-infra" }),
          [`${ROOT}/infra/node_modules`]: "",
        })
      );

      expect(result.projects).toEqual([HOOKS_PROJECT, INFRA_PROJECT]);
      expect(result.skipped).toEqual([]);
    });

    // The discriminator that makes the rule safe. packages/* members have their own
    // package.json and NO local node_modules — bun hoists to the root — so a rule keyed only
    // on "package.json without node_modules" would silently drop them.
    test("does NOT skip a workspace member that has no local node_modules", async () => {
      const PACKAGES_PROJECT = "packages/domain/tsconfig.json";
      const fs = memFs({
        [`${ROOT}/package.json`]: JSON.stringify({
          name: "root",
          workspaces: ["packages/*", "services/*"],
          scripts: { "typecheck:packages": `tsgo --noEmit -p ${PACKAGES_PROJECT}` },
        }),
        [`${ROOT}/${PACKAGES_PROJECT}`]: TSCONFIG,
        [`${ROOT}/packages/domain/package.json`]: JSON.stringify({ name: "@minsky/domain" }),
      });

      const result = await discoverStandaloneTypecheckProjects(ROOT, fs);
      expect(result.projects).toEqual([PACKAGES_PROJECT]);
      expect(result.skipped).toEqual([]);
    });

    test("does NOT skip a root-level tsconfig, which has no sub-project of its own", async () => {
      const result = await discoverStandaloneTypecheckProjects(
        ROOT,
        memFs({
          [`${ROOT}/package.json`]: JSON.stringify({
            name: "root",
            workspaces: ["packages/*"],
            scripts: { "typecheck:hooks": HOOKS_SCRIPT },
          }),
          [`${ROOT}/${HOOKS_PROJECT}`]: TSCONFIG,
        })
      );

      expect(result.projects).toEqual([HOOKS_PROJECT]);
      expect(result.skipped).toEqual([]);
    });

    // PR #2743 R1: `"./packages/*"` and `"packages/*/"` are both legal workspaces entries.
    // Before normalization they read as non-members, which would skip a project that must
    // always run — the false-negative direction this whole change exists to avoid.
    test.each([
      ["leading ./", "./packages/*"],
      ["trailing /", "packages/*/"],
      ["both", "./packages/*/"],
    ])("treats a workspace glob spelled with %s as matching", async (_label, pattern) => {
      const PACKAGES_PROJECT = "packages/domain/tsconfig.json";
      const result = await discoverStandaloneTypecheckProjects(
        ROOT,
        memFs({
          [`${ROOT}/package.json`]: JSON.stringify({
            name: "root",
            workspaces: [pattern],
            scripts: { "typecheck:packages": `tsgo --noEmit -p ${PACKAGES_PROJECT}` },
          }),
          [`${ROOT}/${PACKAGES_PROJECT}`]: TSCONFIG,
          [`${ROOT}/packages/domain/package.json`]: JSON.stringify({ name: "@minsky/domain" }),
        })
      );

      expect(result.projects).toEqual([PACKAGES_PROJECT]);
      expect(result.skipped).toEqual([]);
    });

    // The install command is per-directory; an unknown sub-project must not inherit infra's.
    test("names a generic install for a sub-project with no known install command", async () => {
      const OTHER_PROJECT = "vendored/tsconfig.json";
      const result = await discoverStandaloneTypecheckProjects(
        ROOT,
        memFs({
          [`${ROOT}/package.json`]: JSON.stringify({
            name: "root",
            workspaces: ["packages/*"],
            scripts: { "typecheck:other": `tsgo --noEmit -p ${OTHER_PROJECT}` },
          }),
          [`${ROOT}/${OTHER_PROJECT}`]: TSCONFIG,
          [`${ROOT}/vendored/package.json`]: JSON.stringify({ name: "vendored" }),
        })
      );

      expect(result.skipped[0]?.project).toBe(OTHER_PROJECT);
      expect(result.skipped[0]?.reason).toContain("Install its dependencies");
      expect(result.skipped[0]?.reason).not.toContain("pulumi");
    });

    test("does NOT skip a non-workspace sub-project that has no package.json of its own", async () => {
      const WEB_PROJECT = "src/cockpit/web/tsconfig.json";
      const result = await discoverStandaloneTypecheckProjects(
        ROOT,
        memFs({
          [`${ROOT}/package.json`]: JSON.stringify({
            name: "root",
            workspaces: ["packages/*"],
            scripts: { "typecheck:cockpit-web": `tsgo --noEmit -p ${WEB_PROJECT}` },
          }),
          [`${ROOT}/${WEB_PROJECT}`]: TSCONFIG,
        })
      );

      expect(result.projects).toEqual([WEB_PROJECT]);
      expect(result.skipped).toEqual([]);
    });
  });
});

describe("resolveValidateWorkspace", () => {
  const SESSION_DIR = "/state/sessions/abc/workdir";

  /** A resolveSessionDir spy that records its calls and returns a fixed session dir. */
  function sessionResolver() {
    const calls: Array<{ task?: string; sessionId?: string }> = [];
    const fn = async (q: { task?: string; sessionId?: string }): Promise<string> => {
      calls.push(q);
      return SESSION_DIR;
    };
    return { fn, calls };
  }

  test("explicit workspace wins over task/sessionId (resolver not called)", async () => {
    const r = sessionResolver();
    const result = await resolveValidateWorkspace(
      { workspace: "/explicit/path", task: "mt#1", sessionId: "sess-1" },
      r.fn
    );
    expect(result).toBe("/explicit/path");
    expect(r.calls).toEqual([]);
  });

  test("task resolves via the injected resolver when no workspace given", async () => {
    const r = sessionResolver();
    const result = await resolveValidateWorkspace({ task: "mt#2336" }, r.fn);
    expect(result).toBe(SESSION_DIR);
    expect(r.calls).toEqual([{ task: "mt#2336", sessionId: undefined }]);
  });

  test("sessionId resolves via the injected resolver when no workspace given", async () => {
    const r = sessionResolver();
    const result = await resolveValidateWorkspace({ sessionId: "sess-9" }, r.fn);
    expect(result).toBe(SESSION_DIR);
    expect(r.calls).toEqual([{ task: undefined, sessionId: "sess-9" }]);
  });

  test("falls back to the injected cwd when neither workspace nor task/sessionId given", async () => {
    const r = sessionResolver();
    const result = await resolveValidateWorkspace({}, r.fn, "/fake/cwd");
    expect(result).toBe("/fake/cwd");
    expect(r.calls).toEqual([]);
  });

  test("treats an empty-string workspace as 'not provided' and falls through", async () => {
    const r = sessionResolver();
    const result = await resolveValidateWorkspace({ workspace: "", task: "mt#5" }, r.fn);
    expect(result).toBe(SESSION_DIR);
    expect(r.calls).toEqual([{ task: "mt#5", sessionId: undefined }]);
  });
});

describe("validate param sets — no workspace defaultValue (mt#2336 routing regression)", () => {
  // If `workspace` carried a defaultValue, the parameter layer would always inject
  // `params.workspace` and resolveValidateWorkspace's "explicit workspace wins" branch
  // would fire on every call — silently disabling task/sessionId routing. Guard against
  // a future re-introduction of the default.
  test("lint workspace param has no defaultValue", () => {
    expect("defaultValue" in lintParams.workspace).toBe(false);
  });

  test("typecheck workspace param has no defaultValue", () => {
    expect("defaultValue" in typecheckParams.workspace).toBe(false);
  });
});

describe("buildSessionDirResolver — container-absent path", () => {
  test("rejects with an actionable error (naming the task) when no container is provided", async () => {
    const resolve = buildSessionDirResolver(undefined);
    await expect(resolve({ task: "mt#2336" })).rejects.toThrow(/task='mt#2336'/);
  });

  test("error names sessionId when that is the supplied param, and never falls back to cwd", async () => {
    const resolve = buildSessionDirResolver(undefined);
    await expect(resolve({ sessionId: "sess-7" })).rejects.toThrow(/sessionId='sess-7'/);
  });

  test("rejects (does not resolve) when container lacks sessionDeps", async () => {
    // A container whose `has("sessionDeps")` is false must error, not silently use cwd.
    const fakeContainer = { has: () => false } as unknown as Parameters<
      typeof buildSessionDirResolver
    >[0];
    const resolve = buildSessionDirResolver(fakeContainer);
    await expect(resolve({ task: "mt#9" })).rejects.toThrow(/Cannot resolve session workspace/);
  });
});

describe("listTypecheckProjects (mt#5876 — the list the commit hook shares)", () => {
  test("lists each project once, including every -p of a chained script", async () => {
    const fs = memFs({
      [`${ROOT}/package.json`]: JSON.stringify({
        workspaces: ["packages/*"],
        scripts: {
          "typecheck:extra": "tsgo --noEmit -p a.json && tsgo --noEmit -p b.json",
          "typecheck:cockpit-web": "tsgo --noEmit -p src/cockpit/web/tsconfig.json",
        },
      }),
      [`${ROOT}/packages/shared/package.json`]: wsPkg("shared", TSC),
      [`${ROOT}/packages/shared/tsconfig.json`]: TSCONFIG,
      [`${ROOT}/src/cockpit/web/tsconfig.json`]: TSCONFIG,
      [`${ROOT}/a.json`]: TSCONFIG,
      [`${ROOT}/b.json`]: TSCONFIG,
    });

    expect((await listTypecheckProjects(ROOT, fs)).projects).toEqual([
      { label: "." },
      { label: "packages/shared", tsconfig: "packages/shared/tsconfig.json" },
      { label: "src/cockpit/web", tsconfig: "src/cockpit/web/tsconfig.json" },
      { label: "a.json", tsconfig: "a.json" },
      { label: "b.json", tsconfig: "b.json" },
    ]);
  });
});
