/**
 * `runProjectDoctorChecks` (mt#5154): each check's pass / warning / error branch
 * through injected deps. The negative fixture is flowtato at 2026-09-14T20:44Z
 * — harness `cursor` under a Claude Code caller, `.cursor/rules` only,
 * `repository.backend: local`, neither App covering the repo, no hooks, a PAT
 * that cannot see the repo — the state the doctor reported 9/9 healthy.
 */
import { describe, test, expect } from "bun:test";
import * as path from "path";
import {
  PROJECT_CHECKS,
  runProjectDoctorChecks,
  type ProjectDoctorConfig,
  type ProjectDoctorDeps,
} from "./project-checks";
import {
  PROJECT_LOCAL_SETTINGS_FILENAME,
  buildBaselineRegistration,
  mergeHookRegistration,
} from "../setup/hook-provisioning";
import { hashRuleVersion } from "../init/shipped-rule-versions";

const WS = "/ws/flotato";
const ORIGIN = "https://github.com/edobry/flotato.git";
const INSTALL_DIR = "/state/minsky/hooks";

const HEALTHY_CONFIG: ProjectDoctorConfig = {
  workspace: { harness: "claude-code", harnessSource: "flag" },
  repository: {
    backend: "github",
    url: ORIGIN,
    github: { owner: "edobry", repo: "flotato" },
  },
  project: { slug: "edobry/flotato" },
  github: {
    token: "ghp_test",
    serviceAccount: { installationId: 11 },
    reviewer: { serviceAccount: { installationId: 22 } },
  },
};

/** A default branch that meets the base standard: no force pushes, no deletion. */
const PROTECTED_RULES = {
  allowsForcePushes: false,
  allowsDeletions: false,
  requiresPullRequest: false,
  dismissesStaleReviews: false,
  requiresStatusChecks: false,
  requiresStrictStatusChecks: false,
  requiredChecks: [],
  requiresCommitSignatures: false,
  isAdminEnforced: false,
};

/** A settings file that registers the full baseline, as `setup` writes it. */
function provisionedSettings(): string {
  const merged = mergeHookRegistration({}, buildBaselineRegistration(INSTALL_DIR), INSTALL_DIR);
  return JSON.stringify(merged);
}

function healthyDeps(overrides: Partial<ProjectDoctorDeps> = {}): ProjectDoctorDeps {
  const files = new Set<string>([
    path.join(WS, ".claude", PROJECT_LOCAL_SETTINGS_FILENAME),
    path.join(WS, ".claude/rules"),
    path.join(WS, ".claude/skills"),
    path.join(INSTALL_DIR, "record-conversation-run-state.ts"),
    path.join(INSTALL_DIR, "transcript-ingest-on-session-end.ts"),
    path.join(INSTALL_DIR, "types.ts"),
    path.join(INSTALL_DIR, "grok-conversation-identity.ts"),
  ]);
  return {
    resolveCallerHarness: () => "claude-code",
    readOriginUrl: () => ORIGIN,
    compileCheck: async () => ({
      targets: [
        { target: "claude-skills", stale: false },
        { target: "claude-rules", stale: false },
      ],
      gatedOut: [{ target: "cursor-rules-ts", kind: "harness" }],
    }),
    appCoverage: async (repo, roles) =>
      roles.map((r) => ({ ...r, status: { state: "covered" as const, repo } })),
    tokenRepoAccess: async (repo) => ({ state: "push" as const, repo }),
    readDefaultBranch: async (repo) => ({
      kind: "read" as const,
      repo,
      repositoryId: "R_1",
      isPrivate: false,
      defaultBranch: "main",
      rules: PROTECTED_RULES,
      ruleId: "BPR_1",
      rulePattern: "main",
      checkBindings: [],
      observedChecks: [],
      ruleSetCount: 0,
    }),
    hookInstallDir: INSTALL_DIR,
    pathExists: (p) => files.has(p),
    listDir: () => [],
    readTextFile: (p) =>
      p === path.join(WS, ".claude", PROJECT_LOCAL_SETTINGS_FILENAME) ? provisionedSettings() : "",
    ...overrides,
  };
}

function byCheck(diags: Array<{ check: string; status: string; message: string }>) {
  return Object.fromEntries(diags.map((d) => [d.check, d]));
}

describe("runProjectDoctorChecks — a correctly onboarded project", () => {
  test("every check passes, one row per configured App role", async () => {
    const diags = await runProjectDoctorChecks(
      { workspacePath: WS, config: HEALTHY_CONFIG },
      healthyDeps()
    );
    expect(diags.every((d) => d.scope === "project")).toBe(true);
    expect(diags.map((d) => d.status)).toEqual([
      "pass",
      "pass",
      "pass",
      "pass",
      "pass",
      "pass",
      "pass",
      "pass",
      // Updating test expectation: nine rows, was eight. The ninth is the
      // `packs` check, which passes for a project without the key.
      "pass",
      // Updating test expectation: ten rows, was nine (mt#6327). The new row
      // is the default-branch check, which passes for a protected branch.
      "pass",
    ]);
    const names = diags.map((d) => d.check);
    expect(names).toEqual([
      PROJECT_CHECKS.harness,
      PROJECT_CHECKS.compiled,
      PROJECT_CHECKS.identity,
      `${PROJECT_CHECKS.coverage} (implementer)`,
      `${PROJECT_CHECKS.coverage} (reviewer)`,
      PROJECT_CHECKS.hooks,
      PROJECT_CHECKS.ruleChecks,
      PROJECT_CHECKS.token,
      // Updating test expectation: the default-branch check sits between the
      // token check and `packs` (mt#6327; was: token, then packs).
      PROJECT_CHECKS.defaultBranch,
      // Updating test expectation: the doctor now also shows the `packs`
      // setting, as its last project check (was: the list ended at token).
      PROJECT_CHECKS.packs,
    ]);
    expect(byCheck(diags)[PROJECT_CHECKS.compiled]?.message).toContain(
      "harness-gated: cursor-rules-ts"
    );
  });
});

describe("runProjectDoctorChecks — the 2026-09-14T20:44Z flowtato state", () => {
  const BROKEN: ProjectDoctorConfig = {
    workspace: { harness: "cursor", harnessSource: "installed" },
    repository: { backend: "local" },
    github: { token: "github_pat_x", serviceAccount: { installationId: 11 } },
  };
  const brokenDeps = (): ProjectDoctorDeps =>
    healthyDeps({
      compileCheck: async () => ({
        targets: [{ target: "cursor-rules-ts", stale: false }],
        gatedOut: [],
      }),
      appCoverage: async (repo, roles) =>
        roles.map((r) => ({
          ...r,
          status: { state: "not-covered" as const, repo, coveredCount: 3 },
          settingsUrl: "https://github.com/settings/installations/11",
        })),
      tokenRepoAccess: async (repo) => ({ state: "not-accessible" as const, repo, status: 404 }),
      // Only .cursor/rules exists; no .claude at all, hooks not installed.
      pathExists: (p) => p === path.join(WS, ".cursor/rules"),
    });

  test("at least four project-scope errors, each naming its remedy", async () => {
    const diags = await runProjectDoctorChecks({ workspacePath: WS, config: BROKEN }, brokenDeps());
    const errors = diags.filter((d) => d.status === "error");
    expect(errors.length).toBeGreaterThanOrEqual(4);
    const m = byCheck(diags);

    expect(m[PROJECT_CHECKS.harness]).toMatchObject({ status: "error" });
    expect(m[PROJECT_CHECKS.harness]?.message).toContain('"cursor"');
    expect(m[PROJECT_CHECKS.harness]?.message).toContain('"claude-code"');
    expect(m[PROJECT_CHECKS.harness]?.message).toContain("defaulted from the installed clients");

    // Under the RECORDED harness the outputs are in sync, but the caller's
    // harness has nothing to load — the "zero rules reachable" finding.
    expect(m[PROJECT_CHECKS.compiled]).toMatchObject({ status: "error" });
    expect(m[PROJECT_CHECKS.compiled]?.message).toContain("no compiled outputs here");

    expect(m[PROJECT_CHECKS.identity]).toMatchObject({ status: "error" });
    expect(m[PROJECT_CHECKS.identity]?.message).toContain('repository.backend is "local"');

    expect(m[`${PROJECT_CHECKS.coverage} (implementer)`]).toMatchObject({ status: "error" });
    expect(m[`${PROJECT_CHECKS.coverage} (implementer)`]?.message).toContain("does NOT cover");

    expect(m[PROJECT_CHECKS.token]).toMatchObject({ status: "error" });
    expect(m[PROJECT_CHECKS.token]?.message).toContain("HTTP 404");
    expect(m[PROJECT_CHECKS.token]?.message).toContain("Resource not accessible");
  });

  test("hooks: the baseline is checked only for claude-code; cursor warns until inspect", async () => {
    const diags = await runProjectDoctorChecks({ workspacePath: WS, config: BROKEN }, brokenDeps());
    // Updating expectation: a Cursor/Grok project without `.cursor/hooks.json` is a warning.
    expect(byCheck(diags)[PROJECT_CHECKS.hooks]).toMatchObject({ status: "warning" });
    expect(byCheck(diags)[PROJECT_CHECKS.hooks]?.message).toContain('harness "cursor"');
  });
});

describe("runProjectDoctorChecks — individual branches", () => {
  test("harness: explicit (harnessSource: flag) mismatch is a warning, not an error", async () => {
    const diags = await runProjectDoctorChecks(
      {
        workspacePath: WS,
        config: { ...HEALTHY_CONFIG, workspace: { harness: "cursor", harnessSource: "flag" } },
      },
      healthyDeps({ compileCheck: async () => ({ targets: [], gatedOut: [] }) })
    );
    expect(byCheck(diags)[PROJECT_CHECKS.harness]).toMatchObject({ status: "warning" });
    expect(byCheck(diags)[PROJECT_CHECKS.harness]?.message).toContain("set explicitly");
  });

  test("harness: nothing recorded is a WARNING with a setup remedy (unset is normal pre-mt#5153; AT3)", async () => {
    const diags = await runProjectDoctorChecks(
      { workspacePath: WS, config: { ...HEALTHY_CONFIG, workspace: {} } },
      healthyDeps()
    );
    const h = byCheck(diags)[PROJECT_CHECKS.harness];
    expect(h).toMatchObject({ status: "warning" });
    expect((h as { suggestion?: string }).suggestion).toContain(
      "minsky setup --client claude-code"
    );
  });

  test("harness: a Grok caller with nothing recorded is told to set up --client grok", async () => {
    const diags = await runProjectDoctorChecks(
      { workspacePath: WS, config: { ...HEALTHY_CONFIG, workspace: {} } },
      healthyDeps({ resolveCallerHarness: () => "grok" })
    );
    const h = byCheck(diags)[PROJECT_CHECKS.harness];
    expect(h).toMatchObject({ status: "warning" });
    expect((h as { suggestion?: string }).suggestion).toContain("minsky setup --client grok");
    expect((h as { suggestion?: string }).suggestion).not.toContain("--client cursor");
  });

  test("harness: an undeterminable caller is a warning, and hooks/compile still evaluate", async () => {
    const diags = await runProjectDoctorChecks(
      { workspacePath: WS, config: HEALTHY_CONFIG },
      healthyDeps({ resolveCallerHarness: () => "standalone" })
    );
    expect(byCheck(diags)[PROJECT_CHECKS.harness]).toMatchObject({ status: "warning" });
    expect(byCheck(diags)[PROJECT_CHECKS.compiled]).toMatchObject({ status: "pass" });
  });

  test("compiled: stale targets are an error naming them", async () => {
    const diags = await runProjectDoctorChecks(
      { workspacePath: WS, config: HEALTHY_CONFIG },
      healthyDeps({
        compileCheck: async () => ({
          targets: [
            { target: "claude-skills", stale: true },
            { target: "claude-rules", stale: false },
          ],
          gatedOut: [],
        }),
      })
    );
    const c = byCheck(diags)[PROJECT_CHECKS.compiled];
    expect(c).toMatchObject({ status: "error" });
    expect(c?.message).toContain("claude-skills");
    expect(c?.message).not.toContain("claude-rules.");
  });

  test("compiled: a compile failure is its own error, not a crash", async () => {
    const diags = await runProjectDoctorChecks(
      { workspacePath: WS, config: HEALTHY_CONFIG },
      healthyDeps({
        compileCheck: async () => {
          throw new Error("generator exploded");
        },
      })
    );
    expect(byCheck(diags)[PROJECT_CHECKS.compiled]?.message).toContain("generator exploded");
  });

  test("identity: no origin is a warning and downstream checks say so", async () => {
    const diags = await runProjectDoctorChecks(
      {
        workspacePath: WS,
        config: { ...HEALTHY_CONFIG, project: {}, repository: { backend: "local" } },
      },
      healthyDeps({ readOriginUrl: () => null })
    );
    const m = byCheck(diags);
    expect(m[PROJECT_CHECKS.identity]).toMatchObject({ status: "warning" });
    expect(m[PROJECT_CHECKS.coverage]).toMatchObject({ status: "warning" });
    expect(m[PROJECT_CHECKS.token]).toMatchObject({ status: "warning" });
  });

  test("coverage: unknown is a warning, no-app-configured is a warning", async () => {
    for (const state of ["unknown", "no-app-configured"] as const) {
      const diags = await runProjectDoctorChecks(
        { workspacePath: WS, config: HEALTHY_CONFIG },
        healthyDeps({
          appCoverage: async (_repo, roles) =>
            roles.map((r) => ({
              ...r,
              status: state === "unknown" ? { state, reason: "timeout" } : { state },
            })),
        })
      );
      expect(byCheck(diags)[`${PROJECT_CHECKS.coverage} (implementer)`]).toMatchObject({
        status: "warning",
      });
    }
  });

  test("hooks: a missing registration names the events; missing install files are named", async () => {
    const diags = await runProjectDoctorChecks(
      { workspacePath: WS, config: HEALTHY_CONFIG },
      healthyDeps({
        readTextFile: () => JSON.stringify({ hooks: { PreToolUse: [] } }),
        pathExists: (p) => p === path.join(WS, ".claude", PROJECT_LOCAL_SETTINGS_FILENAME),
      })
    );
    const h = byCheck(diags)[PROJECT_CHECKS.hooks];
    expect(h).toMatchObject({ status: "error" });
    expect(h?.message).toContain("registration(s) missing");
    expect(h?.message).toContain(
      "not installed at /state/minsky/hooks: record-conversation-run-state.ts"
    );
  });

  test("hooks: an unparseable settings file is an error naming the file", async () => {
    const diags = await runProjectDoctorChecks(
      { workspacePath: WS, config: HEALTHY_CONFIG },
      healthyDeps({ readTextFile: () => "{not json" })
    );
    expect(byCheck(diags)[PROJECT_CHECKS.hooks]?.message).toContain("could not be parsed");
  });

  test("token: read-only is an error; no token is a warning; unknown is a warning", async () => {
    const ro = await runProjectDoctorChecks(
      { workspacePath: WS, config: HEALTHY_CONFIG },
      healthyDeps({ tokenRepoAccess: async (repo) => ({ state: "read-only", repo }) })
    );
    expect(byCheck(ro)[PROJECT_CHECKS.token]).toMatchObject({ status: "error" });

    const none = await runProjectDoctorChecks(
      {
        workspacePath: WS,
        config: { ...HEALTHY_CONFIG, github: { ...HEALTHY_CONFIG.github, token: "" } },
      },
      healthyDeps()
    );
    expect(byCheck(none)[PROJECT_CHECKS.token]).toMatchObject({ status: "warning" });

    const unknown = await runProjectDoctorChecks(
      { workspacePath: WS, config: HEALTHY_CONFIG },
      healthyDeps({
        tokenRepoAccess: async (repo) => ({ state: "unknown", repo, reason: "ENOTFOUND" }),
      })
    );
    expect(byCheck(unknown)[PROJECT_CHECKS.token]?.message).toContain("ENOTFOUND");
  });

  test("never throws: a throwing origin reader degrades to the no-origin warning", async () => {
    const diags = await runProjectDoctorChecks(
      { workspacePath: WS, config: HEALTHY_CONFIG },
      healthyDeps({
        readOriginUrl: () => {
          throw new Error("git not found");
        },
      })
    );
    expect(byCheck(diags)[PROJECT_CHECKS.identity]).toMatchObject({ status: "warning" });
  });
});

describe("runProjectDoctorChecks — a project hosted elsewhere (mt#6362)", () => {
  async function run(origin: string, token = "made-up-token") {
    const asked = { coverage: [] as string[], token: [] as string[] };
    const diags = await runProjectDoctorChecks(
      {
        workspacePath: WS,
        config: { ...HEALTHY_CONFIG, github: { ...HEALTHY_CONFIG.github, token } },
      },
      healthyDeps({
        readOriginUrl: () => origin,
        appCoverage: async (repo, roles) => {
          asked.coverage.push(repo);
          return roles.map((r) => ({ ...r, status: { state: "covered" as const, repo } }));
        },
        tokenRepoAccess: async (repo) => {
          asked.token.push(repo);
          return { state: "push" as const, repo };
        },
      })
    );
    return { asked, rows: byCheck(diags) };
  }

  const ELSEWHERE = "git@gitlab.com:edobry/flotato.git";

  test("App coverage is not looked up on GitHub under the same name", async () => {
    const { asked, rows } = await run(ELSEWHERE);
    expect(asked.coverage).toEqual([]);
    expect(rows[PROJECT_CHECKS.coverage]).toMatchObject({ status: "warning" });
    expect(rows[PROJECT_CHECKS.coverage]?.message).toContain("hosted elsewhere");
  });

  test("token access is not looked up on GitHub under the same name", async () => {
    for (const token of ["made-up-token", ""]) {
      const { asked, rows } = await run(ELSEWHERE, token);
      expect(asked.token).toEqual([]);
      expect(rows[PROJECT_CHECKS.token]).toMatchObject({ status: "warning" });
      expect(rows[PROJECT_CHECKS.token]?.message).toContain("hosted elsewhere");
    }
  });

  const CHECKED = { coverage: ["edobry/flotato"], token: ["edobry/flotato"] };

  test("an ssh:// origin on github.com is still checked", async () => {
    const { asked } = await run("ssh://git@github.com/edobry/flotato.git");
    expect(asked).toEqual(CHECKED);
  });

  test("ssh.github.com is GitHub", async () => {
    const { asked } = await run("ssh://git@ssh.github.com:443/edobry/flotato.git");
    expect(asked).toEqual(CHECKED);
  });

  test("an SSH host alias is not taken for another host", async () => {
    for (const origin of [
      "git@github-work:edobry/flotato.git",
      "git@github.com-work:edobry/flotato.git",
      "ssh://git@github-work/edobry/flotato.git",
    ]) {
      const { asked } = await run(origin);
      expect(asked).toEqual(CHECKED);
    }
  });

  test("a local-path origin is not taken for another host: the recorded slug is looked up", async () => {
    for (const origin of ["/srv/git/flotato.git", "../flotato", "file:///srv/git/flotato.git"]) {
      const { asked } = await run(origin);
      expect(asked).toEqual(CHECKED);
    }
  });

  test("with no origin, the recorded slug is looked up", async () => {
    const { asked } = await run("");
    expect(asked).toEqual(CHECKED);
  });

  test("another real host is elsewhere, whatever the address form", async () => {
    for (const origin of [
      "https://gitlab.com/edobry/flotato.git",
      "ssh://git@192.168.1.5:2222/edobry/flotato.git",
      "http://gitea/edobry/flotato.git",
      "git@notgithub.com:edobry/flotato.git",
    ]) {
      const { asked } = await run(origin);
      expect(asked).toEqual({ coverage: [], token: [] });
    }
  });
});

describe("runProjectDoctorChecks — checks behind the installed rules", () => {
  const RULE = "minsky-session-workflow";
  const LINT_ONLY = "constants-management";
  const MAIN_GUARD = "require-session-for-main-workspace-edits.ts";
  const MISSING = "refuses edits to the main checkout";
  const RULE_DIR = path.join(WS, ".minsky/rules");
  const SHARED = path.join(WS, ".claude/settings.json");
  const LOCAL = path.join(WS, ".claude", PROJECT_LOCAL_SETTINGS_FILENAME);

  const registering = (...scripts: string[]) =>
    JSON.stringify({
      hooks: {
        PreToolUse: scripts.map((script) => ({
          matcher: "*",
          hooks: [{ type: "command", command: `$CLAUDE_PROJECT_DIR/.claude/hooks/${script}` }],
        })),
      },
    });

  async function ruleCheck(
    contents: Record<string, string> = {},
    rules: string[] = [RULE],
    config: ProjectDoctorConfig = HEALTHY_CONFIG,
    frontmatter = "description: d"
  ) {
    const files: Record<string, string> = { ...contents };
    for (const id of rules) {
      files[path.join(RULE_DIR, `${id}.mdc`)] = `---\n${frontmatter}\n---\n# Rule\n`;
    }
    const diags = await runProjectDoctorChecks(
      { workspacePath: WS, config },
      healthyDeps({
        listDir: () => rules.map((id) => `${id}.mdc`),
        pathExists: (p) => p === RULE_DIR || p in files,
        readTextFile: (p) => {
          const found = files[p];
          if (found === undefined) throw Object.assign(new Error("none"), { code: "ENOENT" });
          return found;
        },
      })
    );
    const found = byCheck(diags)[PROJECT_CHECKS.ruleChecks];
    if (!found) throw new Error("no rule check");
    return found;
  }

  test("names the rule and the missing check, and still passes", async () => {
    const found = await ruleCheck();
    expect(found.status).toBe("pass");
    expect(found.message).toContain(RULE);
    expect(found.message).toContain(MISSING);
    expect(found.message).not.toMatch(/mt#|-guard/);
  });

  test("stops naming a check once either settings file registers it", async () => {
    for (const file of [SHARED, LOCAL]) {
      const found = await ruleCheck({ [file]: registering(MAIN_GUARD) });
      expect(found.message).not.toContain(MISSING);
      expect(found.message).toContain("Only partly checked");
      expect(found.message).toContain("shell commands");
    }
  });

  test("is short when nothing is missing, and says what registered means", async () => {
    const found = await ruleCheck(
      {
        [SHARED]: registering(
          "block-nested-fork-dispatch.ts",
          "check-prompt-watermark.ts",
          "dispatch-intent-write-gate.ts"
        ),
      },
      ["subagent-routing"]
    );
    expect(found.message).not.toContain("not registered");
    expect(found.message).toContain("not which tools it matches or whether it has run");
    expect(found.message.length).toBeLessThan(250);
  });

  test("reports lint checks as not inspected", async () => {
    const found = await ruleCheck({}, [LINT_ONLY]);
    expect(found.message).toContain("Lint, git or CI checks behind 1 rule was not inspected");
  });

  test("leaves out a rule the project has turned off", async () => {
    const found = await ruleCheck(
      { [path.join(WS, ".minsky/config.yaml")]: `rules:\n  disabled: [${LINT_ONLY}]\n` },
      [LINT_ONLY]
    );
    expect(found.message).not.toContain(LINT_ONLY);
  });

  test("says Claude Code hooks do not run for another harness", async () => {
    const found = await ruleCheck({ [SHARED]: registering(MAIN_GUARD) }, [RULE], {
      ...HEALTHY_CONFIG,
      workspace: { harness: "cursor" },
    });
    expect(found.message).toContain(MISSING);
    expect(found.message).toContain('this project uses "cursor"');
  });

  test("warns when a settings file cannot be parsed", async () => {
    const found = await ruleCheck({ [LOCAL]: "{not json" });
    expect(found.status).toBe("warning");
    expect(found.message).toContain(LOCAL);
  });

  test("reports a style rule that compile would install when nothing is selected", async () => {
    const found = await ruleCheck({}, [RULE], HEALTHY_CONFIG, "description: d\ntier: style");
    expect(found.message).toContain(MISSING);
  });

  test("lists what is missing after a colon", async () => {
    const found = await ruleCheck();
    expect(found.message).toContain(`${RULE} (nothing here does this: refuses`);
    expect(found.message).not.toContain("or that");
  });

  test.each([
    ["an event that is not a list", '{"hooks":{"PreToolUse":{}}}'],
    ["a group whose hooks are not a list", '{"hooks":{"PreToolUse":[{"hooks":{}}]}}'],
    ["hooks given as a list", '{"hooks":[]}'],
    ["null", "null"],
    ["a string", '"hooks"'],
  ])("warns, naming the file, for settings with the wrong shape: %s", async (_name, content) => {
    const found = await ruleCheck({ [LOCAL]: content });
    expect(found.status).toBe("warning");
    expect(found.message).toContain(LOCAL);
    expect(found.message).not.toContain(MISSING);
  });
});

describe("runProjectDoctorChecks — installed rules that are out of date (mt#5874)", () => {
  const OLD = "---\ndescription: d\n---\n# Old shipped text\n";
  const NEW = "---\ndescription: d\n---\n# New text\n";
  const IDS = ["json-parsing", "key-workflows"];
  const RULE_DIR = path.join(WS, ".minsky/rules");
  const target = (id: string) => path.join(RULE_DIR, `${id}.mdc`);

  async function ruleRow(
    installed: Record<string, string>,
    extra: Record<string, string> = {},
    listed: string[] = [OLD, NEW]
  ) {
    const files: Record<string, string> = { ...extra };
    for (const [id, content] of Object.entries(installed)) files[target(id)] = content;
    const diags = await runProjectDoctorChecks(
      { workspacePath: WS, config: { ...HEALTHY_CONFIG, tasks: { backend: "minsky" } } },
      healthyDeps({
        listDir: () => Object.keys(installed).map((id) => `${id}.mdc`),
        pathExists: (p) => p === RULE_DIR || p in files,
        readTextFile: (p) => {
          const found = files[p];
          if (found === undefined) throw Object.assign(new Error("none"), { code: "ENOENT" });
          return found;
        },
        ruleCorpus: async () =>
          IDS.map((id) => ({ id, raw: NEW, rule: { description: "d", content: NEW } as never })),
        ruleVersions: Object.fromEntries(IDS.map((id) => [id, listed.map(hashRuleVersion)])),
      })
    );
    const row = diags.find((d) => d.check === PROJECT_CHECKS.ruleChecks);
    if (!row) throw new Error("no rule check");
    return row;
  }

  test("counts the older shipped versions and names the command", async () => {
    const row = await ruleRow({ "json-parsing": OLD, "key-workflows": OLD });
    expect(row.status).toBe("warning");
    expect(row.message).toContain("2 installed rules are an older version");
    expect(row.message).toContain("minsky init --overwrite --backend minsky");
  });

  test("stays silent about an edited rule and a current one", async () => {
    const row = await ruleRow({ "json-parsing": `${OLD}mine\n`, "key-workflows": NEW });
    expect(row.status).toBe("pass");
    expect(row.message).not.toContain("older version");
  });

  test("needs no entry for the current text (mt#6011)", async () => {
    const row = await ruleRow({ "json-parsing": NEW, "key-workflows": OLD }, {}, [OLD]);
    expect(row.message).toContain("1 installed rule is an older version");
    expect(row.message).toContain("key-workflows");
  });

  test("stays silent about an older version that is not listed yet (mt#6011)", async () => {
    const row = await ruleRow({ "json-parsing": OLD }, {}, []);
    expect(row.status).toBe("pass");
    expect(row.message).not.toContain("older version");
  });

  test("stays silent about a rule the project turned off, which init would not replace", async () => {
    const row = await ruleRow(
      { "json-parsing": OLD },
      { [path.join(WS, ".minsky/config.yaml")]: "rules:\n  disabled: [json-parsing]\n" }
    );
    expect(row.message).not.toContain("older version");
  });
});
