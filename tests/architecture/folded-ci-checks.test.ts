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

const BUNDLE = "bundle-boot-smoke.yml";
const BUNDLE_CHECKS = [
  BUNDLE_BOOT_SMOKE_CHECK_NAME,
  "cold-start-hooks",
  "cold-start-cockpit-web",
  "cold-start-migrate",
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
    const job = jobNamed(BUNDLE, "cold-start-migrate");

    expect(job.needs).toBe("bundle-boot-smoke");
    expect(job.if).toContain("always()");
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

  test("the last step requires the outcome of every check", () => {
    const results = job.steps?.at(-1)?.env?.RESULTS ?? "";

    for (const step of checks) {
      expect(step.id).toBeDefined();
      expect(results).toContain(`steps.${step.id}.outcome`);
    }
  });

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
    ]);
    for (const step of suites) expect(step.if).toContain(NOT_CANCELLED);
  });
});
