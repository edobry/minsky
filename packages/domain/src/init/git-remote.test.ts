/**
 * The init-time forge notice, at the seam where it is decidable (mt#5015).
 *
 * PR #3684 R1 asked for a unit test pinning the warning `init` emits when
 * `origin` is not GitHub — it had only been verified live. The decision has two
 * inputs and one output, so the test drives the decision rather than standing up
 * `initializeProject`: whether a remote was readable (`readOriginRemote`'s
 * contract) and whether it is GitHub (`isGitHubRemoteUrl`), which together are
 * exactly the condition `init.ts` evaluates.
 *
 * The reader's own edge (mt#5745) is checked against real `git` in a throwaway
 * repository, because it shells out and takes no injected runner.
 */
/* eslint-disable custom/no-real-fs-in-tests -- File-scoped: `readOriginRemote` runs real git, so its cases need a real repository on disk. */

import { describe, test, expect } from "bun:test";
import { execFileSync } from "child_process";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { readOriginRemote } from "./git-remote";
import { isGitHubRemoteUrl } from "../session/repository-backend-detection";

/**
 * The predicate `init.ts` applies, restated once so a change to the warning
 * condition has to change this too.
 *
 * `init` warns when a remote EXISTS and is not GitHub. A null remote — no
 * repository, no `origin`, git unavailable — is silence, because a project with
 * no remote yet is not misconfigured.
 */
function initWouldWarn(originUrl: string | null): boolean {
  return originUrl !== null && !isGitHubRemoteUrl(originUrl);
}

describe("mt#5015 SC2 — when init warns about a non-GitHub remote", () => {
  test("warns on a local filesystem path — the mt#5012 cold-run case", () => {
    expect(initWouldWarn("/tmp/mt5015-upstream")).toBe(true);
    expect(initWouldWarn("/Users/edobry/Projects/konfigure")).toBe(true);
  });

  test("warns on another forge, which is config-plumbing only", () => {
    expect(initWouldWarn("git@gitlab.com:acme/thing.git")).toBe(true);
    expect(initWouldWarn("https://bitbucket.org/acme/thing.git")).toBe(true);
  });

  test("stays silent for a GitHub remote, in both URL forms", () => {
    expect(initWouldWarn("git@github.com:edobry/minsky.git")).toBe(false);
    expect(initWouldWarn("https://github.com/edobry/minsky.git")).toBe(false);
  });

  test("stays silent when there is no remote to read", () => {
    // `readOriginRemote` answers null for not-a-repository, no `origin`, and git
    // being unavailable alike. None of those is a misconfiguration to warn about
    // — `session start` states the requirement when it becomes relevant.
    expect(initWouldWarn(null)).toBe(false);
  });
});

/** `readOriginRemote` against a fresh repository whose `origin` URL is `url`. */
function originReadFor(url: string): string | null {
  const dir = mkdtempSync(join(tmpdir(), "minsky-origin-"));
  try {
    execFileSync("git", ["init", "--quiet", dir], { stdio: "ignore", timeout: 5000 });
    execFileSync("git", ["-C", dir, "config", "remote.origin.url", url], {
      stdio: "ignore",
      timeout: 5000,
    });
    return readOriginRemote(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("readOriginRemote (mt#5745)", () => {
  test("answers null for a blank URL, and keeps a one-character one", () => {
    expect(originReadFor(" ")).toBeNull();
    expect(originReadFor("x")).toBe("x");
  });
});
