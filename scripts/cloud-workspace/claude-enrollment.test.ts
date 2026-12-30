import { describe, expect, test } from "bun:test";
import { ENROLL_SWEEP_MS, type EnrollmentReport } from "@minsky/domain/session/cloud/enrollment";

import type {
  EnrollmentPassOptions,
  EnrollmentPassOutcome,
} from "../../src/cockpit/claude-enrollment-deps";
import { runClaudeEnrollment } from "./claude-enrollment";

const report = (over: Partial<EnrollmentReport> = {}): EnrollmentReport => ({
  unchanged: false,
  failed: [],
  answered: [],
  planned: [],
  waiting: [],
  overLimit: [],
  refused: [],
  stale: [],
  cleaned: [],
  noted: [],
  ...over,
});

/** The command with passes that are recorded, and time that only its own waits move. */
function command(outcome: EnrollmentPassOutcome = { ran: true, report: report() }) {
  const passes: EnrollmentPassOptions[] = [];
  const printed: string[] = [];
  const errors: string[] = [];
  let clock = 0;
  return {
    passes,
    printed,
    errors,
    run: (args: string[]) =>
      runClaudeEnrollment(args, {
        pass: async (options) => {
          passes.push(options);
          return outcome;
        },
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        print: (line) => void printed.push(line),
        printError: (line) => void errors.push(line),
      }),
  };
}

describe("claude-enrollment", () => {
  test("without --execute it asks for one dry run and lists what a pass would do", async () => {
    const c = command({
      ran: true,
      report: report({ planned: [{ branch: "claude/enroll-x", detail: "get a key" }] }),
    });
    expect(await c.run([])).toBe(0);
    expect(c.passes.map(({ dryRun }) => dryRun)).toEqual([true]);
    expect(c.printed).toEqual([
      "Listing only; nothing is created, published or deleted.",
      "would: claude/enroll-x: get a key",
    ]);
  });

  test("an empty list says so", async () => {
    const c = command();
    await c.run([]);
    expect(c.printed.at(-1)).toBe("No request is waiting.");
  });

  test("--execute runs one pass, for one suffix with --only", async () => {
    const c = command();
    expect(await c.run(["--execute", "--only", "ab12cd34"])).toBe(0);
    expect(c.passes).toHaveLength(1);
    expect(c.passes[0]).toMatchObject({ dryRun: false, only: "ab12cd34" });
  });

  test("--watch runs a pass every sweep interval for that long, with one state", async () => {
    const c = command();
    await c.run(["--execute", "--watch", String((3 * ENROLL_SWEEP_MS) / 1000)]);
    expect(c.passes).toHaveLength(4);
    expect(new Set(c.passes.map(({ state }) => state)).size).toBe(1);
  });

  test("a missing credential and a failed pass end with 1, told once", async () => {
    const missing = command({ ran: false, problem: "No credential" });
    expect(await missing.run(["--execute", "--watch", "30"])).toBe(1);
    expect(missing.errors).toEqual(["No credential"]);

    const failed = command({
      ran: true,
      report: report({ failed: [{ step: "list", message: "no reply" }] }),
    });
    expect(await failed.run(["--execute"])).toBe(1);
    expect(failed.printed).toEqual(["failed at the step list: no reply"]);
  });

  test.each([
    [["--watch", "30"]],
    [["--execute", "--watch", "0"]],
    [["--only", "nothex"]],
    [["extra"]],
    [["--unknown"]],
  ])("%j is refused without a pass", async (args) => {
    const c = command();
    expect(await c.run(args)).toBe(1);
    expect(c.passes).toEqual([]);
    expect(c.errors[0]).toStartWith("Usage:");
  });
});
