/* eslint-disable custom/no-real-fs-in-tests -- the subject is reading a real folder layout; each test that writes uses its own mkdtemp folder */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { suiteProfile, SUITE_PROFILES } from "./suite-profile";
import { CONFIG_MAP_LIMIT_BYTES, readFolder, readTask } from "./task-folder";

const fixture = (name: string) => join(import.meta.dir, "fixtures", name);

function inTempFolder(run: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "task-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function taskToml(dir: string, toml: string) {
  writeFileSync(join(dir, "task.toml"), toml);
  mkdirSync(join(dir, "tests"));
  writeFileSync(join(dir, "tests", "test.sh"), "true\n");
  mkdirSync(join(dir, "environment"));
  writeFileSync(join(dir, "environment", "Dockerfile"), "FROM x\n");
}

const limits = "[agent]\ntimeout_sec = 5\n[verifier]\ntimeout_sec = 6\n";

describe("readTask", () => {
  test("reads the build-from-Dockerfile shape with Harbor's public default", () => {
    const task = readTask(fixture("featurebench-shape"));
    expect(task.image.kind).toBe("build");
    expect(task.cpus).toBe(2);
    expect(task.memoryMiB).toBe(8192);
    expect(task.storageMiB).toBe(15360);
    expect(task.agentTimeoutSec).toBe(600);
    expect(task.verifierTimeoutSec).toBe(600);
    expect(task.graderNetwork).toBe("public");
    expect(task.tests.map((f) => f.path)).toEqual(["test.sh"]);
    expect(task.solution.map((f) => f.path)).toEqual(["solve.sh"]);
  });

  test("reads the named-image shape and the verifier's own network setting", () => {
    const task = readTask(fixture("swe-bench-pro-shape"));
    expect(task.image).toEqual({ kind: "named", name: "example/swe-bench-pro-shape:latest" });
    expect(task.memoryMiB).toBe(4096);
    expect(task.graderNetwork).toBe("no-network");
    expect(task.tests.map((f) => f.path)).toEqual(["config.json", "test.sh"]);
  });

  test("takes the environment's network setting when the verifier has none", () => {
    inTempFolder((dir) => {
      taskToml(dir, `${limits}[environment]\ncpus = 1\nmemory_mb = 10\nallow_internet = false\n`);
      expect(readTask(dir).graderNetwork).toBe("no-network");
    });
  });

  test("refuses a tests folder over the ConfigMap limit and names it with its size", () => {
    inTempFolder((dir) => {
      mkdirSync(join(dir, "tests", "sub"), { recursive: true });
      writeFileSync(join(dir, "tests", "sub", "big"), "x".repeat(CONFIG_MAP_LIMIT_BYTES + 1));
      expect(() => readFolder(join(dir, "tests"))).toThrow(
        `${join(dir, "tests")} is ${CONFIG_MAP_LIMIT_BYTES + 1} bytes`
      );
    });
  });

  test("accepts a folder exactly at the limit, keeping relative paths", () => {
    inTempFolder((dir) => {
      mkdirSync(join(dir, "sub"));
      writeFileSync(join(dir, "sub", "full"), "x".repeat(CONFIG_MAP_LIMIT_BYTES));
      expect(readFolder(dir).map((f) => f.path)).toEqual(["sub/full"]);
    });
  });

  test("refuses a task without CPU", () => {
    inTempFolder((dir) => {
      taskToml(dir, `${limits}[environment]\nmemory_mb = 10\n`);
      expect(() => readTask(dir)).toThrow("environment.cpus");
    });
  });
});

describe("suite profiles", () => {
  test("have one fixed field list", () => {
    for (const profile of Object.values(SUITE_PROFILES)) {
      expect(Object.keys(profile).sort()).toEqual([
        "graderNetwork",
        "projectDirectory",
        "testEvidence",
      ]);
    }
    expect(suiteProfile("featurebench").projectDirectory).toBe("/testbed");
    expect(suiteProfile("swe-bench-pro").graderNetwork).toBe("task");
    expect(() => suiteProfile("other")).toThrow("unknown suite");
  });
});
