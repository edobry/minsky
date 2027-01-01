#!/usr/bin/env bun
// Tests for the post-merge deploy-verification reminder (mt#2353).

import { describe, expect, test } from "bun:test";
import {
  parsePrUrl,
  resolveDeployRoot,
  extractMergedPrRef,
  buildDeployVerificationReminder,
  loadLocalRestartHints,
  type LocalTargetHint,
  buildTrayReinstallReminder,
  decideDeployReminder,
  renderAffectedServicesLine,
  type PostMergeDeps,
} from "./deploy-verification-after-merge";
import { findAffectedServices, listDeployableServices } from "./deploy-surface-detector";
import type { MergeDetectFs, ToolHookInput } from "./types";
import type { PrFile } from "./require-execution-evidence-before-merge";

const MERGE_TOOL = "mcp__minsky__session_pr_merge";
const PR_URL = "https://github.com/edobry/minsky/pull/1741";
const ROOT = "/repo";
const REVIEWER_SOURCE = "services/reviewer/src/index.ts";
const REPO = "edobry/minsky";
const INFRA_INDEX = "infra/index.ts";
const TRAY_FILE = "cockpit-tray/src-tauri/src/menu.rs";
// mt#5002's originating file: consumed by the cockpit at build time, but attributed
// to minsky-mcp by DEPLOY_SURFACE_SERVICE_MAP's `/^src\//` entry (mt#4013).
const CATALOG_JSON = "src/generated/interceptor-catalog.json";
const DEPLOY_WAIT = "deployment_wait-for-latest";
const INSTALL_LOCAL = "install-local.sh";
const f = (filename: string): PrFile => ({ filename, status: "modified" });

/** A merge tool_result carrying the given metadata. */
const mergeResult = (metadata: Record<string, unknown>): Record<string, unknown> => ({
  success: true,
  result: { mergeInfo: { metadata } },
});

/** A ToolHookInput for a successful merge with the given metadata. */
const mergeInput = (metadata: Record<string, unknown>): ToolHookInput => ({
  session_id: "s",
  cwd: ROOT,
  hook_event_name: "PostToolUse",
  tool_name: MERGE_TOOL,
  tool_input: { task: "mt#2353" },
  tool_result: mergeResult(metadata),
});

describe("parsePrUrl (mt#2353)", () => {
  test("parses owner/repo + number from a PR URL", () => {
    expect(parsePrUrl(PR_URL)).toEqual({ repo: REPO, prNumber: 1741 });
  });

  test("tolerates a trailing path/query/fragment", () => {
    expect(parsePrUrl(`${PR_URL}/files`)).toEqual({ repo: REPO, prNumber: 1741 });
  });

  test("returns null for a non-PR URL", () => {
    expect(parsePrUrl("https://github.com/edobry/minsky/issues/10")).toBeNull();
    expect(parsePrUrl("not a url")).toBeNull();
  });
});

describe("extractMergedPrRef (mt#2353)", () => {
  const failDerive = (): string | null => null;
  const stubDerive = (): string => REPO;

  test("prefers pr_url", () => {
    expect(extractMergedPrRef(mergeResult({ pr_url: PR_URL }), "/repo", failDerive)).toEqual({
      repo: REPO,
      prNumber: 1741,
    });
  });

  test("falls back to pr_number + derived repo when no pr_url", () => {
    expect(extractMergedPrRef(mergeResult({ pr_number: 1741 }), "/repo", stubDerive)).toEqual({
      repo: REPO,
      prNumber: 1741,
    });
  });

  test("null when pr_number present but repo cannot be derived", () => {
    expect(extractMergedPrRef(mergeResult({ pr_number: 1741 }), "/repo", failDerive)).toBeNull();
  });

  test("null when neither pr_url nor pr_number is present", () => {
    expect(extractMergedPrRef(mergeResult({}), "/repo", stubDerive)).toBeNull();
  });
});

describe("buildDeployVerificationReminder (mt#2353)", () => {
  test("names the files and the mandatory verify action + flake-is-blocker rule", () => {
    const r = buildDeployVerificationReminder([INFRA_INDEX], ["minsky-mcp"]);
    expect(r).toContain(INFRA_INDEX);
    expect(r).toContain(DEPLOY_WAIT);
    expect(r).toContain("BLOCKER");
    expect(r).toContain("not the OUTCOME");
  });
});

// mt#5002 — the reminder NAMES the affected services instead of saying "the
// affected service(s)". Two sessions (2026-09-04, 2026-09-09) read that phrase,
// picked the service by reasoning about which code consumes the changed file,
// ran the check against the wrong one, and concluded the gate was broken.
describe("renderAffectedServicesLine (mt#5002)", () => {
  test("names every service, backticked, and cites the predicate it came from", () => {
    const line = renderAffectedServicesLine(["minsky-mcp", "reviewer"]);
    expect(line).toContain("`minsky-mcp`");
    expect(line).toContain("`reviewer`");
    expect(line).toContain("servicesToVerify");
  });

  // AT3 — an empty set is a finding, not a formatting case. The line must say so
  // and must NOT send the agent hunting for a service by consumption reasoning.
  test("an EMPTY set is stated explicitly, with the anti-pattern named", () => {
    const line = renderAffectedServicesLine([]);
    expect(line).toContain("NONE resolved");
    expect(line).toContain("Do NOT pick a service");
    expect(line).toContain("DEPLOY_SURFACE_SERVICE_MAP");
    // Never an empty backtick pair or a dangling colon — the shape that reads as a bug.
    expect(line).not.toMatch(/:\s*$/);
    expect(line).not.toContain("``");
  });
});

describe("buildDeployVerificationReminder names services (mt#5002)", () => {
  // AT1 — the originating file class: consumed by the cockpit, attributed to minsky-mcp.
  test("AT1: names the attributed service and drops the unqualified 'affected service(s)' hunt", () => {
    const r = buildDeployVerificationReminder([CATALOG_JSON], ["minsky-mcp"]);
    expect(r).toContain("`minsky-mcp`");
    expect(r).not.toContain("for the affected service(s)");
    // The instruction now says which, and says not to substitute a guess.
    expect(r).toContain("EACH service named above");
    expect(r).toContain("do NOT substitute");
  });

  // AT2 — several services, every one named.
  test("AT2: names every service when several are affected", () => {
    const r = buildDeployVerificationReminder(["package.json"], ["minsky-mcp", "reviewer"]);
    expect(r).toContain("`minsky-mcp`");
    expect(r).toContain("`reviewer`");
  });

  // AT3 — carried through from the line renderer into the full reminder, AND
  // (PR #3713 R1 BLOCKING) the empty case must not ALSO instruct running the
  // wait — "no deployment to wait on" beside "run wait-for-latest for EACH
  // service named above" is the contradiction the reviewer caught.
  test("AT3: an empty set is stated explicitly, with NO wait-for-latest instruction", () => {
    const r = buildDeployVerificationReminder([INFRA_INDEX], []);
    expect(r).toContain("NONE resolved");
    expect(r).toContain("no `deployment_wait-for-latest` to run");
    expect(r).not.toContain("for EACH service named above");
    expect(r).not.toContain("confirm it returns SUCCESS");
    expect(r).not.toContain("verify-deploy.ts");
  });

  // The non-empty case keeps the full verification block — pinned so the empty
  // branch cannot quietly become the only branch.
  test("a non-empty set keeps the full wait-for-latest verification block", () => {
    const r = buildDeployVerificationReminder([INFRA_INDEX], ["minsky-mcp"]);
    expect(r).toContain("for EACH service named above");
    expect(r).toContain(DEPLOY_WAIT);
    expect(r).not.toContain("NONE resolved");
  });
});

describe("buildTrayReinstallReminder (mt#2976)", () => {
  test("names the tray files + the install-local.sh reinstall (agent, not operator)", () => {
    const r = buildTrayReinstallReminder([TRAY_FILE]);
    expect(r).toContain(TRAY_FILE);
    expect(r).toContain(INSTALL_LOCAL);
    expect(r).toContain("NOT the operator");
    expect(r).not.toContain(DEPLOY_WAIT);
  });
});

describe("decideDeployReminder (mt#2353)", () => {
  // The available-services list is injected (mt#5002) so these tests need no
  // services/ tree on disk. The default mirrors production's real set at the
  // time of writing; individual tests override it where the point is the list.
  const AVAILABLE = ["cockpit", "minsky-mcp", "minsky-ops", "reviewer", "site"] as const;
  const depsReturning = (
    files: PrFile[],
    available: readonly string[] = AVAILABLE
  ): PostMergeDeps => ({
    repoRoot: ROOT,
    deriveRepo: () => REPO,
    fetchPrFiles: () => ({ files }),
    listAvailableServices: () => available,
  });

  const gitDir = `${ROOT}/.git`;
  const fixtureFs: MergeDetectFs = {
    existsSync: (path) => path === gitDir,
    statSync: (path) => ({ isDirectory: () => path === gitDir, isFile: () => false }),
    readFileSync: () => {
      throw new Error("Fixture has no gitdir indirection");
    },
  };

  test("discovers the checkout's Reviewer config from cockpit-tray", () => {
    const cwd = `${import.meta.dir}/../../cockpit-tray`;
    const input = { ...mergeInput({ pr_url: PR_URL }), cwd };
    const reminder = decideDeployReminder(input, {
      ...depsReturning([f(REVIEWER_SOURCE)]),
      repoRoot: resolveDeployRoot(cwd),
      listAvailableServices: listDeployableServices,
    });

    expect(listDeployableServices(cwd)).not.toContain("reviewer");
    expect(reminder).toContain("`servicesToVerify`: `reviewer`");
  });

  test("resolves the affected service from a workspace subdirectory", () => {
    const input = { ...mergeInput({ pr_url: PR_URL }), cwd: `${ROOT}/cockpit-tray` };
    const config = "services/reviewer/deploy.config.ts";
    const configs = new Set([`${ROOT}/${config}`]);
    const reminder = decideDeployReminder(input, {
      ...depsReturning([f(REVIEWER_SOURCE)]),
      repoRoot: resolveDeployRoot(input.cwd, fixtureFs),
      listAvailableServices: (root) => (configs.has(`${root}/${config}`) ? ["reviewer"] : []),
      localRestartHint: () => ({ restart: "restart the fixture" }),
      servicesThatRestart: (files, root) =>
        root === ROOT ? new Map([["reviewer", files]]) : new Map(),
    });

    expect(reminder).toContain("`servicesToVerify`: `reviewer`");
  });

  test("reports uncertainty without losing the tray reminder for a deleted workspace", () => {
    const input = { ...mergeInput({ pr_url: PR_URL }), cwd: "/deleted/cockpit-tray" };
    const reminder = decideDeployReminder(input, {
      ...depsReturning([f(CATALOG_JSON), f(TRAY_FILE)], []),
      repoRoot: resolveDeployRoot(input.cwd, fixtureFs),
    });

    expect(reminder).toContain("could not determine");
    expect(reminder).not.toContain("NONE resolved");
    expect(reminder).not.toContain("There is no");
    expect(reminder).toContain(INSTALL_LOCAL);
  });

  test("reminds when the merged PR touched a deploy surface", () => {
    const reminder = decideDeployReminder(
      mergeInput({ pr_url: PR_URL }),
      depsReturning([f(INFRA_INDEX), f("scripts/app.ts")])
    );
    expect(reminder).not.toBeNull();
    expect(reminder).toContain(INFRA_INDEX);
  });

  // AT4 (mt#5002) — the reminder's service list is pinned against the REAL
  // predicate's own return for the same inputs, so the text cannot drift from
  // the machinery it quotes. This is the load-bearing test: it is the one that
  // fails if a future edit renders a hand-maintained list, or a different
  // predicate, or forgets a service.
  test("AT4: the named services are exactly findAffectedServices' answer for the same files", () => {
    const files = [f(CATALOG_JSON), f(REVIEWER_SOURCE)];
    const reminder = decideDeployReminder(mergeInput({ pr_url: PR_URL }), depsReturning(files));
    expect(reminder).not.toBeNull();

    const expected = findAffectedServices(
      files.map((x) => x.filename),
      AVAILABLE
    ).services;
    // Positive control on the fixture itself: this input must resolve to more
    // than one service, or the assertion below cannot distinguish "named every
    // service" from "named the first one".
    expect(expected.length).toBeGreaterThan(1);
    for (const svc of expected) expect(reminder).toContain(`\`${svc}\``);
    // And no service OUTSIDE the predicate's answer is named.
    for (const svc of AVAILABLE) {
      if (!expected.includes(svc)) expect(reminder).not.toContain(`\`${svc}\``);
    }
  });

  // AT1 (mt#5002), end to end through decide(): the originating file. Consumed
  // by the cockpit; attributed to minsky-mcp; the reminder must say the latter
  // and must not name the former.
  test("AT1: the generated catalog names minsky-mcp, not the cockpit that consumes it", () => {
    const reminder = decideDeployReminder(
      mergeInput({ pr_url: PR_URL }),
      depsReturning([f(CATALOG_JSON)])
    );
    expect(reminder).toContain("`minsky-mcp`");
    expect(reminder).not.toContain("`cockpit`");
  });

  // AT3 (mt#5002) — when nothing resolves, the reminder says so rather than
  // printing an empty list. Reached by removing every service the file maps to.
  test("AT3: no resolvable service is stated explicitly, not rendered as an empty list", () => {
    const reminder = decideDeployReminder(
      mergeInput({ pr_url: PR_URL }),
      depsReturning([f(CATALOG_JSON)], ["cockpit", "site"])
    );
    expect(reminder).toContain("NONE resolved");
  });

  test("silent when the merged PR touched no deploy surface", () => {
    // scripts/** is outside every deploy workflow's paths: block; root src/**
    // no longer qualifies as a non-surface fixture (mt#4013).
    const reminder = decideDeployReminder(
      mergeInput({ pr_url: PR_URL }),
      depsReturning([f("scripts/app.ts")])
    );
    expect(reminder).toBeNull();
  });

  test("silent for a non-merge tool", () => {
    const input: ToolHookInput = { ...mergeInput({ pr_url: PR_URL }), tool_name: "other" };
    expect(decideDeployReminder(input, depsReturning([f(INFRA_INDEX)]))).toBeNull();
  });

  test("silent when the merge did not succeed", () => {
    const input: ToolHookInput = {
      ...mergeInput({ pr_url: PR_URL }),
      tool_result: { success: false },
    };
    expect(decideDeployReminder(input, depsReturning([f(INFRA_INDEX)]))).toBeNull();
  });

  test("silent when the PR ref cannot be resolved", () => {
    const input = mergeInput({}); // no pr_url, no pr_number
    expect(decideDeployReminder(input, depsReturning([f(INFRA_INDEX)]))).toBeNull();
  });

  test("reminds to reinstall for a cockpit-tray merge — not deployment_wait-for-latest (mt#2976)", () => {
    const reminder = decideDeployReminder(
      mergeInput({ pr_url: PR_URL }),
      depsReturning([f(TRAY_FILE), f("cockpit-tray/README.md")])
    );
    expect(reminder).not.toBeNull();
    expect(reminder).toContain(INSTALL_LOCAL);
    expect(reminder).toContain(TRAY_FILE);
    expect(reminder).not.toContain(DEPLOY_WAIT);
  });

  // AT5 (mt#5002) — the tray section is byte-identical to its standalone builder
  // for a tray-only merge: the service-naming change lives entirely in the
  // Railway section and must not leak a services line into the tray reminder.
  test("AT5: a tray-only merge renders exactly buildTrayReinstallReminder, no services line", () => {
    const reminder = decideDeployReminder(
      mergeInput({ pr_url: PR_URL }),
      depsReturning([f(TRAY_FILE)])
    );
    expect(reminder).toBe(buildTrayReinstallReminder([TRAY_FILE]));
    expect(reminder).not.toContain("Affected service(s)");
  });

  test("emits BOTH reminders for a mixed Railway + tray merge (mt#2976)", () => {
    const reminder = decideDeployReminder(
      mergeInput({ pr_url: PR_URL }),
      depsReturning([f(INFRA_INDEX), f(TRAY_FILE)])
    );
    expect(reminder).toContain(DEPLOY_WAIT);
    expect(reminder).toContain(INSTALL_LOCAL);
  });

  test("cockpit-web change: Railway reminder (bundled into minsky-mcp, mt#4013) but NO tray reinstall (mt#2976)", () => {
    // mt#2976's concern stands — a web change must not demand a tray
    // reinstall — but src/cockpit/** is bundled into the minsky-mcp image
    // (mt#4013), so the Railway deploy reminder now legitimately fires.
    const reminder = decideDeployReminder(
      mergeInput({ pr_url: PR_URL }),
      depsReturning([f("src/cockpit/web/App.tsx")])
    );
    expect(reminder).not.toBeNull();
    expect(reminder).toContain(DEPLOY_WAIT);
    expect(reminder).not.toContain(INSTALL_LOCAL);
  });

  test("suppressRailway drops the Railway reminder but KEEPS the tray reminder (mt#2976 review)", () => {
    const reminder = decideDeployReminder(
      mergeInput({ pr_url: PR_URL }),
      depsReturning([f(INFRA_INDEX), f(TRAY_FILE)]),
      true
    );
    expect(reminder).not.toBeNull();
    expect(reminder).toContain(INSTALL_LOCAL);
    expect(reminder).not.toContain(DEPLOY_WAIT);
  });

  test("suppressRailway on a Railway-only merge is silent (mt#2976 review)", () => {
    const reminder = decideDeployReminder(
      mergeInput({ pr_url: PR_URL }),
      depsReturning([f(INFRA_INDEX)]),
      true
    );
    expect(reminder).toBeNull();
  });
});

describe("platform-aware reminder (mt#5327 review)", () => {
  const REVIEWER_SRC = "services/reviewer/src/server.ts";
  const RESTART =
    "update the checkout that holds `services/reviewer`, then restart with `bun scripts/local-start.ts`";
  const HINT: LocalTargetHint = { restart: RESTART };
  const ASK_FIRST = "do not restart or deploy it without asking.";
  /** The heading of the wording for services that restart on their own. */
  const SELF_HEADING = "restart themselves";
  const SELF_RESTARTING: LocalTargetHint = {
    restart: RESTART,
    selfRestart: {
      how: "it checks the checkout once a minute and exits when idle; the tray respawns it",
      expectWithinSeconds: 120,
      overdueMinutes: 10,
      forceCommand: "the tray menu's Reviewer daemon → Restart",
    },
  };

  test("the primary instruction requires the merge bound and the merge commit", () => {
    const r = buildDeployVerificationReminder([INFRA_INDEX], ["minsky-mcp"]);
    expect(r).toContain("`notBefore: <merge time>`");
    expect(r).toContain("`expectCommitSha: <merge commit>`");
    expect(r).toContain("buildIdentity: confirmed");
  });

  test("a local service gets the no-auto-deploy wording and its restart command", () => {
    const r = buildDeployVerificationReminder([REVIEWER_SRC], ["reviewer"], { reviewer: HINT });
    expect(r).toContain("Local target(s): `reviewer`");
    expect(r).toContain("NOTHING deploys them on");
    expect(r).toContain(RESTART);
    expect(r).toContain(ASK_FIRST);
    expect(r).not.toContain(SELF_HEADING);
  });

  test("a self-restarting local service is told to update the checkout and re-check, not to ask", () => {
    const r = buildDeployVerificationReminder([REVIEWER_SRC], ["reviewer"], {
      reviewer: SELF_RESTARTING,
    });
    expect(r).toContain("Local target(s) that restart themselves: `reviewer`.");
    expect(r).toContain("Do NOT ask the operator to restart");
    expect(r).toContain("run the wait again");
    expect(r).toContain(
      "`reviewer`: it checks the checkout once a minute and exits when idle; the tray respawns it; " +
        "expect it within about 120 seconds of the checkout update"
    );
    expect(r).toContain(
      "`reviewer`: after 10 minutes; `the tray menu's Reviewer daemon → Restart` forces a restart"
    );
    // A restart that never comes has a stated meaning and a stated next move.
    expect(r).toContain("it is named here because it loads a changed file, so its");
    expect(r).toContain("Only then force it, with the command below if it is one you can run;");
    // The wording this replaces must be gone for such a service: it is what
    // sessions passed on to the operator as a question.
    expect(r).not.toContain(ASK_FIRST);
    expect(r).not.toContain(RESTART);
  });

  test("a merge touching both kinds of local service words each its own way", () => {
    const r = buildDeployVerificationReminder([REVIEWER_SRC], ["minsky-mcp", "reviewer"], {
      "minsky-mcp": SELF_RESTARTING,
      reviewer: HINT,
    });
    expect(r).toContain("Local target(s) that restart themselves: `minsky-mcp`.");
    expect(r).toContain("**Local target(s): `reviewer`.**");
    expect(r).toContain(`  - \`reviewer\`: ${RESTART}`);
    expect(r.indexOf(SELF_HEADING)).toBeLessThan(r.indexOf(ASK_FIRST));
  });

  test("a Railway service gets no local wording", () => {
    const r = buildDeployVerificationReminder([INFRA_INDEX], ["minsky-mcp"], { reviewer: HINT });
    expect(r).not.toContain("Local target(s)");
  });

  test("decideDeployReminder threads the local hint for an affected local service", () => {
    const reminder = decideDeployReminder(mergeInput({ pr_url: PR_URL }), {
      repoRoot: ROOT,
      deriveRepo: () => REPO,
      fetchPrFiles: () => ({ files: [f(REVIEWER_SRC)] }),
      listAvailableServices: () => ["minsky-mcp", "reviewer"],
      localRestartHint: (svc) => (svc === "reviewer" ? HINT : undefined),
      servicesThatRestart: () => new Map([["reviewer", [REVIEWER_SRC]]]),
    });
    expect(reminder).toContain("Local target(s): `reviewer`");
    expect(reminder).toContain(RESTART);
  });

  test("decideDeployReminder threads a self-restart declaration through", () => {
    const reminder = decideDeployReminder(mergeInput({ pr_url: PR_URL }), {
      repoRoot: ROOT,
      deriveRepo: () => REPO,
      fetchPrFiles: () => ({ files: [f(REVIEWER_SRC)] }),
      listAvailableServices: () => ["minsky-mcp", "reviewer"],
      localRestartHint: (svc) => (svc === "reviewer" ? SELF_RESTARTING : undefined),
      servicesThatRestart: () => new Map([["reviewer", [REVIEWER_SRC]]]),
    });
    expect(reminder).toContain("Local target(s) that restart themselves: `reviewer`.");
    expect(reminder).not.toContain(ASK_FIRST);
  });

  describe("a local service is named only when it will restart", () => {
    const LOCAL = ["cockpit", "minsky-mcp", "minsky-ops", "reviewer"];
    const OPS_FILE = "src/commands/ops/loop-host.ts";
    const remind = (files: PrFile[], restarts: Record<string, string[]>) => {
      const asked: Array<readonly string[]> = [];
      const reminder = decideDeployReminder(mergeInput({ pr_url: PR_URL }), {
        repoRoot: ROOT,
        deriveRepo: () => REPO,
        fetchPrFiles: () => ({ files }),
        listAvailableServices: () => LOCAL,
        localRestartHint: () => SELF_RESTARTING,
        servicesThatRestart: (changed) => {
          asked.push(changed);
          return new Map(Object.entries(restarts));
        },
      });
      return { reminder, asked };
    };

    test("silent when no service loads the changed files", () => {
      expect(remind([f("services/reviewer/src/server.test.ts")], {}).reminder).toBeNull();
      expect(remind([f(INFRA_INDEX)], {}).reminder).toBeNull();
    });

    test("names the one that loads them, and not the one the deploy surface lists beside it", () => {
      const domainFile = "packages/domain/src/setup/hook-provisioning.ts";
      const { reminder } = remind([f(domainFile)], { "minsky-mcp": [domainFile] });
      expect(reminder).toContain("`servicesToVerify`: `minsky-mcp`\n");
    });

    test("names the ops daemon for a change only it loads", () => {
      const { reminder } = remind([f(OPS_FILE)], { "minsky-ops": [OPS_FILE] });
      expect(reminder).toContain("`servicesToVerify`: `minsky-ops`\n");
    });

    test("asks about both names of a moved file", () => {
      const moved: PrFile = {
        ...f("src/new.ts"),
        status: "renamed",
        previous_filename: "src/old.ts",
      };
      expect(remind([moved], {}).asked).toEqual([["src/new.ts", "src/old.ts"]]);
    });

    test("still says so when the deploy surface attributes a file to no service", () => {
      const reminder = decideDeployReminder(mergeInput({ pr_url: PR_URL }), {
        repoRoot: ROOT,
        deriveRepo: () => REPO,
        fetchPrFiles: () => ({ files: [f(CATALOG_JSON)] }),
        listAvailableServices: () => ["cockpit"],
        localRestartHint: () => SELF_RESTARTING,
      });
      expect(reminder).toContain("NONE resolved");
    });
  });
});

/** The command that brings a new Reviewer version into the cluster. */
const CLUSTER_DEPLOY = "deploy.ts --service reviewer";

test("loadLocalRestartHints reads this repository's reviewer as a local target (mt#5327)", async () => {
  const hints = await loadLocalRestartHints(`${import.meta.dir}/../..`);
  expect(hints["reviewer"]?.restart).toContain(CLUSTER_DEPLOY);
  // minsky-mcp is the local daemon too (mt#5336), restarted with its own command.
  expect(hints["minsky-mcp"]?.restart).toContain("minsky mcp restart --execute");
});

test("minsky-mcp and minsky-ops declare that they restart themselves", async () => {
  const hints = await loadLocalRestartHints(`${import.meta.dir}/../..`);
  for (const service of ["minsky-mcp", "minsky-ops"]) {
    const self = hints[service]?.selfRestart;
    expect(self?.how.length).toBeGreaterThan(0);
    expect(self?.expectWithinSeconds).toBe(120);
    expect(self?.overdueMinutes).toBe(10);
  }
  // The Mac's Ops restarts itself; the one in the cluster comes in like the Reviewer.
  // `how` stays a clause about this process: the timing is appended to it.
  expect(hints["minsky-ops"]?.selfRestart?.how).not.toContain("cluster");
  expect(hints["minsky-mcp"]?.selfRestart?.forceCommand).toBe("minsky mcp restart --execute");
});

test("the post-merge hint for a Reviewer file says how a new version gets in (mt#6137)", async () => {
  const hints = await loadLocalRestartHints(`${import.meta.dir}/../..`);
  const reminder = buildDeployVerificationReminder(
    ["services/reviewer/src/server.ts"],
    ["reviewer"],
    hints
  );
  expect(reminder).toContain("does not arrive by itself");
  expect(reminder).toContain(CLUSTER_DEPLOY);
  expect(reminder).toContain("Local production");
  expect(reminder).toContain("mt#6013");
  expect(reminder).not.toContain("restarts itself");
  expect(reminder).not.toContain("that restart");
  expect(reminder).not.toContain("ask before restarting");
  expect(reminder).not.toMatch(/tray|Reviewer daemon/i);
});

test("the hint names the cluster's Ops on a line of its own, after the Mac's timing", async () => {
  const hints = await loadLocalRestartHints(`${import.meta.dir}/../..`);
  const lines = buildDeployVerificationReminder(
    ["src/commands/ops/loop-host.ts"],
    ["minsky-ops"],
    hints
  ).split("\n");
  const own = lines.find((line) => line.includes("deploy.ts --service ops"));
  expect(own).toBeDefined();
  expect(own).not.toContain("expect it within");
});

test("a change to the Reviewer's image alone still names the reviewer", async () => {
  const hints = await loadLocalRestartHints(`${import.meta.dir}/../..`);
  const image: PrFile = { filename: "services/reviewer/Dockerfile", status: "modified" } as PrFile;
  const reminder = decideDeployReminder(mergeInput({ pr_url: PR_URL }), {
    repoRoot: ROOT,
    deriveRepo: () => REPO,
    fetchPrFiles: () => ({ files: [image] }),
    listAvailableServices: () => ["minsky-mcp", "reviewer"],
    localRestartHint: (service) => hints[service],
    // No process on this machine loads a Dockerfile.
    servicesThatRestart: () => new Map(),
  });
  expect(reminder).toContain(CLUSTER_DEPLOY);
  expect(reminder).not.toContain("update the checkout that holds `deploy");
});
