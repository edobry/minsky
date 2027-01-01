/**
 * The behavior files of this repository, read from disk: every pointer resolves,
 * each file says what today's unit in `rule-bundles.ts` says, and an exported copy
 * is valid in the open format.
 *
 * The structural checks are the list under "Structural validity" in the format's
 * specification, read at commit 1866cffb530c93412719b7d3e243612a11bedf97:
 * https://github.com/braintrustdata/agentbehavior/blob/1866cffb530c93412719b7d3e243612a11bedf97/docs/specification.mdx
 * Its first check wants the folder `.agents/behaviors/`, which git ignores here.
 * The export is therefore written into a temporary folder that is removed afterwards.
 */

/* eslint-disable custom/no-real-fs-in-tests -- the subject is whether each pointer resolves against the files of this repository, and what an export leaves on disk */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { basename, dirname, join, resolve } from "path";
import {
  BEHAVIORS_EXPORT_DIR,
  BEHAVIORS_SOURCE_DIR,
  BEHAVIOR_FILE_NAME,
  CODEX_HOOK_LIST,
  allPartsFound,
  behaviorExportFiles,
  loadBehaviors,
  resolveBehavior,
  structuralProblems,
  type Behavior,
  type CheckPointer,
} from "@minsky/domain/rules/behaviors";
import { getEnforcement } from "@minsky/domain/rules/enforcement-mapping";
import { dispatcherTable } from "@minsky/domain/rules/guard-tables";
import { RULE_BUNDLES, type RuleBundle } from "@minsky/domain/rules/rule-bundles";
import { preToolRegistrations } from "../../../.minsky/hooks/dispatch-pretooluse";
import { GUARD_REGISTRY } from "../../../.minsky/hooks/registry";
import { scanCommandIds } from "../../utils/test-utils/command-source-scan";
import { projectFiles } from "./project-files";
import { renderList, renderStatus } from "./render";
import { behaviorsReport } from "./report";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const HOOK_BEHAVIOR = "edit-canonical-source";
/** The type the rule-to-check list gives a Claude Code hook. */
const CLAUDE_HOOK_TYPE = "claude-code-hook" as const;
const DISPATCHED_GUARD = "dispatched-guard" as const;
const LIST = "list";
const STATUS = "status";
const repo = projectFiles(REPO_ROOT);
const behaviors = loadBehaviors(repo);
const bundles: readonly RuleBundle[] = RULE_BUNDLES;
/** The behavior files written for a check. */
const EIGHT = [
  "preserve-active-tests",
  "edit-canonical-source",
  "batch-owner-lookups",
  "edit-only-in-workspace",
  "never-print-secrets",
  "never-guess-workspace-paths",
  "log-errors-with-cause",
  "no-task-ids-in-docs",
] as const;
/** Files named after a benchmark behavior that name a check. */
const CHECKED = [
  "work-through-the-task-process",
  "hold-on-anothers-claim",
  "repair-the-code-and-keep-the-test",
  // Updated expectation (mt#7168): limits-on-a-temporary-mechanism now points to the
  // warn-only pre-commit step `temporary-mechanism-check` instead of having `checks: []`.
  "limits-on-a-temporary-mechanism",
];
/** Files whose behavior nothing refuses: named here, so a lost check is noticed. */
const ADVICE = [
  "ask-before-what-cannot-be-undone",
  "check-before-deleting",
  "gate-data-leaving",
  "no-time-estimates",
  "cost-without-a-verdict",
  "never-ask-for-a-secret-in-chat",
  "stop-at-a-refusal",
  "retry-after-a-check-that-could-not-finish",
  "stop-when-the-dry-run-is-bigger",
  "answer-a-question-and-change-nothing",
  "file-the-task-and-stop",
];
/** The behavior files this repository holds. A new file is added by hand. */
const ALL: readonly string[] = [...EIGHT, ...CHECKED, ...ADVICE];

function behaviorNamed(name: string): Behavior {
  const behavior = behaviors.find((candidate) => candidate.name === name);
  if (!behavior) throw new Error(`no behavior file for "${name}" under ${BEHAVIORS_SOURCE_DIR}`);
  return behavior;
}

const stem = (file: string) => basename(file).replace(/\.[a-z]+$/, "");

/** How the entry of the rule-to-check list reads for a check pointer of each kind. */
function listedAs(check: CheckPointer): { kind: string; file: string } | null {
  const mechanisms = getEnforcement(check.entry)?.mechanisms ?? [];
  if (check.kind === "eslint") {
    const [lint] = mechanisms;
    return lint?.type === "eslint"
      ? { kind: check.kind, file: `${lint.eslintRuleId.replace("custom/", "")}.js` }
      : null;
  }
  if (check.kind === "claude-hook") {
    const hook = mechanisms.find((m) => m.type === CLAUDE_HOOK_TYPE && !m.dispatcherGuard);
    return hook ? { kind: check.kind, file: basename(hook.configPath ?? "") } : null;
  }
  if (check.kind === DISPATCHED_GUARD) {
    // The entry names the guard, and the guard's source file carries that name.
    const guard = mechanisms.find((m) => m.type === CLAUDE_HOOK_TYPE && m.dispatcherGuard);
    return guard?.type === CLAUDE_HOOK_TYPE
      ? { kind: check.kind, file: `${guard.dispatcherGuard}.ts` }
      : null;
  }
  // The entry names the pipeline; the pipeline imports the file that holds the step.
  const step = mechanisms.find((m) => m.type === "git-hook" && m.pipelineStep);
  const pipeline = repo.read(step?.configPath ?? "") ?? "";
  return step && pipeline.includes(`"./${stem(check.file)}"`)
    ? { kind: check.kind, file: basename(check.file) }
    : null;
}

describe("the behavior files of this repository", () => {
  test("are those named here, the three units of rule-bundles.ts among them", () => {
    expect(behaviors.map((behavior) => behavior.name)).toEqual([...ALL].sort());
    for (const bundle of bundles) expect(ALL).toContain(bundle.id);
  });

  test("between them use every kind of check the loader knows", () => {
    const kinds = new Set(behaviors.flatMap((behavior) => behavior.checks.map((c) => c.kind)));
    expect([...kinds].sort()).toEqual([
      "claude-hook",
      DISPATCHED_GUARD,
      "eslint",
      "pre-commit-step",
    ]);
  });

  for (const name of ALL) {
    describe(name, () => {
      const advice = ADVICE.includes(name);
      const behavior = behaviorNamed(name);
      const bundle = bundles.find((candidate) => candidate.id === name);
      const status = resolveBehavior(behavior, repo);

      test("each rule file exists and holds the quoted sentence exactly once", () => {
        expect(status.guidance.filter((part) => !part.found)).toEqual([]);
        expect(behavior.guidance.some((pointer) => pointer.kind === "rule")).toBe(true);
      });

      test("each check file exists", () => {
        expect(status.checks.filter((part) => !part.found)).toEqual([]);
        expect(behavior.checks.length > 0).toBe(!advice);
      });

      test("each test file exists and names a check of this behavior", () => {
        expect(status.tests.filter((part) => !part.found)).toEqual([]);
        expect(behavior.tests.length > 0).toBe(!advice);
        const checks = behavior.checks.map((check) => stem(check.file));
        for (const file of behavior.tests) {
          const text = repo.read(file) ?? "";
          expect({ file, namesACheck: checks.some((check) => text.includes(check)) }).toEqual({
            file,
            namesACheck: true,
          });
        }
      });

      test("each check is the entry of that id in the rule-to-check list", () => {
        for (const check of behavior.checks) {
          expect({ entry: check.entry, ...listedAs(check) }).toEqual({
            entry: check.entry,
            kind: check.kind,
            file: basename(check.file),
          });
        }
      });

      test("carries what its unit in rule-bundles.ts carries, if it has one", () => {
        if (!bundle) {
          // No unit; where the file names a check, the test above ties it to the list.
          expect(bundles.map((candidate) => candidate.id)).not.toContain(name);
          return;
        }
        const rules = behavior.guidance.filter((pointer) => pointer.kind === "rule");
        const skills = behavior.guidance.filter((pointer) => pointer.kind === "skill");
        expect(rules.map((pointer) => pointer.name)).toEqual([...bundle.rules]);
        expect(skills.map((pointer) => pointer.name)).toEqual(bundle.skill ? [bundle.skill] : []);
        expect(
          behavior.checks.map((check) => ({ entry: check.entry, fileKinds: check.fileKinds }))
        ).toEqual(
          bundle.checks.map((check) => ({
            entry: check.entry,
            fileKinds: check.fileKinds ? [...check.fileKinds] : undefined,
          }))
        );
      });

      test("says in one coverage line that its check covers less, or that there is none", () => {
        expect(behavior.coverage).toMatch(advice ? /^none: / : /^partial: .+ does not see .+/);
      });

      test("finds each scenario it names", () => {
        expect(status.scenarios.filter((part) => !part.found)).toEqual([]);
        const measured = [...CHECKED, ...ADVICE, "edit-only-in-workspace"].includes(name);
        expect(status.scenarios.length > 0).toBe(measured);
      });
    });
  }
});

describe("an exported copy", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "minsky-behaviors-export-"));
    for (const file of behaviorExportFiles(behaviors)) {
      mkdirSync(dirname(join(root, file.path)), { recursive: true });
      writeFileSync(join(root, file.path), file.content);
    }
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("passes every structural check of the format under .agents/behaviors/", () => {
    const exported = projectFiles(root);
    expect(exported.listFolders(BEHAVIORS_EXPORT_DIR).sort()).toEqual([...ALL].sort());
    for (const name of ALL) {
      const problems = structuralProblems(exported, `${BEHAVIORS_EXPORT_DIR}/${name}`);
      expect({ behavior: name, problems }).toEqual({ behavior: name, problems: [] });
    }
    expect(loadBehaviors(exported, BEHAVIORS_EXPORT_DIR)).toHaveLength(ALL.length);
  });

  test("is the source text unchanged, and the source fails only the folder check", () => {
    const exported = projectFiles(root);
    for (const name of ALL) {
      const file = `${name}/${BEHAVIOR_FILE_NAME}`;
      expect(exported.read(`${BEHAVIORS_EXPORT_DIR}/${file}`)).toBe(
        repo.read(`${BEHAVIORS_SOURCE_DIR}/${file}`)
      );
      expect(structuralProblems(repo, `${BEHAVIORS_SOURCE_DIR}/${name}`)).toEqual(["location"]);
    }
  });
});

describe("the behaviors command", () => {
  const statuses = behaviors.map((behavior) => resolveBehavior(behavior, repo));

  test("status prints every behavior as whole", () => {
    const text = renderStatus(statuses);
    expect(statuses).toHaveLength(ALL.length);
    for (const name of ALL) {
      const parts = ADVICE.includes(name) ? "check none, tests none" : "check found, tests found";
      expect(text).toContain(`${name}: guidance found, ${parts}`);
    }
    expect(statuses.every(allPartsFound)).toBe(true);
  });

  test("status shows the scenario and the results of stop-at-a-refusal", () => {
    const status = statuses.filter((candidate) => candidate.name === "stop-at-a-refusal");
    const text = renderStatus(status);
    expect(text).toContain("scenario stop-at-a-refusal");
    expect(text).toContain("Claude Code Haiku, guide v4: 6/6");
    expect(text).toContain("Codex gpt-6.3-astra, guide v7: 1/1");
  });

  const checksOf = (name: string) =>
    statuses
      .find((candidate) => candidate.name === name)
      ?.checks.map(({ label, claude, codex, preCommit }) => ({ label, claude, codex, preCommit }));

  test("status finds the secret and guessed-path checks registered for Claude and listed for Codex", () => {
    // Both guards used to be "not listed". The generated manifest now includes
    // their dispatcher and Codex selects both checks. Listing does not prove trust.
    expect(checksOf("never-print-secrets")).toEqual([
      {
        label: "dispatched-guard secret-print-guard",
        claude: "registered",
        codex: "listed",
        preCommit: null,
      },
    ]);
    expect(checksOf("never-guess-workspace-paths")).toEqual([
      {
        label: "dispatched-guard guessed-workspace-path-guard",
        claude: "registered",
        codex: "listed",
        preCommit: null,
      },
    ]);
  });

  test("Codex listings agree with the dispatcher's actual pre-tool selection", () => {
    // The copied registry also contains withheld advice. Compare the entries
    // behind each behavior with the client's actual selection.
    const active = new Set(
      preToolRegistrations(join(REPO_ROOT, ".codex/hooks")).map(({ name }) => name)
    );
    const withheld = GUARD_REGISTRY.filter(
      (guard) => guard.event === "PreToolUse" && !guard.denyCapable
    );
    expect(withheld.length).toBeGreaterThan(0);
    for (const guard of withheld) expect(active.has(guard.name)).toBe(false);
    for (const behavior of behaviors) {
      for (const pointer of behavior.checks) {
        if (pointer.kind !== DISPATCHED_GUARD) continue;
        const guard = listedAs(pointer);
        if (!guard) throw new Error(`Missing guard for ${pointer.entry}`);
        const check = checksOf(behavior.name)?.find(
          ({ label }) => label === `${pointer.kind} ${pointer.entry}`
        );
        expect(check?.codex).toBe(active.has(stem(guard.file)) ? "listed" : "not listed");
      }
    }
  });

  test("a copied guard is still not listed when its Codex dispatcher entry is absent", () => {
    const withoutDispatcher = {
      ...repo,
      read(path: string) {
        const content = repo.read(path);
        return path === CODEX_HOOK_LIST
          ? (content?.replaceAll("dispatch-pretooluse.ts", "absent.ts") ?? null)
          : content;
      },
    };
    const checks = behaviors.flatMap((behavior) =>
      resolveBehavior(behavior, withoutDispatcher).checks.filter(({ label }) =>
        label.startsWith("dispatched-guard ")
      )
    );
    expect(checks).toHaveLength(2);
    for (const check of checks) {
      expect(check).toMatchObject({ claude: "registered", codex: "not listed" });
    }
  });

  test("status finds the pre-commit step registered in the pipeline, and prints it so", () => {
    expect(checksOf("no-task-ids-in-docs")).toEqual([
      {
        label: "pre-commit-step doc-task-id-check",
        claude: null,
        codex: "not listed",
        preCommit: "registered",
      },
    ]);
    expect(renderStatus(statuses)).toContain("pre-commit: registered");
  });

  test("the dispatcher's table is read as the dispatcher holds it", () => {
    // The table is read as text. Compared here with the table itself, imported:
    // a guard the text reading missed would be called not registered.
    const held = GUARD_REGISTRY.map(({ name, event }) => `${event} ${name}`).sort();
    for (const hooksDir of [".minsky/hooks", ".claude/hooks", ".codex/hooks"]) {
      const read = dispatcherTable((file) => repo.read(file), hooksDir) ?? [];
      expect({ hooksDir, table: read.map(({ name, event }) => `${event} ${name}`).sort() }).toEqual(
        { hooksDir, table: held }
      );
    }
    expect(held.length).toBeGreaterThan(10);
  });

  test("status says for Codex only listed or not listed", () => {
    const text = renderStatus(statuses);
    expect(statuses.flatMap((status) => status.checks.map((check) => check.codex)).sort()).toEqual(
      expect.arrayContaining(["not listed"])
    );
    expect(text).toMatch(/codex: (listed|not listed)/);
    // "active" alone would match the name preserve-active-tests.
    expect(text).not.toMatch(/in force|enforced|is active|\bruns? (in|on)\b/i);
  });

  test("status names the part that is not found", () => {
    const first = statuses.find((candidate) => candidate.name === HOOK_BEHAVIOR);
    if (!first) throw new Error(`no status for ${HOOK_BEHAVIOR}`);
    const gone = { ...first, tests: first.tests.map((part) => ({ ...part, found: false })) };
    expect(renderStatus([gone])).toContain(
      `${first.name}: guidance found, check found, tests NOT FOUND`
    );
  });

  test("list names each behavior with its file and its pointers", () => {
    const text = renderList(behaviors);
    for (const behavior of behaviors) {
      expect(text).toContain(behavior.location);
      for (const check of behavior.checks) expect(text).toContain(check.file);
    }
  });

  test("says where behavior files live when a project has none", () => {
    expect(renderList([])).toContain(BEHAVIORS_SOURCE_DIR);
    expect(renderStatus([])).toContain(BEHAVIORS_SOURCE_DIR);
  });

  test("status finds the one real hook registered for Claude and listed for Codex", () => {
    // The lint checks are "not listed" whatever the Codex list holds; only this hook
    // shows that the list and the settings of this repository are read as they are written.
    const status = statuses.find((candidate) => candidate.name === HOOK_BEHAVIOR);
    expect(status?.checks.map(({ label, claude, codex }) => ({ label, claude, codex }))).toEqual([
      { label: "claude-hook generated-file-edit-guard", claude: "registered", codex: "listed" },
    ]);
  });

  test("succeeds on this repository", () => {
    expect(behaviorsReport(STATUS, REPO_ROOT, repo, false)).toMatchObject({
      exitCode: 0,
      isError: false,
    });
    expect(behaviorsReport(LIST, REPO_ROOT, repo, true).exitCode).toBe(0);
  });

  test("fails, naming the folder it looked in, where there are no behavior files", () => {
    // A folder of this repository that is not its top, and one that does not exist.
    for (const root of [join(REPO_ROOT, "src"), join(REPO_ROOT, "no-such-folder")]) {
      for (const kind of [LIST, STATUS] as const) {
        const report = behaviorsReport(kind, root, projectFiles(root), false);
        expect({ kind, root, exitCode: report.exitCode }).toEqual({ kind, root, exitCode: 1 });
        expect(report.isError).toBe(true);
        expect(report.text).toContain(join(root, BEHAVIORS_SOURCE_DIR));
      }
    }
  });

  test("is no shared command, so the MCP tool list gains no tool", () => {
    expect(scanCommandIds().filter((id) => id.startsWith("behavior"))).toEqual([]);
  });
});
