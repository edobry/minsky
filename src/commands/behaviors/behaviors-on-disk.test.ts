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
  allPartsFound,
  behaviorExportFiles,
  loadBehaviors,
  resolveBehavior,
  structuralProblems,
  type Behavior,
} from "@minsky/domain/rules/behaviors";
import { getEnforcement } from "@minsky/domain/rules/enforcement-mapping";
import { RULE_BUNDLES, type RuleBundle } from "@minsky/domain/rules/rule-bundles";
import { scanCommandIds } from "../../utils/test-utils/command-source-scan";
import { projectFiles } from "./project-files";
import { renderList, renderStatus } from "./render";
import { behaviorsReport } from "./report";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const HOOK_BEHAVIOR = "edit-canonical-source";
const LIST = "list";
const STATUS = "status";
const repo = projectFiles(REPO_ROOT);
const behaviors = loadBehaviors(repo);
const bundles: readonly RuleBundle[] = RULE_BUNDLES;

function behaviorNamed(name: string): Behavior {
  const behavior = behaviors.find((candidate) => candidate.name === name);
  if (!behavior) throw new Error(`no behavior file for "${name}" under ${BEHAVIORS_SOURCE_DIR}`);
  return behavior;
}

const stem = (file: string) => basename(file).replace(/\.[a-z]+$/, "");

describe("the behavior files of this repository", () => {
  test("are the three units that rule-bundles.ts defines", () => {
    expect(behaviors.map((behavior) => behavior.name).sort()).toEqual(
      bundles.map((bundle) => bundle.id).sort()
    );
  });

  for (const bundle of bundles) {
    describe(bundle.id, () => {
      const behavior = behaviorNamed(bundle.id);
      const status = resolveBehavior(behavior, repo);

      test("each rule file exists and holds the quoted sentence exactly once", () => {
        expect(status.guidance.filter((part) => !part.found)).toEqual([]);
        expect(behavior.guidance.some((pointer) => pointer.kind === "rule")).toBe(true);
      });

      test("each check file exists", () => {
        expect(status.checks.filter((part) => !part.found)).toEqual([]);
        expect(behavior.checks.length).toBeGreaterThan(0);
      });

      test("each test file exists and names a check of this behavior", () => {
        expect(status.tests.filter((part) => !part.found)).toEqual([]);
        expect(behavior.tests.length).toBeGreaterThan(0);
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
          const [mechanism] = getEnforcement(check.entry)?.mechanisms ?? [];
          const listed =
            mechanism?.type === "eslint"
              ? { kind: "eslint", file: `${mechanism.eslintRuleId.replace("custom/", "")}.js` }
              : { kind: "claude-hook", file: basename(mechanism?.configPath ?? "") };
          expect({ entry: check.entry, ...listed }).toEqual({
            entry: check.entry,
            kind: check.kind,
            file: basename(check.file),
          });
        }
      });

      test("carries what today's unit carries: rules, skill, checks and file kinds", () => {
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

      test("says in one coverage line that its check covers less than its sentence", () => {
        expect(behavior.coverage).toMatch(/^partial: .+ does not see .+/);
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
    expect(exported.listFolders(BEHAVIORS_EXPORT_DIR).sort()).toEqual(
      bundles.map((bundle) => bundle.id).sort()
    );
    for (const bundle of bundles) {
      const problems = structuralProblems(exported, `${BEHAVIORS_EXPORT_DIR}/${bundle.id}`);
      expect({ behavior: bundle.id, problems }).toEqual({ behavior: bundle.id, problems: [] });
    }
    expect(loadBehaviors(exported, BEHAVIORS_EXPORT_DIR)).toHaveLength(bundles.length);
  });

  test("is the source text unchanged, and the source fails only the folder check", () => {
    const exported = projectFiles(root);
    for (const bundle of bundles) {
      const file = `${bundle.id}/${BEHAVIOR_FILE_NAME}`;
      expect(exported.read(`${BEHAVIORS_EXPORT_DIR}/${file}`)).toBe(
        repo.read(`${BEHAVIORS_SOURCE_DIR}/${file}`)
      );
      expect(structuralProblems(repo, `${BEHAVIORS_SOURCE_DIR}/${bundle.id}`)).toEqual([
        "location",
      ]);
    }
  });
});

describe("the behaviors command", () => {
  const statuses = behaviors.map((behavior) => resolveBehavior(behavior, repo));

  test("status prints three behaviors with all three parts found", () => {
    const text = renderStatus(statuses);
    for (const bundle of bundles) {
      expect(text).toContain(`${bundle.id}: guidance found, check found, tests found`);
    }
    expect(statuses.every(allPartsFound)).toBe(true);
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
    const [first] = statuses;
    if (!first) throw new Error("no behavior loaded");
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
