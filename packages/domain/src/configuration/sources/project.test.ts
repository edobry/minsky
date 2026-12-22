/**
 * The project's configuration comes from the committed `.minsky/config.yaml` and the untracked
 * `.minsky/config.local.yaml`, unless a test run leaves the untracked one out (mt#5865).
 */
/* eslint-disable custom/no-real-fs-in-tests -- the subject is which real files the loader reads,
   and it reads them through `fs` directly */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getProjectConfiguration, loadProjectConfiguration } from "./project";

const root = mkdtempSync(join(tmpdir(), "project-config-"));
const committed = join(root, ".minsky", "config.yaml");
const local = join(root, ".minsky", "config.local.yaml");

const COMMITTED = { tasks: { backend: "minsky" }, logger: { level: "info" } } as const;
const MERGED = { tasks: { backend: "minsky" }, logger: { level: "debug" } } as const;

beforeAll(() => {
  mkdirSync(join(root, ".minsky"));
  writeFileSync(join(root, "package.json"), "{}");
  writeFileSync(committed, "tasks:\n  backend: minsky\nlogger:\n  level: info\n");
  writeFileSync(local, "logger:\n  level: debug\n");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const ignoredByThisRun = process.env.MINSKY_TEST_IGNORE_LOCAL_FILES_IN;
afterEach(() => {
  process.env.MINSKY_TEST_IGNORE_LOCAL_FILES_IN = ignoredByThisRun;
});

describe("project configuration", () => {
  test("puts the local file over the committed one, also in a test's own folder", () => {
    expect(loadProjectConfiguration(root)).toEqual(MERGED);

    const { config, metadata } = getProjectConfiguration(root);
    expect(config).toEqual(MERGED);
    expect(metadata.configFile).toBe(local);
    expect(metadata.configFiles.map(({ path }) => path)).toEqual([committed, local]);
  });

  test("leaves the local file out in a folder that a test run names", () => {
    process.env.MINSKY_TEST_IGNORE_LOCAL_FILES_IN = root;

    expect(loadProjectConfiguration(root)).toEqual(COMMITTED);

    const { config, metadata } = getProjectConfiguration(root);
    expect(config).toEqual(COMMITTED);
    expect(metadata.configFile).toBe(committed);
    expect(metadata.configFiles.map(({ path }) => path)).toEqual([committed]);
  });
});
