/**
 * Invariants of the CI jobs that run several checks each (mt#5781).
 *
 * Five bundle checks share one install and one build. Folding them moved two guarantees from
 * GitHub's job list into this repository's YAML, where an edit can lose them without any job
 * turning red: that a required name still exists as a job, and that no check is skipped or hidden.
 *
 * What these tests CANNOT show is that a check fails on a real fault. That was demonstrated on a
 * branch with injected faults; the runs are linked from the PR.
 */

import { describe, test, expect } from "bun:test";
// eslint-disable-next-line custom/no-real-fs-in-tests -- the committed workflow files ARE the thing under test; same exemption shape as deploy-surface-workflow-drift.test.ts
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { BUNDLE_BOOT_SMOKE_CHECK_NAME } from "../../.minsky/hooks/require-review-before-merge";
import { buildDesiredConfig } from "../../scripts/set-branch-protection";

const WORKFLOWS = join(import.meta.dir, "..", "..", ".github", "workflows");
const GITHUB_ACTIONS_APP = 15368;
const NOT_CANCELLED = "!cancelled()";

interface Step {
  id?: string;
  name?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
}
interface Job {
  name?: string;
  if?: string;
  needs?: string | string[];
  steps?: Step[];
}

function jobsOf(file: string): Record<string, Job> {
  // eslint-disable-next-line custom/no-real-fs-in-tests -- see the import above
  const doc = parseYaml(readFileSync(join(WORKFLOWS, file), "utf8") as string) as {
    jobs: Record<string, Job>;
  };
  return doc.jobs;
}

function jobNamed(file: string, name: string): Job {
  const job = Object.entries(jobsOf(file)).find(([id, j]) => (j.name ?? id) === name)?.[1];
  if (job === undefined) throw new Error(`${file} has no job named "${name}"`);
  return job;
}

function stepsNamed(job: Job, prefix: string): Step[] {
  return (job.steps ?? []).filter((s) => s.name?.startsWith(prefix));
}

/**
 * Runs a workflow step's own script the way GitHub does, with only the given environment added.
 * The output is what the step printed, followed by what it wrote to the job summary.
 */
function runScript(script: string | undefined, env: Record<string, string>) {
  if (script === undefined) throw new Error("the step has no script to run");
  const wrapper = `
    summary=$(mktemp)
    GITHUB_STEP_SUMMARY="$summary" bash -e -c "$STEP_SCRIPT"
    code=$?
    cat "$summary"
    rm -f "$summary"
    exit $code`;
  const result = Bun.spawnSync(["bash", "-c", wrapper], {
    env: { PATH: process.env.PATH ?? "", STEP_SCRIPT: script, ...env },
    timeout: 10_000,
  });
  return { exitCode: result.exitCode, output: result.stdout.toString() };
}

const BUNDLE = "bundle-boot-smoke.yml";
const MIGRATE_CHECK = "cold-start-migrate";
const BUNDLE_CHECKS = [
  BUNDLE_BOOT_SMOKE_CHECK_NAME,
  "cold-start-hooks",
  "cold-start-cockpit-web",
  MIGRATE_CHECK,
  "npm-pack-install-smoke",
];

describe("check names that a merge depends on", () => {
  test("the merge gate's check and every required GitHub Actions check exist as job names", () => {
    // eslint-disable-next-line custom/no-real-fs-in-tests -- see the import above
    const files = readdirSync(WORKFLOWS).filter((f) => f.endsWith(".yml"));
    const names = files.flatMap((f) => Object.entries(jobsOf(f)).map(([id, j]) => j.name ?? id));
    const required = buildDesiredConfig(false)
      .required_status_checks.checks.filter((c) => c.app_id === GITHUB_ACTIONS_APP)
      .map((c) => c.context);

    expect(required.length).toBeGreaterThan(0);
    for (const name of [BUNDLE_BOOT_SMOKE_CHECK_NAME, ...required]) expect(names).toContain(name);
  });

  test("the cold-start-migrate job always reports, because GitHub counts a skip as a pass", () => {
    const job = jobNamed(BUNDLE, MIGRATE_CHECK);

    expect(job.needs).toBe("bundle-boot-smoke");
    expect(job.if).toContain("always()");
  });

  test("the cold-start-migrate job passes only when the migration check succeeded", () => {
    const report = jobNamed(BUNDLE, MIGRATE_CHECK).steps?.at(-1);
    const exitCodeFor = (RESULT: string) => runScript(report?.run, { RESULT }).exitCode;

    expect(exitCodeFor("success")).toBe(0);
    for (const result of ["failure", "skipped", "cancelled", ""]) {
      expect({ result, exitCode: exitCodeFor(result) }).toEqual({ result, exitCode: 1 });
    }
  });
});

describe("the bundle checks", () => {
  const job = jobNamed(BUNDLE, BUNDLE_BOOT_SMOKE_CHECK_NAME);
  const checks = BUNDLE_CHECKS.flatMap((name) => stepsNamed(job, name));

  test("each of the five checks has a step under its own name", () => {
    for (const name of BUNDLE_CHECKS) expect(stepsNamed(job, name).length).toBeGreaterThan(0);
  });

  test("an earlier failure never skips a check", () => {
    for (const step of checks) expect(step.if).toContain(NOT_CANCELLED);
  });

  test("the last step passes when every check succeeded, and lists each by name", () => {
    const run = runLastStep({});

    expect(run.exitCode).toBe(0);
    for (const name of BUNDLE_CHECKS) expect(run.output).toContain(name);
  });

  test("the last step fails, naming the check, when any one of them did not succeed", () => {
    for (const step of checks) {
      for (const outcome of ["failure", "skipped", "cancelled", ""]) {
        const run = runLastStep({ [step.id ?? ""]: outcome });

        expect({ step: step.id, outcome, exitCode: run.exitCode }).toEqual({
          step: step.id,
          outcome,
          exitCode: 1,
        });
        expect(run.output).toContain(`::${step.name}: ${outcome || "did not run"}`);
      }
    }
  });

  /** Runs the real script of the last step. Checks not named in `outcomes` succeeded. */
  function runLastStep(outcomes: Record<string, string>) {
    const last = job.steps?.at(-1);
    const RESULTS = (last?.env?.RESULTS ?? "").replace(
      /\$\{\{ steps\.([\w-]+)\.outcome \}\}/g,
      (_, id: string) => outcomes[id] ?? "success"
    );
    return runScript(last?.run, { RESULTS });
  }

  test("the installed-CLI shim runs after every other check, since it writes to dist/", () => {
    const order = (job.steps ?? []).filter((s) => checks.includes(s)).map((s) => s.id);

    expect(order.at(-1)).toBe("shim");
  });
});

describe("the integration suites", () => {
  test("every suite runs even when an earlier one failed", () => {
    const suites = stepsNamed(jobNamed("integration-tests.yml", "Integration"), "Integration (");

    expect(suites.map((s) => s.name)).toEqual([
      "Integration (credential-free)",
      "Integration (GitHub API, offline)",
      "Integration (Postgres)",
      "Integration (unmerged-migration guard)",
    ]);
    for (const step of suites) expect(step.if).toContain(NOT_CANCELLED);
  });
});

describe("the CI steps that run two suites side by side", () => {
  // Stands in for `bun run <suite>`: prints a log that ends as a passing run
  // does, and fails when the suite is named in FAILING.
  const STUB = `
    RUNNER_TEMP=$(mktemp -d)
    trap 'rm -rf "$RUNNER_TEMP"' EXIT
    bun() {
      echo "log of $2"
      echo " 0 fail"
      if [[ " $FAILING " == *" $2 "* ]]; then return 3; fi
    }
  `;

  const STEPS = [
    ["test-suites", "Test hooks and Cockpit components", "test:hooks", "test:components"],
    [
      "test-forced-tz-part",
      "Test main and hooks (forced TZ=Pacific/Kiritimati)",
      "test:sharded",
      "test:hooks",
    ],
  ] as const;

  test.each(STEPS)("%s ends by naming each suite and its result", (job, name, first, second) => {
    const script = stepsNamed(jobsOf("ci.yml")[job] ?? {}, name)[0]?.run;

    for (const failing of [[], [first], [second], [first, second]] as string[][]) {
      const run = runScript(`${STUB}\n${script}`, { FAILING: failing.join(" "), PART: "1/1" });
      const lines = run.output.trim().split("\n");
      const resultOf = (suite: string) =>
        `${suite}: ${failing.includes(suite) ? "FAILED (exit 3)" : "passed"}`;

      expect({ failing, exitCode: run.exitCode }).toEqual({
        failing,
        exitCode: failing.length > 0 ? 3 : 0,
      });
      expect(lines.slice(-2)).toEqual([resultOf(first), resultOf(second)]);
      // Both logs are kept, whichever suite failed.
      expect(lines).toContain(`log of ${first}`);
      expect(lines).toContain(`log of ${second}`);
    }
  });
});

describe("the Docker suites", () => {
  test("a failure fails the workflow, so the alert for a broken main sees it", () => {
    const job = jobsOf("integration-tests.yml")["docker-suite"];

    expect(job).toBeDefined();
    expect(job).not.toHaveProperty("continue-on-error");
    for (const step of job?.steps ?? []) expect(step).not.toHaveProperty("continue-on-error");
  });
});
