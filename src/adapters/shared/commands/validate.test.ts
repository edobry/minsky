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
  registerValidateCommands,
  liveValidateCommandDeps,
  lintParams,
  typecheckParams,
  type ValidateCommandDeps,
  type WorkspaceFs,
} from "./validate";
import type { CommandDefinition, CommandParameterMap } from "../command-registry";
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
/** How a refusal of a `workspace` outside the named session reads. */
const OUTSIDE_THE_SESSION = "outside the session";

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
  /** Stands for the main checkout: the folder the server itself runs in. */
  const MAIN_DIR = "/work/minsky";
  const DOMAIN = "packages/domain";
  /** The real path in a tree without links: every path is its own. */
  const noSymlinks = (path: string): string => path;

  /** A resolveSessionDir spy that records its calls and returns a fixed session dir. */
  function sessionResolver(sessionDir: string = SESSION_DIR) {
    const calls: Array<{ task?: string; sessionId?: string }> = [];
    const fn = async (q: { task?: string; sessionId?: string }): Promise<string> => {
      calls.push(q);
      return sessionDir;
    };
    return { fn, calls };
  }

  // Updating test expectation: this test used to pass `task` and `sessionId` beside the
  // workspace and expect the workspace back unchanged ("explicit workspace wins"). That
  // precedence is the fault: beside a session the path was resolved against the server's own
  // folder, so a worker got a result for the main checkout. A workspace ALONE is still
  // returned as given; beside a session it is now a folder inside that session (below).
  test("a workspace without task/sessionId is returned as given (resolver not called)", async () => {
    const r = sessionResolver();
    expect(
      await resolveValidateWorkspace({ workspace: "/explicit/path" }, r.fn, MAIN_DIR, noSymlinks)
    ).toBe("/explicit/path");
    expect(await resolveValidateWorkspace({ workspace: DOMAIN }, r.fn, MAIN_DIR, noSymlinks)).toBe(
      DOMAIN
    );
    expect(r.calls).toEqual([]);
  });

  describe("a workspace beside a session is a folder inside that session", () => {
    /** The message of the refusal, or the path that was accepted instead. */
    async function refusalOf(
      params: { workspace: string; task?: string; sessionId?: string },
      realpath: (path: string) => string = noSymlinks
    ): Promise<string> {
      const r = sessionResolver();
      try {
        return `accepted: ${await resolveValidateWorkspace(params, r.fn, MAIN_DIR, realpath)}`;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    }

    test("a relative workspace beside a sessionId resolves inside the session", async () => {
      const r = sessionResolver();
      const result = await resolveValidateWorkspace(
        { workspace: DOMAIN, sessionId: "sess-1" },
        r.fn,
        MAIN_DIR,
        noSymlinks
      );
      expect(result).toBe(`${SESSION_DIR}/${DOMAIN}`);
      expect(r.calls).toEqual([{ task: undefined, sessionId: "sess-1" }]);
    });

    test("a relative workspace beside a task resolves inside the session", async () => {
      const r = sessionResolver();
      const result = await resolveValidateWorkspace(
        { workspace: REVIEWER, task: "mt#1" },
        r.fn,
        MAIN_DIR,
        noSymlinks
      );
      expect(result).toBe(`${SESSION_DIR}/${REVIEWER}`);
      expect(r.calls).toEqual([{ task: "mt#1", sessionId: undefined }]);
    });

    test("`.` and the session folder's own absolute path both name the session folder", async () => {
      const r = sessionResolver();
      for (const workspace of [".", SESSION_DIR, `${SESSION_DIR}/`]) {
        expect(
          await resolveValidateWorkspace({ workspace, task: "mt#1" }, r.fn, MAIN_DIR, noSymlinks)
        ).toBe(SESSION_DIR);
      }
    });

    test("an absolute workspace inside the session is accepted", async () => {
      const r = sessionResolver();
      expect(
        await resolveValidateWorkspace(
          { workspace: `${SESSION_DIR}/${DOMAIN}`, sessionId: "sess-1" },
          r.fn,
          MAIN_DIR,
          noSymlinks
        )
      ).toBe(`${SESSION_DIR}/${DOMAIN}`);
    });

    test("a `..` that stays inside the session is accepted, normalized", async () => {
      const r = sessionResolver();
      expect(
        await resolveValidateWorkspace(
          { workspace: `${DOMAIN}/../shared`, sessionId: "sess-1" },
          r.fn,
          MAIN_DIR,
          noSymlinks
        )
      ).toBe(`${SESSION_DIR}/packages/shared`);
    });

    test("an absolute workspace in the main checkout is refused, and the message says why", async () => {
      const message = await refusalOf({ workspace: `${MAIN_DIR}/${DOMAIN}`, sessionId: "sess-1" });
      expect(message).toContain(OUTSIDE_THE_SESSION);
      expect(message).toContain("sessionId='sess-1'");
      expect(message).toContain(`${MAIN_DIR}/${DOMAIN}`);
      expect(message).toContain(SESSION_DIR);
    });

    test("a relative workspace that climbs out of the session with `..` is refused", async () => {
      const message = await refusalOf({
        workspace: `../../../../work/minsky/${DOMAIN}`,
        task: "mt#1",
      });
      expect(message).toContain(OUTSIDE_THE_SESSION);
      expect(message).toContain("task='mt#1'");
    });

    test("a `..` hidden behind a folder name is refused as well", async () => {
      expect(await refusalOf({ workspace: "packages/../../other", task: "mt#1" })).toContain(
        OUTSIDE_THE_SESSION
      );
    });

    // The comparison is of path segments. Compared as text, `<session>-copy` starts with
    // `<session>` and would pass.
    test("a sibling folder whose name starts with the session folder's name is refused", async () => {
      expect(
        await refusalOf({ workspace: `${SESSION_DIR}-copy/${DOMAIN}`, sessionId: "sess-1" })
      ).toContain(OUTSIDE_THE_SESSION);
    });

    test("a link inside the session that leads out of it is refused", async () => {
      const leadsOut = (path: string): string =>
        path.startsWith(`${SESSION_DIR}/vendor`)
          ? path.replace(`${SESSION_DIR}/vendor`, MAIN_DIR)
          : path;
      expect(
        await refusalOf({ workspace: `vendor/${DOMAIN}`, sessionId: "sess-1" }, leadsOut)
      ).toContain(OUTSIDE_THE_SESSION);
    });

    // macOS: `/tmp` is a link to `/private/tmp`. The provider may name the session folder one
    // way and the caller the other; both are the same folder.
    test("the session folder and the workspace may be spelled through different links", async () => {
      const viaTmp = "/tmp/sessions/abc";
      const tmpIsALink = (path: string): string =>
        path.startsWith("/tmp/") ? `/private${path}` : path;
      const r = sessionResolver(viaTmp);
      expect(
        await resolveValidateWorkspace(
          { workspace: `/private${viaTmp}/${DOMAIN}`, sessionId: "sess-1" },
          r.fn,
          MAIN_DIR,
          tmpIsALink
        )
      ).toBe(`${viaTmp}/${DOMAIN}`);
      expect(
        await resolveValidateWorkspace(
          { workspace: DOMAIN, sessionId: "sess-1" },
          r.fn,
          MAIN_DIR,
          tmpIsALink
        )
      ).toBe(`${viaTmp}/${DOMAIN}`);
    });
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

describe("validate.typecheck runner", () => {
  const binary = "/pinned compiler/bin/tsgo";
  const project = "a project/tsconfig.json";

  for (const { mode, CI, workers } of [
    { mode: "local", CI: undefined, workers: ["--checkers", "2"] },
    { mode: "CI", CI: "true", workers: [] },
  ]) {
    for (const config of [undefined, project]) {
      test(`runs the ${config ? "explicit" : "default"} project with ${mode} arguments`, async () => {
        const calls: Array<{ argv: string[]; cwd: string }> = [];
        const label = config ?? ".";

        const errors = await liveValidateCommandDeps.runTypecheckTarget(
          ROOT,
          label,
          binary,
          config,
          {
            env: { CI },
            spawn: (argv, { cwd }) => {
              calls.push({ argv, cwd });
              return {
                stdout: new Blob(["consumer.ts(3,7): error TS2322: incompatible type\n"]).stream(),
                stderr: new Blob().stream(),
                exited: Promise.resolve(2),
                signalCode: null,
              };
            },
          }
        );

        const target = config ? ["-p", project] : [];
        expect(calls).toEqual([{ argv: [binary, "--noEmit", ...workers, ...target], cwd: ROOT }]);
        expect(errors).toEqual([
          {
            workspace: label,
            file: "consumer.ts",
            line: 3,
            column: 7,
            code: "TS2322",
            message: "incompatible type",
          },
        ]);
      });
    }
  }
});

describe("validate.lint and validate.typecheck — the folder each one checks", () => {
  /** Stands for the main checkout: the folder the server itself runs in. */
  const MAIN = "/work/minsky";
  const SESSION = "/state/minsky/sessions/sess-1";
  const DOMAIN = "packages/domain";

  /**
   * A container whose `sessionDeps` resolve `task: "mt#1"` and `sessionId: "sess-1"` to
   * `SESSION`: the lookups `buildSessionDirResolver` makes, and nothing else.
   */
  function fakeContainer(): Parameters<typeof registerValidateCommands>[0] {
    const record = { sessionId: "sess-1", taskId: "mt#1" };
    const sessionProvider = {
      async getSessionByTaskId(taskId: string) {
        return taskId === "mt#1" ? record : null;
      },
      async listSessions() {
        return [record];
      },
      async getSession(id: string) {
        return id === "sess-1" ? record : null;
      },
      async getSessionWorkdir(id: string) {
        if (id !== "sess-1") throw new Error(`no such session ${id}`);
        return SESSION;
      },
    };
    return {
      has: (key: string) => key === "sessionDeps",
      get: () => ({ sessionProvider }),
    } as unknown as Parameters<typeof registerValidateCommands>[0];
  }

  interface ValidateResult {
    validatedWorkspace: string;
    status: "pass" | "fail";
  }

  /**
   * Both commands, registered into a registry of the test's own, with every process they would
   * start replaced by a fake that records the folder it was started in. The tree has no links.
   */
  function commandsOver(
    container?: Parameters<typeof registerValidateCommands>[0],
    eslintRun = { stdout: "[]", stderr: "", exitCode: 0 }
  ) {
    const ran = {
      eslintIn: [] as string[],
      typecheckIn: [] as Array<{ cwd: string; label: string }>,
    };
    const deps: ValidateCommandDeps = {
      cwd: () => MAIN,
      realpath: (path) => path,
      runEslint: async (cwd) => {
        ran.eslintIn.push(cwd);
        return eslintRun;
      },
      resolveTsgoBinary: (root) => ({
        kind: "resolved",
        binaryPath: "/fake/bin/tsgo",
        installRoot: root,
      }),
      readTsgoVersion: async () => "0.0.0-fake",
      readPinnedTsgoVersion: () => null,
      listTypecheckProjects: async () => ({ projects: [{ label: "." }], skipped: [] }),
      runTypecheckTarget: async (cwd, label) => {
        ran.typecheckIn.push({ cwd, label });
        return [];
      },
      lintPlaces: () => undefined,
      machinePlaces: () => undefined,
    };
    const registered = new Map<string, CommandDefinition<CommandParameterMap>>();
    registerValidateCommands(container, deps, {
      registerCommand: (cmd) => {
        registered.set(cmd.id, cmd as unknown as CommandDefinition<CommandParameterMap>);
      },
    });
    const run =
      (id: string) =>
      (params: Record<string, unknown>): Promise<ValidateResult> => {
        const command = registered.get(id);
        if (!command) throw new Error(`${id} was not registered`);
        return command.execute(params, { interface: "test" } as never) as Promise<ValidateResult>;
      };
    return { lint: run("validate.lint"), typecheck: run("validate.typecheck"), ran };
  }

  test.each([
    [2, "[]"],
    [1, "[]"],
    [137, "[]"],
    [0, "{}"],
    [0, "[{}]"],
    [0, "not JSON"],
  ] as const)("lint rejects broken runner output (exit %i, %s)", async (exitCode, stdout) => {
    const { lint } = commandsOver(undefined, { exitCode, stdout, stderr: "worker failure" });
    expect(await lint({})).toMatchObject({
      status: "fail",
      success: false,
      diagnostic: expect.stringContaining("worker failure"),
    });
  });

  const cleanFile = { filePath: "consumer.ts", errorCount: 0, warningCount: 0, messages: [] };
  const warning = { ruleId: "no-alert", severity: 1, message: "unexpected alert" };
  test.each([
    { ...cleanFile, filePath: undefined },
    { ...cleanFile, filePath: " " },
    { ...cleanFile, warningCount: 1, messages: [{ ...warning, severity: undefined }] },
    { ...cleanFile, warningCount: 1, messages: [{ ...warning, message: undefined }] },
    { ...cleanFile, warningCount: 1, messages: [{ ...warning, severity: 2 }] },
    { ...cleanFile, warningCount: 1, messages: [{ ...warning, severity: 0 }] },
  ])("lint rejects an invalid file or diagnostic in %j", async (file) => {
    const { lint } = commandsOver(undefined, {
      stdout: JSON.stringify([file]),
      stderr: "",
      exitCode: 0,
    });
    expect(await lint({})).toMatchObject({
      status: "fail",
      success: false,
      diagnostic: expect.stringContaining("ESLINT_RUNNER"),
    });
  });

  test("a failed runner never echoes the reported source into diagnostics", async () => {
    const stdout = JSON.stringify([{ ...cleanFile, source: "private source" }]);
    const { lint } = commandsOver(undefined, { stdout, stderr: "", exitCode: 2 });
    const result = await lint({});
    expect(result).toMatchObject({ status: "fail", diagnostic: expect.stringContaining("code 2") });
    expect(result).not.toMatchObject({ diagnostic: expect.stringContaining("private source") });
  });

  test("lint preserves warnings and a failed runner's findings together", async () => {
    const stdout = JSON.stringify([
      {
        filePath: "source.ts",
        errorCount: 0,
        warningCount: 1,
        messages: [{ ruleId: "no-alert", severity: 1, message: "warning" }],
      },
    ]);
    const failure = commandsOver(undefined, { exitCode: 2, stdout, stderr: "plugin failed" });
    expect(await failure.lint({})).toMatchObject({
      status: "fail",
      success: false,
      warningCount: 1,
      ruleBreakdown: { "no-alert": 1 },
      diagnostic: expect.stringContaining("plugin failed"),
    });
    const success = commandsOver(undefined, { exitCode: 0, stdout, stderr: "" });
    expect(await success.lint({})).toMatchObject({
      status: "pass",
      success: true,
      warningCount: 1,
      ruleBreakdown: { "no-alert": 1 },
    });
  });

  describe.each([
    ["sessionId", { sessionId: "sess-1" }],
    ["task", { task: "mt#1" }],
  ])("beside %s", (_name, session) => {
    test("typecheck: a relative workspace is checked inside the session", async () => {
      const { typecheck, ran } = commandsOver(fakeContainer());
      const result = await typecheck({ ...session, workspace: DOMAIN });
      expect(result.validatedWorkspace).toBe(`${SESSION}/${DOMAIN}`);
      expect(ran.typecheckIn).toEqual([{ cwd: `${SESSION}/${DOMAIN}`, label: DOMAIN }]);
    });

    test("lint: a relative workspace is checked inside the session", async () => {
      const { lint, ran } = commandsOver(fakeContainer());
      const result = await lint({ ...session, workspace: DOMAIN });
      expect(result.validatedWorkspace).toBe(`${SESSION}/${DOMAIN}`);
      expect(ran.eslintIn).toEqual([`${SESSION}/${DOMAIN}`]);
    });

    test("typecheck: without workspace the whole session is checked", async () => {
      const { typecheck, ran } = commandsOver(fakeContainer());
      const result = await typecheck({ ...session });
      expect(result.validatedWorkspace).toBe(SESSION);
      expect(ran.typecheckIn).toEqual([{ cwd: SESSION, label: "." }]);
    });

    test("lint: without workspace the whole session is checked", async () => {
      const { lint, ran } = commandsOver(fakeContainer());
      const result = await lint({ ...session });
      expect(result.validatedWorkspace).toBe(SESSION);
      expect(ran.eslintIn).toEqual([SESSION]);
    });

    test("typecheck: an absolute path into the main checkout is refused, and no checker runs", async () => {
      const { typecheck, ran } = commandsOver(fakeContainer());
      await expect(typecheck({ ...session, workspace: `${MAIN}/${DOMAIN}` })).rejects.toThrow(
        OUTSIDE_THE_SESSION
      );
      expect(ran.typecheckIn).toEqual([]);
    });

    test("lint: an absolute path into the main checkout is refused, and eslint does not run", async () => {
      const { lint, ran } = commandsOver(fakeContainer());
      await expect(lint({ ...session, workspace: `${MAIN}/${DOMAIN}` })).rejects.toThrow(
        OUTSIDE_THE_SESSION
      );
      expect(ran.eslintIn).toEqual([]);
    });

    test("a path that climbs out of the session with `..` is refused by both", async () => {
      const { lint, typecheck, ran } = commandsOver(fakeContainer());
      const climbsOut = `../../../../work/minsky/${DOMAIN}`;
      await expect(typecheck({ ...session, workspace: climbsOut })).rejects.toThrow(
        OUTSIDE_THE_SESSION
      );
      await expect(lint({ ...session, workspace: climbsOut })).rejects.toThrow(OUTSIDE_THE_SESSION);
      expect(ran).toEqual({ eslintIn: [], typecheckIn: [] });
    });
  });

  describe("without task or sessionId, as before", () => {
    test("typecheck: a relative workspace is taken from the server's own folder", async () => {
      const { typecheck, ran } = commandsOver(fakeContainer());
      const result = await typecheck({ workspace: DOMAIN });
      expect(result.validatedWorkspace).toBe(`${MAIN}/${DOMAIN}`);
      expect(ran.typecheckIn).toEqual([{ cwd: `${MAIN}/${DOMAIN}`, label: DOMAIN }]);
    });

    // eslint is started with the path as given, so a relative one is relative to the folder
    // the server runs in.
    test("lint: a workspace is handed to eslint as given", async () => {
      const { lint, ran } = commandsOver(fakeContainer());
      const result = await lint({ workspace: DOMAIN });
      expect(result.validatedWorkspace).toBe(DOMAIN);
      expect(ran.eslintIn).toEqual([DOMAIN]);
    });

    test("with no routing argument both check the server's own folder", async () => {
      const { lint, typecheck, ran } = commandsOver();
      expect((await typecheck({})).validatedWorkspace).toBe(MAIN);
      expect((await lint({})).validatedWorkspace).toBe(MAIN);
      expect(ran).toEqual({ eslintIn: [MAIN], typecheckIn: [{ cwd: MAIN, label: "." }] });
    });
  });

  test.each([
    ["validate.lint", lintParams.workspace.description],
    ["validate.typecheck", typecheckParams.workspace.description],
  ])("%s says what `workspace` means beside a session", (_id, description) => {
    expect(description).toContain("it names a folder inside that session");
    expect(description).toContain("a relative path is taken from the session folder");
    expect(description).toContain("a path that leads outside the session is refused");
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
