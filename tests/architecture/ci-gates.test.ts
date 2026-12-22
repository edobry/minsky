/**
 * The jobs in ci.yml that wait for others and say whether all of them passed (mt#5882). Their
 * names are the ones that branch protection and the merge hooks look for, so each has to be red
 * when any part of a split test suite failed or did not run. These tests run the step from the
 * workflow file with what GitHub would hand it.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { parse } from "yaml";
import { readTextFileSync } from "@minsky/shared/fs";
import { describePart } from "../../scripts/run-tests-main-sharded";

interface Job {
  needs?: string[];
  if?: string;
  env?: Record<string, string>;
  strategy?: { matrix?: { part?: string[] } };
  outputs?: Record<string, string>;
  steps: { run?: string; env?: Record<string, string> }[];
}
type Jobs = Record<string, Job>;
type Needs = Record<string, { result: string; outputs: Record<string, string> }>;

const CI_YML = readTextFileSync(join(import.meta.dir, "../../.github/workflows/ci.yml"));
/** A fresh copy, so that a test can change it. */
const ciJobs = (): Jobs => (parse(CI_YML) as { jobs: Jobs }).jobs;

function jobOf(jobs: Jobs, name: string): Job {
  const job = jobs[name];
  if (!job) throw new Error(`ci.yml has no job "${name}"`);
  return job;
}

const GATES = [
  { gate: "test-unit", leg: "test-unit-part" },
  { gate: "build", leg: "test-unit-part" },
  { gate: "test-forced-tz", leg: "test-forced-tz-part" },
];

/** The name of a suite in the reports of its parts, by the command that runs it. */
const SUITE_COMMANDS = { main: "test:sharded", hooks: "test:hooks" };

const FILES = ["a", "b", "c", "d", "e", "f"].map((name) => `${name}.test.ts`);
const splitOver = (count: number) =>
  Array.from({ length: count }, (_, i) => FILES.filter((_file, n) => n % count === i));

/** What `part`, such as "1/2", reports after it ran the files that it planned to run. */
function reportOf(part: string, planned = part): string {
  const [index = 0] = part.split("/").map(Number);
  const [, count = 0] = planned.split("/").map(Number);
  const plan = splitOver(count);
  return JSON.stringify(describePart(plan, index, plan[index - 1] ?? [], 3));
}

/** The outputs of a leg in which every part of the matrix passed. */
function outputsOf(leg: Job): Record<string, string> {
  const commands = leg.steps.map((step) => step.run ?? "").join("\n");
  const outputs: Record<string, string> = {};
  for (const [suite, command] of Object.entries(SUITE_COMMANDS)) {
    if (!commands.includes(command)) continue;
    for (const part of leg.strategy?.matrix?.part ?? []) {
      const name = `${suite}-${part.split("/")[0]}`;
      if (leg.outputs?.[name]) outputs[name] = reportOf(part);
    }
  }
  return outputs;
}

/** What GitHub hands the job `gate` in `needs` when every leg passed. */
function healthyNeeds(jobs: Jobs, gate: string): Needs {
  const legs = jobOf(jobs, gate).needs ?? [];
  return Object.fromEntries(
    legs.map((leg) => [leg, { result: "success", outputs: outputsOf(jobOf(jobs, leg)) }])
  );
}

function runGate(gate: string, needs: Needs) {
  const { steps, env } = jobOf(ciJobs(), gate);
  const run = Bun.spawnSync(["bash", "-e", "-c", steps.map((step) => step.run).join("\n")], {
    env: { PATH: process.env.PATH, ...env, NEEDS_JSON: JSON.stringify(needs, null, 2) },
  });
  return { exitCode: run.exitCode, output: `${run.stdout}${run.stderr}` };
}

describe.each(GATES)("the check $gate, over $leg", ({ gate, leg }) => {
  /** Runs the gate after `change` was made to what the leg handed over. */
  const afterChange = (change: (handed: Needs[string]) => void) => {
    const needs = healthyNeeds(ciJobs(), gate);
    const handed = needs[leg];
    if (!handed) throw new Error(`${gate} does not need ${leg}`);
    change(handed);
    return runGate(gate, needs);
  };
  /** Runs the gate as it would run with other parts in the matrix of the leg. */
  const withParts = (part: string[]) => {
    const jobs = ciJobs();
    jobOf(jobs, leg).strategy = { matrix: { part } };
    return runGate(gate, healthyNeeds(jobs, gate));
  };
  const parts = jobOf(ciJobs(), leg).strategy?.matrix?.part ?? [];

  test("runs whatever became of the leg: GitHub counts a skipped check as passed", () => {
    expect(jobOf(ciJobs(), gate).if).toBe("${{ always() }}");
  });

  test("is green when every part passed", () => {
    const { exitCode, output } = runGate(gate, healthyNeeds(ciJobs(), gate));
    expect(output).toContain(`${leg}, main suite: ok, ${3 * parts.length} tests in 6 files`);
    expect(exitCode).toBe(0);
  });

  test.each(["failure", "cancelled", "skipped"])("is red when the leg is %s", (result) => {
    const { exitCode, output } = afterChange((handed) => {
      handed.result = result;
    });
    expect(output).toContain(`${leg}=${result}`);
    expect(exitCode).toBe(1);
  });

  test("is red when a part is taken out of the matrix", () => {
    for (const removed of parts) {
      const { exitCode, output } = withParts(parts.filter((part) => part !== removed));
      expect(output).toContain(`of ${parts.length} parts, only these reported`);
      expect(exitCode).toBe(1);
    }
  });

  test("is red when a part has a wrong number", () => {
    const [first = "", ...others] = parts;
    const more = `${parts.length}/${parts.length + 1}`;
    expect(withParts([...parts.slice(0, -1), more]).exitCode).toBe(1);
    expect(withParts([first, ...others.map(() => first)]).exitCode).toBe(1);
  });

  test("is red when a green part does not say what it ran, for each of its suites", () => {
    const names = Object.keys(outputsOf(jobOf(ciJobs(), leg)));
    expect(names.length).toBeGreaterThanOrEqual(parts.length);
    for (const name of names) {
      const { exitCode } = afterChange((handed) => {
        handed.outputs[name] = "";
      });
      expect({ name, exitCode }).toEqual({ name, exitCode: 1 });
    }
  });

  test("is red when a part ran other files than its own, or planned another split", () => {
    const report = JSON.parse(reportOf(parts[0] ?? "")) as ReturnType<typeof describePart>;
    const ranOthers = afterChange((handed) => {
      handed.outputs["main-1"] = JSON.stringify({ ...report, ran: report.plan[1] });
    });
    expect(ranOthers.output).toContain("a part ran other files than its own");
    expect(ranOthers.exitCode).toBe(1);

    const plannedOther = afterChange((handed) => {
      handed.outputs["main-1"] = JSON.stringify({ ...report, plan: [...report.plan].reverse() });
    });
    expect(plannedOther.output).toContain("the parts did not plan the same split");
    expect(plannedOther.exitCode).toBe(1);
  });

  test("is red when a report cannot be read, and when there is nothing to check", () => {
    const unreadable = afterChange((handed) => {
      handed.outputs["main-1"] = "{";
    });
    expect(unreadable.exitCode).not.toBe(0);
    expect(runGate(gate, {}).exitCode).toBe(1);
  });
});
