import { describe, expect, test } from "bun:test";
import {
  fixtureCompletion,
  checkPreparation,
  checkSource,
  readTarget,
  localEligibility,
  checkRuntime,
} from "./local";
import { confirmRevision, firstCompletion, readCompletion } from "./completion";
import { checkInstallOutputs, privateBunEnvironment } from "./local-install";

const ROOT = "/state";
const SOURCE = "/trusted/minsky";
const ORIGIN = "https://github.com/edobry/minsky";
const NAME = "task/mt-7";
const ID = "850e7ec7-2bc9-4d43-bb18-ce9ca0a04d5b";
const BUN = "/tools/bun";
const REQUEST = {
  id: ID,
  logicalPath: `${ROOT}/sessions/${ID}`,
  recoverFromRemoteBranch: false,
  branchName: NAME,
  repository: ORIGIN,
};
const ENV = { platform: "darwin", arch: "arm64", bunVersion: "1.5.0", executable: BUN };
const SOURCE_PROOF = {
  root: SOURCE,
  gitDir: `${SOURCE}/.git`,
  shallow: "false",
  literal: ORIGIN,
  fetch: ORIGIN,
  push: ORIGIN,
};
const MAIN = "a".repeat(40);

describe("local Clove setup", () => {
  test("refuses a fixture completion adapter outside a private smoke root", () => {
    for (const path of [
      ROOT,
      "/tmp/minsky-clove-smoke-abc",
      "/private/tmp/minsky-clove-smoke-abc/other",
    ]) {
      expect(() => fixtureCompletion(path, () => {})).toThrow(
        "Expected an isolated Clove smoke fixture"
      );
    }
  });

  test("declines other platforms, installer overrides and mismatched logical paths", () => {
    expect(localEligibility(REQUEST, ROOT, ENV)).toBeUndefined();
    expect(localEligibility(REQUEST, ROOT, { ...ENV, platform: "linux" })).toBe(
      "unsupported-runtime"
    );
    expect(localEligibility({ ...REQUEST, skipInstall: true }, ROOT, ENV)).toBe("install-disabled");
    expect(localEligibility({ ...REQUEST, packageManager: "npm" }, ROOT, ENV)).toBe(
      "unsupported-installer"
    );
    expect(localEligibility({ ...REQUEST, logicalPath: SOURCE }, ROOT, ENV)).toBe("workspace-path");
    expect(() => checkRuntime({ ...ENV, executable: "/tools/minsky" })).toThrow();
  });

  test("requires the expected full reference clone and a single unmodified GitHub origin", () => {
    expect(() => checkSource(SOURCE, ORIGIN, SOURCE_PROOF)).not.toThrow();
    expect(() => checkSource(SOURCE, `${ORIGIN}.git`, SOURCE_PROOF)).not.toThrow();
    for (const patch of [
      { shallow: "true" },
      { root: "/other" },
      { gitDir: "/other/.git" },
      { fetch: "https://example.com/other" },
      { literal: `${ORIGIN}\n${ORIGIN}` },
      { push: "https://example.com/other" },
    ]) {
      expect(() => checkSource(SOURCE, ORIGIN, { ...SOURCE_PROOF, ...patch })).toThrow();
    }
  });

  test("checks the exact branch before the authenticated discovery request", async () => {
    const calls: string[][] = [];
    const get = async (...args: string[]) => {
      calls.push(args);
      return args[0] === "check-ref-format" ? `${NAME}\n` : `${MAIN}\trefs/heads/main\n`;
    };
    expect(await readTarget(NAME, get)).toEqual({ main: MAIN });
    expect(calls).toEqual([
      ["check-ref-format", "--branch", NAME],
      ["ls-remote", "--refs", "origin", "refs/heads/main", `refs/heads/${NAME}`],
    ]);
    await expect(readTarget("@{-1}", get)).rejects.toThrow();
    expect(calls.filter(([verb]) => verb === "ls-remote")).toHaveLength(1);
  });

  test("a package tree alone cannot certify successful preparation", () => {
    const owner = { id: ID, targetCommit: MAIN };
    expect(() => checkPreparation(JSON.stringify(owner), owner)).not.toThrow();
    for (const stale of ["", "{}", JSON.stringify({ ...owner, targetCommit: "b".repeat(40) })]) {
      expect(() => checkPreparation(stale, owner)).toThrow();
    }
  });

  test("only completed work on this allocation survives a process restart", () => {
    const owner = { id: ID, targetCommit: MAIN, generation: ID, backingId: "1:2" };
    const receipt = {
      ...owner,
      state: "ready" as const,
      revision: 1,
      commit: MAIN,
      branchName: NAME,
      repository: ORIGIN,
    };
    expect(firstCompletion(owner, { ...REQUEST, commit: MAIN })).toEqual(receipt);
    expect(readCompletion(JSON.stringify(receipt), owner)).toEqual(receipt);
    for (const stale of [
      "",
      "{}",
      JSON.stringify({ id: ID, targetCommit: MAIN }),
      JSON.stringify({ ...receipt, state: "updating" }),
      JSON.stringify({ ...receipt, backingId: "1:3" }),
      JSON.stringify({ ...receipt, revision: -1 }),
      JSON.stringify({ ...receipt, commit: "invalid" }),
      JSON.stringify({ ...receipt, targetCommit: `${"a".repeat(39)}b` }),
    ]) {
      expect(() => readCompletion(stale, owner)).toThrow();
    }
  });

  test("allows later source commits on reuse but requires exact HEAD for publication", async () => {
    const expected = { branchName: NAME, repository: ORIGIN, commit: MAIN };
    const newer = "b".repeat(40);
    const git = async (verb: string) => {
      if (verb === "rev-parse") return `${newer}\n`;
      if (verb === "symbolic-ref") return `refs/heads/${NAME}\n`;
      return `${ORIGIN}\n`;
    };
    const sameInputs = async () => "matching-inputs";
    await expect(confirmRevision(SOURCE, expected, false, git, sameInputs)).rejects.toThrow();
    await confirmRevision(SOURCE, expected, true, git, sameInputs);
    for (const reason of ["inputs-changed", "git-read-failed"]) {
      await expect(
        confirmRevision(SOURCE, expected, true, git, async () => reason)
      ).rejects.toThrow();
    }
  });

  test("uses a private cache and no inherited installer or hook overrides", () => {
    const home = "/worker/repo/.git/install";
    const env = privateBunEnvironment(home, BUN);
    expect(env.PATH.split(":")[0]).toBe("/tools");
    expect(env.BUN_INSTALL_CACHE_DIR).toBe(`${home}/cache`);
    expect(env.HOME).toBe(home);
    expect(Object.keys(env)).not.toContain("HUSKY");
    expect(Object.keys(env)).not.toContain("BUN_CONFIG_NO_VERIFY");
  });

  test("requires executable CLI and Husky hooks under the checked-out root", () => {
    const valid = { hooksPath: ".husky/_", cliExecutable: true, hooksExecutable: true };
    expect(() => checkInstallOutputs(valid)).not.toThrow();
    for (const change of [
      { cliExecutable: false },
      { hooksExecutable: false },
      { hooksPath: "/tmp" },
    ]) {
      expect(() => checkInstallOutputs({ ...valid, ...change })).toThrow();
    }
  });
});
