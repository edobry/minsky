import { describe, it, expect } from "bun:test";
import type { StaleFilesFn } from "@minsky/domain/deployment/stale-decision";
import { StalenessDetector } from "../../../src/mcp/staleness-detector";

const GIT_REV_PARSE_HEAD = "git rev-parse HEAD";
const GIT_DIFF_NAME_ONLY = "git diff --name-only";
const LOADED_FILE = "src/mcp/server.ts";
const OTHER_FILE = "src/mcp/server.test.ts";

const everyFile: StaleFilesFn = (changed) => [...changed];

/** Stands in for following the server's imports. */
const onlyTheLoadedFile: StaleFilesFn = (changed) => changed.filter((f) => f === LOADED_FILE);

/** A checkout that starts at `startupab` and has moved on by the first check. */
function movedCheckout(changedFiles: string[] | (() => string[])) {
  const heads = ["startupab", "movedhead"];
  const diffCommands: string[] = [];
  const exec = (cmd: string) => {
    if (cmd === GIT_REV_PARSE_HEAD) return `${heads.length > 1 ? heads.shift() : heads[0]}\n`;
    diffCommands.push(cmd);
    const files = typeof changedFiles === "function" ? changedFiles() : changedFiles;
    return files.map((file) => `${file}\0`).join("");
  };
  return { exec, diffCommands, moveTo: (head: string) => heads.splice(0, heads.length, head) };
}

const MINUTE_MS = 60_000;
const FIRST_CHECK_MS = 10 * MINUTE_MS;

describe("StalenessDetector", () => {
  it("returns null warning when HEAD hasn't moved", () => {
    const fakeExec = (cmd: string) => {
      if (cmd === GIT_REV_PARSE_HEAD) return Buffer.from("abc123\n");
      return Buffer.from("");
    };
    const detector = new StalenessDetector("/fake/path", fakeExec as any, everyFile);
    expect(detector.getStaleWarning()).toBeNull();
  });

  it("returns a warning when HEAD moved and src/ changed", () => {
    let callCount = 0;
    const fakeExec = (cmd: string) => {
      if (cmd === GIT_REV_PARSE_HEAD) {
        callCount++;
        return Buffer.from(callCount === 1 ? "oldhead1234\n" : "newhead5678\n");
      }
      if (cmd.includes(GIT_DIFF_NAME_ONLY)) {
        return Buffer.from("src/foo.ts\nsrc/bar.ts\n");
      }
      return Buffer.from("");
    };
    const detector = new StalenessDetector("/fake/path", fakeExec as any, everyFile);
    // Reset lastCheckTime so the check actually runs (bypasses 60s debounce)
    (detector as any).lastCheckTime = 0;
    const warning = detector.getStaleWarning();
    expect(warning).not.toBeNull();
    expect(warning).toContain("MCP server was loaded from commit");
    expect(warning).toContain("oldhead1");
    expect(warning).toContain("newhead5");
  });

  it("returns null when HEAD moved but src/ didn't change", () => {
    let callCount = 0;
    const fakeExec = (cmd: string) => {
      if (cmd === GIT_REV_PARSE_HEAD) {
        callCount++;
        return Buffer.from(callCount === 1 ? "oldhead\n" : "newhead\n");
      }
      if (cmd.includes(GIT_DIFF_NAME_ONLY)) {
        return Buffer.from(""); // empty diff — no src/ changes
      }
      return Buffer.from("");
    };
    const detector = new StalenessDetector("/fake/path", fakeExec as any, everyFile);
    (detector as any).lastCheckTime = 0;
    expect(detector.getStaleWarning()).toBeNull();
  });

  it("caches stale state once detected", () => {
    let callCount = 0;
    const fakeExec = (cmd: string) => {
      if (cmd === GIT_REV_PARSE_HEAD) {
        callCount++;
        return Buffer.from(callCount === 1 ? "old\n" : "new\n");
      }
      if (cmd.includes(GIT_DIFF_NAME_ONLY)) {
        return Buffer.from("src/x.ts\n");
      }
      return Buffer.from("");
    };
    const detector = new StalenessDetector("/fake/path", fakeExec as any, everyFile);
    (detector as any).lastCheckTime = 0;
    const first = detector.getStaleWarning();
    // Second call returns cached result (isStale=true path, no re-check needed)
    const second = detector.getStaleWarning();
    expect(first).not.toBeNull();
    expect(second).toBe(first);
  });

  it("isCurrentlyStale() reflects cached stale state", () => {
    let callCount = 0;
    const fakeExec = (cmd: string) => {
      if (cmd === GIT_REV_PARSE_HEAD) {
        callCount++;
        return Buffer.from(callCount === 1 ? "startHead\n" : "endHead\n");
      }
      if (cmd.includes(GIT_DIFF_NAME_ONLY)) {
        return Buffer.from("src/changed.ts\n");
      }
      return Buffer.from("");
    };
    const detector = new StalenessDetector("/fake/path", fakeExec as any, everyFile);
    expect(detector.isCurrentlyStale()).toBe(false);
    (detector as any).lastCheckTime = 0;
    detector.getStaleWarning();
    expect(detector.isCurrentlyStale()).toBe(true);
  });
});

describe("which changes make the server stale", () => {
  it("asks about every changed file, moved and oddly named ones included", () => {
    const git = movedCheckout([LOADED_FILE, "src/mcp/naïve-名前.json", "docs/notes.md"]);
    const asked: Array<readonly string[]> = [];
    const detector = new StalenessDetector("/checkout", git.exec, (changed, workspacePath) => {
      asked.push(changed);
      expect(workspacePath).toBe("/checkout");
      return [];
    });
    detector.getStaleWarning();
    expect(asked).toEqual([[LOADED_FILE, "src/mcp/naïve-名前.json", "docs/notes.md"]]);
    // No pathspec: a file loaded from an unexpected place must not be filtered out before the rule
    // sees it. `-z`: git quotes the non-ASCII path otherwise.
    expect(git.diffCommands).toEqual([
      `${GIT_DIFF_NAME_ONLY} --no-renames -z startupab movedhead --`,
    ]);
  });

  it("is stale for a file the server loads", () => {
    const git = movedCheckout([OTHER_FILE, LOADED_FILE]);
    const detector = new StalenessDetector("/checkout", git.exec, onlyTheLoadedFile);
    expect(detector.getStaleWarning()).toContain("loaded from commit startupa");
    expect(detector.isCurrentlyStale()).toBe(true);
  });

  it("keeps running for files it does not load, and does not ask again until HEAD moves", () => {
    let changed = [OTHER_FILE];
    const git = movedCheckout(() => changed);
    const detector = new StalenessDetector("/checkout", git.exec, onlyTheLoadedFile);
    expect(detector.getStaleWarning(FIRST_CHECK_MS)).toBeNull();
    expect(detector.getStaleWarning(FIRST_CHECK_MS + MINUTE_MS)).toBeNull();
    expect(git.diffCommands).toHaveLength(1);

    // The next merge is compared with the startup commit, not with the one judged harmless.
    changed = [OTHER_FILE, LOADED_FILE];
    git.moveTo("laterhead");
    expect(detector.getStaleWarning(FIRST_CHECK_MS + 2 * MINUTE_MS)).toContain("now at laterhea");
    expect(git.diffCommands[1]).toContain("startupab laterhead");
  });

  it("answers tool calls while the decision is being made, and says at once when it is stale", async () => {
    let decide: (files: string[]) => void = () => {};
    let questions = 0;
    let told = 0;
    const git = movedCheckout([LOADED_FILE]);
    const detector = new StalenessDetector("/checkout", git.exec, () => {
      questions++;
      return new Promise<string[]>((resolve) => {
        decide = resolve;
      });
    });
    expect(detector.getStaleWarning(FIRST_CHECK_MS, () => told++)).toBeNull();
    // A decision that outlasts the check interval is not started a second time.
    expect(detector.getStaleWarning(FIRST_CHECK_MS + MINUTE_MS)).toBeNull();
    expect(questions).toBe(1);

    decide([LOADED_FILE]);
    await detector.settled();
    // Without another call: on a quiet machine there may be none.
    expect(told).toBe(1);
    expect(detector.isCurrentlyStale()).toBe(true);
    // Even if the exit fails, another request is no longer needed to discover the move.
    expect(detector.restartWait(FIRST_CHECK_MS + 610_000)).toBeUndefined();
    expect(detector.getStaleWarning(FIRST_CHECK_MS + MINUTE_MS + 1)).toContain("now at movedhea");
    expect(told).toBe(1);
  });

  it("does not report a server that keeps running, nor one it has just reported", async () => {
    const unexpected = () => {
      throw new Error("reported");
    };
    const unaffected = new StalenessDetector(
      "/checkout",
      movedCheckout([OTHER_FILE]).exec,
      async () => []
    );
    expect(unaffected.getStaleWarning(FIRST_CHECK_MS, unexpected)).toBeNull();
    await unaffected.settled();
    expect(unaffected.isCurrentlyStale()).toBe(false);

    const decidedAtOnce = new StalenessDetector(
      "/checkout",
      movedCheckout([LOADED_FILE]).exec,
      onlyTheLoadedFile
    );
    expect(decidedAtOnce.getStaleWarning(FIRST_CHECK_MS, unexpected)).not.toBeNull();
  });

  it("is stale when the decision fails, because old code would go unnoticed", async () => {
    const failing: StaleFilesFn[] = [
      () => {
        throw new Error("EACCES");
      },
      () => Promise.reject(new Error("EACCES")),
    ];
    for (const staleFiles of failing) {
      const git = movedCheckout([OTHER_FILE]);
      const detector = new StalenessDetector("/checkout", git.exec, staleFiles);
      detector.getStaleWarning();
      await detector.settled();
      expect(detector.isCurrentlyStale()).toBe(true);
    }
  });

  it("asks git again at the next check when the diff failed", () => {
    let working = false;
    const git = movedCheckout(() => {
      if (!working) throw new Error("git timed out");
      return [LOADED_FILE];
    });
    const detector = new StalenessDetector("/checkout", git.exec, onlyTheLoadedFile);
    expect(detector.getStaleWarning(FIRST_CHECK_MS)).toBeNull();
    working = true;
    expect(detector.getStaleWarning(FIRST_CHECK_MS + MINUTE_MS)).not.toBeNull();
  });
});

describe("StalenessDetector restart wait (mt#5830)", () => {
  it("says it waits for a request, and how long ago one had it look", () => {
    const detector = new StalenessDetector("/checkout", movedCheckout([]).exec, everyFile);
    expect(detector.restartWait(1_000_000)).toEqual({
      waitsFor: "request",
      checkIntervalSeconds: 60,
      secondsSinceCheck: null,
    });

    detector.getStaleWarning(1_000_000);
    // Inside the debounce interval the request still counts as one that had it look.
    detector.getStaleWarning(1_030_000);
    expect(detector.restartWait(1_045_000)).toEqual({
      waitsFor: "request",
      checkIntervalSeconds: 60,
      secondsSinceCheck: 15,
    });
  });
});
