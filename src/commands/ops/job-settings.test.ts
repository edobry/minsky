/**
 * Which setting decides an Ops job's mode, and that nothing but an explicit
 * one makes a job live.
 */
import { describe, expect, test } from "bun:test";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { createOpsLoopHost, type PersistedState } from "./loop-host";
import {
  decideOpsJob,
  NO_LOCAL_SETTINGS,
  OPS_JOB_MODES,
  readOpsLocalSettings,
  unusedLocalSettingProblems,
  type OpsJob,
  type OpsJobContext,
} from "./job-settings";
import { OPS_LOOP_DEFINITIONS } from "./start-command";

const LIFECYCLE = "package-lifecycle";
const REMAINDER = "remainder-expiry";
const TABLE_WRITES = "table-writes";
const CONFIG = "/cfg/config.yaml";

function job(name: string): OpsJob {
  const found = OPS_LOOP_DEFINITIONS.find((definition) => definition.name === name);
  if (!found) throw new Error(`no job ${name}`);
  return found;
}

function context(
  env: Record<string, string> = {},
  jobs: Record<string, unknown> = {},
  overrides: Partial<OpsJobContext> = {}
): OpsJobContext {
  return {
    env,
    local: { ...NO_LOCAL_SETTINGS, jobs },
    defaultOn: false,
    localLiveAllowed: true,
    ...overrides,
  };
}

describe("precedence", () => {
  test("the built-in default applies when nothing is set, and is never live", () => {
    expect(decideOpsJob(job(REMAINDER), context())).toMatchObject({
      mode: "off",
      source: "default",
    });
    expect(decideOpsJob(job(LIFECYCLE), context({}, {}, { defaultOn: true }))).toMatchObject({
      mode: "dry-run",
      source: "default",
    });
  });

  test("the local setting overrides the default", () => {
    for (const mode of OPS_JOB_MODES) {
      expect(
        decideOpsJob(job(LIFECYCLE), context({}, { [LIFECYCLE]: mode }, { defaultOn: true }))
      ).toEqual({ mode, source: "local", detail: `ops.jobs.${LIFECYCLE}` });
    }
  });

  test("either environment variable outranks the local setting", () => {
    const local = { [LIFECYCLE]: "live" };
    expect(
      decideOpsJob(job(LIFECYCLE), context({ PACKAGE_LIFECYCLE_ENABLED: "false" }, local))
    ).toEqual({ mode: "off", source: "environment", detail: "PACKAGE_LIFECYCLE_ENABLED" });
    expect(
      decideOpsJob(job(LIFECYCLE), context({ PACKAGE_LIFECYCLE_ENABLED: "true" }, local))
    ).toMatchObject({ mode: "dry-run", source: "environment" });
    expect(
      decideOpsJob(
        job(LIFECYCLE),
        context({ PACKAGE_LIFECYCLE_EXECUTE: "false" }, local, { defaultOn: true })
      )
    ).toMatchObject({ mode: "dry-run", source: "environment" });
  });

  test("the hosted variables still make a job live", () => {
    expect(
      decideOpsJob(
        job(LIFECYCLE),
        context({ PACKAGE_LIFECYCLE_ENABLED: "1", PACKAGE_LIFECYCLE_EXECUTE: "true" })
      )
    ).toEqual({
      mode: "live",
      source: "environment",
      detail: "PACKAGE_LIFECYCLE_ENABLED, PACKAGE_LIFECYCLE_EXECUTE",
    });
  });

  test("an empty variable counts as unset", () => {
    expect(
      decideOpsJob(
        job(REMAINDER),
        context({ REMAINDER_EXPIRY_ENABLED: "" }, { [REMAINDER]: "dry-run" })
      )
    ).toMatchObject({ mode: "dry-run", source: "local" });
  });
});

describe("enabling a job never makes it live", () => {
  test("no job is live from its enabled variable alone", () => {
    for (const definition of OPS_LOOP_DEFINITIONS) {
      const decision = decideOpsJob(
        definition,
        context({ [`${definition.envPrefix}_ENABLED`]: "true" }, {}, { defaultOn: true })
      );
      expect(decision.mode).not.toBe("live");
    }
  });

  test("a job with no dry-run stays off until something says live", () => {
    const miner = job("toil-miner");
    expect(decideOpsJob(miner, context({ TOIL_MINER_ENABLED: "true" })).mode).toBe("off");
    expect(decideOpsJob(miner, context({}, { "toil-miner": "dry-run" })).mode).toBe("off");
    expect(decideOpsJob(miner, context({}, { "toil-miner": "live" })).mode).toBe("live");
    expect(
      decideOpsJob(miner, context({ TOIL_MINER_ENABLED: "true", TOIL_MINER_EXECUTE: "true" })).mode
    ).toBe("live");
  });

  test("a local live is lowered in a process that is not the supervised daemon", () => {
    const decision = decideOpsJob(
      job(LIFECYCLE),
      context({}, { [LIFECYCLE]: "live" }, { localLiveAllowed: false })
    );
    expect(decision.mode).toBe("dry-run");
    expect(decision.detail).toContain("supervised local daemon");
  });

  test("a value that is not a mode turns the job off", () => {
    for (const value of ["on", "true", true, "execute", null]) {
      expect(
        decideOpsJob(job(LIFECYCLE), context({}, { [LIFECYCLE]: value }, { defaultOn: true })).mode
      ).toBe("off");
    }
  });
});

describe("unusedLocalSettingProblems", () => {
  test("names an unknown job and lists the real ones", () => {
    const problems = unusedLocalSettingProblems(
      { ...NO_LOCAL_SETTINGS, jobs: { "remainder-expiri": "live", [REMAINDER]: "off" } },
      OPS_LOOP_DEFINITIONS
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("ops.jobs.remainder-expiri names no Ops job");
    expect(problems[0]).toContain(REMAINDER);
  });

  test("says a job with its own enrollment ignores the setting", () => {
    expect(
      unusedLocalSettingProblems({ ...NO_LOCAL_SETTINGS, jobs: { sampler: "off" } }, [
        { name: "sampler", fixedSchedule: true },
      ])[0]
    ).toContain("enrollment");
  });
});

describe("readOpsLocalSettings", () => {
  const files = (contents: Record<string, string>) => ({
    directory: "/cfg",
    read: (path: string) => contents[path] ?? null,
  });

  test("reads ops.jobs from the first user config file there is", () => {
    expect(
      readOpsLocalSettings(
        files({
          [CONFIG]: "ops:\n  jobs:\n    package-lifecycle: off\n",
          "/cfg/local.yaml": "ops:\n  jobs:\n    package-lifecycle: live\n",
        })
      )
    ).toEqual({ file: CONFIG, jobs: { [LIFECYCLE]: "off" }, problems: [] });
  });

  test("no file and no ops section mean no settings and no problem", () => {
    expect(readOpsLocalSettings(files({}))).toEqual(NO_LOCAL_SETTINGS);
    expect(readOpsLocalSettings(files({ [CONFIG]: "version: 1\n" }))).toEqual({
      file: CONFIG,
      jobs: {},
      problems: [],
    });
  });

  test("reports an unparseable file without quoting it", () => {
    const secret = "sk-not-a-real-token";
    const read = readOpsLocalSettings(files({ [CONFIG]: `token: ${secret}: : [\nops: {` }));
    expect(read.jobs).toEqual({});
    expect(read.problems).toHaveLength(1);
    expect(read.problems[0]).toContain(CONFIG);
    expect(JSON.stringify(read)).not.toContain(secret);
  });

  test("reports ops.jobs that is not a map", () => {
    const read = readOpsLocalSettings(files({ [CONFIG]: "ops:\n  jobs: live\n" }));
    expect(read.jobs).toEqual({});
    expect(read.problems[0]).toContain("not a map");
  });
});

describe("a local setting in the loop host", () => {
  test("decides what is scheduled and what each tick is told", async () => {
    const told: [string, boolean | undefined][] = [];
    const scheduled: string[] = [];
    let state: PersistedState = {};
    const host = createOpsLoopHost({
      definitions: OPS_LOOP_DEFINITIONS.map((definition) => ({
        ...definition,
        tick: async (_container, tickContext) => {
          told.push([definition.name, tickContext?.execute]);
        },
      })),
      buildContainer: async () => ({}) as AppContainerInterface,
      schedule: (sweep) => {
        scheduled.push(sweep.name);
        return () => {};
      },
      env: {},
      stateStore: {
        load: () => structuredClone(state),
        save: (next) => {
          state = structuredClone(next);
        },
      },
      localSettings: {
        file: CONFIG,
        jobs: { "adoption-sweeper": "off", [REMAINDER]: "live", [LIFECYCLE]: "dry-run" },
        problems: [],
      },
      localLiveAllowed: true,
    });

    for (const definition of OPS_LOOP_DEFINITIONS) await host.attempt(definition.name);

    expect(scheduled).toEqual([
      `ops ${REMAINDER}`,
      `ops ${LIFECYCLE}`,
      `ops ${TABLE_WRITES}`,
      "ops transcript-check",
    ]);
    expect(told).toEqual([
      [REMAINDER, true],
      [LIFECYCLE, false],
      [TABLE_WRITES, false],
      ["transcript-check", false],
    ]);
    expect(host.health().map((loop) => [loop.mode, loop.source])).toEqual([
      ["off", "local"],
      ["off", "default"],
      ["live", "local"],
      ["dry-run", "local"],
      ["dry-run", "default"],
      ["dry-run", "default"],
    ]);
  });
});
