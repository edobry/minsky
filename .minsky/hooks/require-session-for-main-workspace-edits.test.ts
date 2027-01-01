import { describe, expect, it } from "bun:test";
import { getMinskyStateDir, getXdgStateHome } from "@minsky/shared/paths";
import { generationPaths } from "@minsky/domain/session/clove/seed";
import { volumePaths } from "@minsky/domain/session/clove/volume";
import {
  mapWorkspacePath,
  type WorkspacePathProbe,
} from "@minsky/domain/session/clove/workspace-path";
import {
  checkEditDenial,
  checkFilePathDenial,
  collectEditTargets,
  CODEX_PATCH_TOOL,
  contentHasConflictMarkers,
  deriveMainWorkspace,
  deriveSessionWorkspaceRoot,
  MAIN_WORKSPACE,
  SESSION_WORKSPACE_ROOT,
} from "./require-session-for-main-workspace-edits";
import type { MergeDetectFs } from "./types";

// ---------------------------------------------------------------------------
// Helpers: injectable readFile implementations for testing
// ---------------------------------------------------------------------------

/** Returns a readFile that always returns the given content. */
function fakeReadFile(content: string): (path: string) => string {
  return (_path: string) => content;
}

/** Returns a readFile that always throws (simulates file not found). */
function fakeReadFileError(msg = "ENOENT: no such file or directory"): (path: string) => string {
  return (_path: string) => {
    throw new Error(msg);
  };
}

const CONFLICT_CONTENT = [
  "<<<<<<< HEAD",
  "const x = 1;",
  "=======",
  "const x = 2;",
  ">>>>>>> origin/main",
].join("\n");

const CLEAN_CONTENT = "const x = 1;\nconst y = 2;\n";

/** Canonical prefix of the main-workspace edit denial reason — hoisted to avoid duplication warnings. */
const MAIN_WORKSPACE_BLOCKED_MSG = "Main workspace edit blocked";

/** Injected main-workspace root shared by the injected-root tests. */
const MOCK_MAIN_WORKSPACE = "/opt/checkouts/minsky-fork";
const MOCK_SESSIONS_ROOT = "/opt/state/minsky/sessions";

// mt#6583: redirecting hook state must leave startup's mounted workspace address intact.
// Exercise the real mapper with in-memory disk observations, including its root selection.
describe("mounted edits with separate hook state", () => {
  const state = getMinskyStateDir();
  const hookSessions = deriveSessionWorkspaceRoot({
    XDG_STATE_HOME: getXdgStateHome(),
    MINSKY_STATE_DIR: "/separate-hook-state",
  });
  const id = "73be0190-d906-4978-9ec6-ef409ca4e355";
  const logical = `${state}/sessions/${id}`;
  const root = `${state}/clove`;
  const volume = volumePaths(root, id);
  const profile = "a".repeat(32);
  const paths = generationPaths(root, profile, id);
  const commit = "b".repeat(40);
  const backingId = "120:901";
  const record = {
    ...volume,
    id,
    generation: id,
    state: "mounted",
    kind: "clove",
    profile,
    sourceCommit: commit,
    targetCommit: commit,
    volumeUUID: "D248F8DC-523A-4819-8F47-32DADE42B0B4",
    device: "/dev/disk11s1",
    backingPath: `${paths.state}/clones/${id}/image.asif`,
    backingId,
    trustedRepository: "/trusted",
    cloveBinary: "/tools/clove",
    bunBinary: "/tools/bun",
    logicalPath: logical,
  };
  const probe: WorkspacePathProbe = {
    reserved: () => true,
    directoryDevice: (path) => (path.startsWith(volume.mountPath) ? 2 : 1),
    read(path) {
      if (path === volume.recordPath) return JSON.stringify(record);
      if (path === `${volume.mountPath}/.git`) {
        return `gitdir: ${paths.carrier}/.git/worktrees/clove-${id}\n`;
      }
      throw new Error("Unexpected owner path");
    },
    imageId: () => backingId,
    link: () => volume.repoPath,
    device: () => 2,
    exists: () => false,
    canonical: (path) => path.replace(logical, volume.repoPath),
    entryDevice: () => 2,
  };

  function check(target: string, main: string, evidence: WorkspacePathProbe) {
    return checkFilePathDenial(
      "Edit",
      `${target}/src/file.ts`,
      fakeReadFile(CLEAN_CONTENT),
      main,
      hookSessions,
      (path, sessions) => mapWorkspacePath(path, sessions, evidence)
    );
  }

  it("normalizes parent steps only inside one ordinary checkout", () => {
    const ordinary = { ...probe, reserved: () => false, canonical: (path: string) => path };
    const sub = `${logical}/packages/../web`;
    expect(check(sub, logical, ordinary).denied).toBe(false);
    expect(check(`${state}/sessions/legacy/a/..`, logical, ordinary).denied).toBe(false);
    expect(check(sub, logical, probe).denied).toBe(true);
    expect(check(`${volume.repoPath}/packages/../web`, logical, probe).denied).toBe(true);
    expect(check(`${logical}/../other`, logical, ordinary).denied).toBe(true);
    expect(check(`${logical}/../${id}`, logical, ordinary).denied).toBe(true);
    const redirected = {
      ...ordinary,
      canonical: (path: string) => path.replace("/packages", "/redirected"),
    };
    expect(check(sub, logical, redirected).denied).toBe(true);
    const redirectedRoot = {
      ...ordinary,
      canonical: (path: string) => (path === logical ? volume.repoPath : path),
    };
    expect(check(sub, logical, redirectedRoot).denied).toBe(true);
  });

  it.each([logical, volume.repoPath])("allows a verified checkout through %s", (target) => {
    expect(check(target, logical, probe).denied).toBe(false);
  });

  it.each([logical, volume.repoPath])("refuses a changed backing through %s", (target) => {
    const replaced = { ...probe, imageId: () => "120:902" };
    expect(check(target, MOCK_MAIN_WORKSPACE, replaced).denied).toBe(true);
  });

  it("still recognizes legacy hook-state workspaces and refuses foreign mounts", () => {
    const legacy = `${hookSessions}/task-456`;
    expect(check(legacy, legacy, probe).denied).toBe(false);
    const foreign = `/other/minsky/clove/mounts/${id}/repo`;
    expect(check(foreign, MOCK_MAIN_WORKSPACE, probe).denied).toBe(true);
  });
});

it("only permits a managed alias after proof, including when the hook lives on that mount", () => {
  const repo = "/opt/state/minsky/clove/mounts/worker/repo";
  const check = (target: string, map: (path: string) => string | undefined) =>
    checkFilePathDenial("Edit", target, fakeReadFile(CLEAN_CONTENT), repo, MOCK_SESSIONS_ROOT, map);
  const logical = `${MOCK_SESSIONS_ROOT}/worker`;
  expect(check(`${repo}/src`, () => `${logical}/src`).denied).toBe(false);
  expect(check(`${logical}/link-to-main`, () => undefined).denied).toBe(true);
  expect(check(`${repo}/../repo/file`, () => undefined).denied).toBe(true);
});

/**
 * In-memory `MergeDetectFs` for `deriveMainWorkspace`/`findRepoRoot` tests —
 * no real filesystem access, per the project's `no-real-fs-in-tests` lint
 * rule. Mirrors the `makeFakeFs` helper in `check-branch-fresh.test.ts`.
 */
function makeFakeFs(
  opts: { directories?: string[]; files?: Record<string, string> } = {}
): MergeDetectFs {
  const directories = new Set(opts.directories ?? []);
  const files = new Map<string, string>(Object.entries(opts.files ?? {}));
  const present = new Set<string>([...directories, ...files.keys()]);
  return {
    existsSync: (p) => present.has(p),
    statSync: (p) => ({
      isDirectory: () => directories.has(p),
      isFile: () => files.has(p),
    }),
    readFileSync: (p) => {
      const content = files.get(p);
      if (content === undefined) {
        throw Object.assign(new Error(`ENOENT: no such file, open '${p}'`), { code: "ENOENT" });
      }
      return content;
    },
  };
}

// ---------------------------------------------------------------------------
// contentHasConflictMarkers — pure string checks
// ---------------------------------------------------------------------------

describe("contentHasConflictMarkers", () => {
  it("returns true when all three conflict markers are present", () => {
    expect(contentHasConflictMarkers(CONFLICT_CONTENT)).toBe(true);
  });

  it("returns false when file has no conflict markers", () => {
    expect(contentHasConflictMarkers(CLEAN_CONTENT)).toBe(false);
  });

  it("returns false when only the start marker is present", () => {
    expect(contentHasConflictMarkers("<<<<<<< HEAD\nconst x = 1;\n")).toBe(false);
  });

  it("returns false when start + separator are present but no end marker", () => {
    expect(contentHasConflictMarkers("<<<<<<< HEAD\nconst x = 1;\n=======\nconst x = 2;\n")).toBe(
      false
    );
  });

  it("returns false when only separator is present", () => {
    expect(contentHasConflictMarkers("just some\n=======\ncontent")).toBe(false);
  });

  it("returns true for multi-section conflict content", () => {
    const multiSection = [
      "<<<<<<< HEAD",
      "line A",
      "=======",
      "line B",
      ">>>>>>> feature/branch",
      "more content",
    ].join("\n");
    expect(contentHasConflictMarkers(multiSection)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// checkFilePathDenial — conflict-resolution carve-out (mt#1806)
// ---------------------------------------------------------------------------

describe("checkFilePathDenial — conflict-resolution carve-out", () => {
  it("permits Edit on a main-workspace file that contains conflict markers", () => {
    const r = checkFilePathDenial(
      "Edit",
      `${MAIN_WORKSPACE}/src/domain/session.ts`,
      fakeReadFile(CONFLICT_CONTENT)
    );
    expect(r.denied).toBe(false);
  });

  it("permits Write on a main-workspace file that contains conflict markers", () => {
    const r = checkFilePathDenial(
      "Write",
      `${MAIN_WORKSPACE}/src/new-file.ts`,
      fakeReadFile(CONFLICT_CONTENT)
    );
    expect(r.denied).toBe(false);
  });

  it("permits NotebookEdit on a main-workspace file that contains conflict markers", () => {
    const r = checkFilePathDenial(
      "NotebookEdit",
      `${MAIN_WORKSPACE}/notebooks/analysis.ipynb`,
      fakeReadFile(CONFLICT_CONTENT)
    );
    expect(r.denied).toBe(false);
  });

  it("denies Edit on a main-workspace file WITHOUT conflict markers (acceptance test #3)", () => {
    const r = checkFilePathDenial(
      "Edit",
      `${MAIN_WORKSPACE}/src/domain/session.ts`,
      fakeReadFile(CLEAN_CONTENT)
    );
    expect(r.denied).toBe(true);
    expect(r.reason).toContain("Main workspace edit blocked");
  });

  it("denies (fail-closed) when file cannot be read (ENOENT — Write creating new file)", () => {
    const r = checkFilePathDenial(
      "Write",
      `${MAIN_WORKSPACE}/src/brand-new-file.ts`,
      fakeReadFileError()
    );
    expect(r.denied).toBe(true);
    expect(r.reason).toContain(MAIN_WORKSPACE_BLOCKED_MSG);
  });

  it("denies (fail-closed) when file read throws a permission error", () => {
    const r = checkFilePathDenial(
      "Edit",
      `${MAIN_WORKSPACE}/src/domain/session.ts`,
      fakeReadFileError("EACCES: permission denied")
    );
    expect(r.denied).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// checkFilePathDenial — existing behavior unchanged
// ---------------------------------------------------------------------------

describe("checkFilePathDenial", () => {
  describe("denies main-workspace edits", () => {
    it("blocks Edit on src/ file", () => {
      const r = checkFilePathDenial(
        "Edit",
        `${MAIN_WORKSPACE}/src/domain/session.ts`,
        fakeReadFile(CLEAN_CONTENT)
      );
      expect(r.denied).toBe(true);
      expect(r.reason).toContain("session_edit_file");
      expect(r.reason).toContain("mt#1103");
    });

    it("blocks Write on a new file under main workspace (file doesn't exist)", () => {
      const r = checkFilePathDenial(
        "Write",
        `${MAIN_WORKSPACE}/services/reviewer/new.ts`,
        fakeReadFileError()
      );
      expect(r.denied).toBe(true);
      expect(r.reason).toContain(MAIN_WORKSPACE_BLOCKED_MSG);
    });

    it("blocks NotebookEdit on main workspace", () => {
      const r = checkFilePathDenial(
        "NotebookEdit",
        `${MAIN_WORKSPACE}/notebooks/analysis.ipynb`,
        fakeReadFile(CLEAN_CONTENT)
      );
      expect(r.denied).toBe(true);
    });

    it("blocks edits to .claude/ directory under main workspace", () => {
      const r = checkFilePathDenial(
        "Edit",
        `${MAIN_WORKSPACE}/.claude/hooks/example.ts`,
        fakeReadFile(CLEAN_CONTENT)
      );
      expect(r.denied).toBe(true);
    });

    it("blocks edits to the workspace root itself", () => {
      const r = checkFilePathDenial("Edit", MAIN_WORKSPACE, fakeReadFileError());
      expect(r.denied).toBe(true);
    });
  });

  describe("allows session-workspace edits", () => {
    it("allows Edit inside a session workspace", () => {
      const r = checkFilePathDenial(
        "Edit",
        `${SESSION_WORKSPACE_ROOT}/abc-123/sessions/abc-123/src/foo.ts`
      );
      expect(r.denied).toBe(false);
    });

    it("allows Write inside a session workspace", () => {
      const r = checkFilePathDenial("Write", `${SESSION_WORKSPACE_ROOT}/abc-123/new-file.ts`);
      expect(r.denied).toBe(false);
    });
  });

  describe("allows edits outside the main repo", () => {
    it("allows /tmp/ paths", () => {
      expect(checkFilePathDenial("Edit", "/tmp/scratch.ts").denied).toBe(false);
    });

    it("allows home-directory memory files", () => {
      expect(
        checkFilePathDenial(
          "Edit",
          "/Users/edobry/.claude/projects/-Users-edobry-Projects-minsky/memory/MEMORY.md"
        ).denied
      ).toBe(false);
    });

    it("allows edits in other Projects/ directories", () => {
      expect(checkFilePathDenial("Edit", "/Users/edobry/Projects/raycast/index.ts").denied).toBe(
        false
      );
    });
  });

  describe("ignores non-file-editing tools", () => {
    it("allows Bash regardless of path", () => {
      expect(checkFilePathDenial("Bash", `${MAIN_WORKSPACE}/anything`).denied).toBe(false);
    });

    it("allows Read regardless of path", () => {
      expect(checkFilePathDenial("Read", `${MAIN_WORKSPACE}/src/foo.ts`).denied).toBe(false);
    });

    it("allows the MCP session_edit_file tool itself", () => {
      expect(
        checkFilePathDenial("mcp__minsky__session_edit_file", `${MAIN_WORKSPACE}/src/foo.ts`).denied
      ).toBe(false);
    });
  });

  describe("handles edge cases", () => {
    it("allows undefined file_path (pass-through, tool will handle)", () => {
      expect(checkFilePathDenial("Edit", undefined).denied).toBe(false);
    });

    it("allows relative paths (pass-through, Edit enforces absolute)", () => {
      expect(checkFilePathDenial("Edit", "relative/file.ts").denied).toBe(false);
    });

    it("does NOT match a path that merely contains the main workspace as a substring", () => {
      // e.g., a different project whose name starts with the same prefix
      expect(checkFilePathDenial("Edit", `${MAIN_WORKSPACE}-other/src/foo.ts`).denied).toBe(false);
    });
  });
});

// ---------------------------------------------------------------------------
// mt#2928 — machine-agnostic MAIN_WORKSPACE / SESSION_WORKSPACE_ROOT
// derivation (no more hardcoded /Users/edobry literals)
// ---------------------------------------------------------------------------

describe("deriveMainWorkspace", () => {
  it("resolves the repo root by walking up from the hook's own directory", () => {
    const repoRoot = "/mock/other-checkout/minsky";
    const fs = makeFakeFs({ directories: [`${repoRoot}/.git`] });
    expect(deriveMainWorkspace(`${repoRoot}/.minsky/hooks`, fs)).toBe(repoRoot);
  });

  it("resolves correctly for a repo checked out at a non-/Users/edobry absolute path (acceptance test)", () => {
    // e.g. a CI runner, a different user account, or a Linux deployment host.
    const repoRoot = "/opt/checkouts/minsky-fork";
    const fs = makeFakeFs({ directories: [`${repoRoot}/.git`] });
    expect(deriveMainWorkspace(`${repoRoot}/.claude/hooks`, fs)).toBe(repoRoot);
  });

  it("resolves correctly for a repo owned by a different user account", () => {
    const repoRoot = "/home/someoneelse/minsky";
    const fs = makeFakeFs({ directories: [`${repoRoot}/.git`] });
    expect(deriveMainWorkspace(`${repoRoot}/.minsky/hooks`, fs)).toBe(repoRoot);
  });

  it("falls back to the start directory when no .git is found anywhere up the tree", () => {
    const fs = makeFakeFs({});
    expect(deriveMainWorkspace("/mock/no-repo-here/.minsky/hooks", fs)).toBe(
      "/mock/no-repo-here/.minsky/hooks"
    );
  });
});

describe("deriveSessionWorkspaceRoot", () => {
  it("defaults to <home>/.local/state/minsky/sessions when no env override is set", () => {
    expect(deriveSessionWorkspaceRoot({}, "/Users/edobry")).toBe(
      "/Users/edobry/.local/state/minsky/sessions"
    );
  });

  it("resolves correctly for a different HOME (acceptance test)", () => {
    expect(deriveSessionWorkspaceRoot({}, "/home/someoneelse")).toBe(
      "/home/someoneelse/.local/state/minsky/sessions"
    );
  });

  it("prefers env.HOME over the injected home param when both are present", () => {
    expect(deriveSessionWorkspaceRoot({ HOME: "/home/from-env" }, "/home/from-param")).toBe(
      "/home/from-env/.local/state/minsky/sessions"
    );
  });

  it("honors MINSKY_STATE_DIR as the highest-precedence override", () => {
    expect(
      deriveSessionWorkspaceRoot({ MINSKY_STATE_DIR: "/custom/state/minsky" }, "/Users/edobry")
    ).toBe("/custom/state/minsky/sessions");
  });

  it("honors XDG_STATE_HOME when MINSKY_STATE_DIR is unset", () => {
    expect(
      deriveSessionWorkspaceRoot({ XDG_STATE_HOME: "/custom/xdg-state" }, "/Users/edobry")
    ).toBe("/custom/xdg-state/minsky/sessions");
  });

  it("MINSKY_STATE_DIR wins over XDG_STATE_HOME when both are set", () => {
    expect(
      deriveSessionWorkspaceRoot(
        { MINSKY_STATE_DIR: "/custom/state/minsky", XDG_STATE_HOME: "/custom/xdg-state" },
        "/Users/edobry"
      )
    ).toBe("/custom/state/minsky/sessions");
  });
});

describe("checkFilePathDenial — injected workspace roots (mt#2928 acceptance)", () => {
  it("classifies main-workspace vs session-workspace edits correctly under a mocked/temp repo root", () => {
    const mockMainWorkspace = MOCK_MAIN_WORKSPACE;
    const mockSessionRoot = "/opt/checkouts/minsky-fork-sessions";

    // Edit under the mocked main workspace, no conflict markers -> denied.
    const mainEdit = checkFilePathDenial(
      "Edit",
      `${mockMainWorkspace}/src/domain/session.ts`,
      fakeReadFile(CLEAN_CONTENT),
      mockMainWorkspace,
      mockSessionRoot
    );
    expect(mainEdit.denied).toBe(true);
    expect(mainEdit.reason).toContain(MAIN_WORKSPACE_BLOCKED_MSG);

    // Edit under the mocked session-workspace root -> allowed.
    const sessionEdit = checkFilePathDenial(
      "Edit",
      `${mockSessionRoot}/abc-123/src/domain/session.ts`,
      fakeReadFile(CLEAN_CONTENT),
      mockMainWorkspace,
      mockSessionRoot
    );
    expect(sessionEdit.denied).toBe(false);
  });

  it("session-workspace-root detection still works when derived from a different HOME (acceptance test)", () => {
    const derivedSessionRoot = deriveSessionWorkspaceRoot({}, "/home/someoneelse");
    const r = checkFilePathDenial(
      "Write",
      `${derivedSessionRoot}/task-456/new-file.ts`,
      undefined,
      MAIN_WORKSPACE,
      derivedSessionRoot
    );
    expect(r.denied).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// mt#5425 — Codex apply_patch payloads
// ---------------------------------------------------------------------------

describe("checkEditDenial — Codex apply_patch (mt#5425)", () => {
  const MAIN = MOCK_MAIN_WORKSPACE;
  const SESSIONS = MOCK_SESSIONS_ROOT;
  const SESSION = `${SESSIONS}/abc-123`;

  function patch(...headers: string[]): Record<string, unknown> {
    const body = headers.flatMap((h) => [h, "@@", "-old", "+new"]);
    return { command: ["*** Begin Patch", ...body, "*** End Patch"].join("\n") };
  }

  function decide(toolInput: Record<string, unknown>, cwd: string | undefined) {
    return checkEditDenial(
      CODEX_PATCH_TOOL,
      toolInput,
      cwd,
      fakeReadFile(CLEAN_CONTENT),
      MAIN,
      SESSIONS
    );
  }

  it("denies a patch updating an absolute main-workspace path", () => {
    const r = decide(patch(`*** Update File: ${MAIN}/README.md`), SESSION);
    expect(r.denied).toBe(true);
    expect(r.reason).toContain(MAIN_WORKSPACE_BLOCKED_MSG);
    expect(r.reason).toContain(`${MAIN}/README.md`);
  });

  it("allows a patch whose every target is in a session workspace", () => {
    const r = decide(
      patch(`*** Update File: ${SESSION}/src/a.ts`, `*** Add File: ${SESSION}/src/b.ts`),
      MAIN
    );
    expect(r.denied).toBe(false);
  });

  it("denies a mixed patch when one target is in the main workspace", () => {
    const r = decide(
      patch(`*** Update File: ${SESSION}/src/a.ts`, `*** Delete File: ${MAIN}/src/b.ts`),
      SESSION
    );
    expect(r.denied).toBe(true);
    expect(r.reason).toContain(`${MAIN}/src/b.ts`);
  });

  it("resolves a relative path against cwd: main cwd denies, session cwd allows", () => {
    expect(decide(patch("*** Update File: src/a.ts"), MAIN).denied).toBe(true);
    expect(decide(patch("*** Update File: src/a.ts"), SESSION).denied).toBe(false);
  });

  it("denies a rename whose Move to destination is in the main workspace", () => {
    const r = decide(
      patch(`*** Update File: ${SESSION}/src/a.ts\n*** Move to: ${MAIN}/src/a.ts`),
      SESSION
    );
    expect(r.denied).toBe(true);
    expect(r.reason).toContain(`${MAIN}/src/a.ts`);
  });

  it("denies absolute targets that reach the main workspace through `..` segments", () => {
    // SESSION is four levels below /opt: abc-123 -> sessions -> minsky -> state.
    const viaSession = `${SESSION}/../../../../checkouts/minsky-fork/README.md`;
    const viaSibling = "/opt/checkouts/other/../minsky-fork/README.md";
    expect(decide(patch(`*** Update File: ${viaSession}`), SESSION).denied).toBe(true);
    expect(decide(patch(`*** Update File: ${viaSibling}`), SESSION).denied).toBe(true);
    expect(
      checkEditDenial(
        "Edit",
        { file_path: viaSession },
        SESSION,
        fakeReadFile(CLEAN_CONTENT),
        MAIN,
        SESSIONS
      ).denied
    ).toBe(true);
  });

  it("allows a patch with no file headers (Codex rejects it before writing)", () => {
    expect(decide({ command: "not a patch" }, MAIN).denied).toBe(false);
    expect(decide({}, MAIN).denied).toBe(false);
  });

  it("collectEditTargets lists every header target, resolved against cwd", () => {
    const targets = collectEditTargets(
      CODEX_PATCH_TOOL,
      patch("*** Add File: x.ts", `*** Update File: ${MAIN}/y.ts\n*** Move to: z.ts`),
      SESSION
    );
    expect(targets).toEqual([`${SESSION}/x.ts`, `${MAIN}/y.ts`, `${SESSION}/z.ts`]);
  });
});

describe("checkEditDenial — NotebookEdit payloads (mt#6268)", () => {
  const MAIN = MOCK_MAIN_WORKSPACE;
  const SESSIONS = MOCK_SESSIONS_ROOT;
  const SESSION = `${SESSIONS}/abc-123`;

  // NotebookEdit names its file `notebook_path` and sends no `file_path`.
  function decide(toolName: string, path: string, content: string = CLEAN_CONTENT) {
    const toolInput =
      toolName === "NotebookEdit"
        ? { notebook_path: path, new_source: "x = 1", cell_id: "a1", edit_mode: "replace" }
        : { file_path: path, old_string: "a", new_string: "b" };
    return checkEditDenial(toolName, toolInput, SESSION, fakeReadFile(content), MAIN, SESSIONS);
  }

  it("denies a NotebookEdit in the main checkout with the message an Edit gets", () => {
    const path = `${MAIN}/notebooks/analysis.ipynb`;
    const r = decide("NotebookEdit", path);
    expect(r.denied).toBe(true);
    expect(r).toEqual(decide("Edit", path));
  });

  it("allows a NotebookEdit in a workspace", () => {
    expect(decide("NotebookEdit", `${SESSION}/notebooks/analysis.ipynb`).denied).toBe(false);
  });

  it("allows a NotebookEdit on a main-checkout file that holds conflict markers", () => {
    const r = decide("NotebookEdit", `${MAIN}/notebooks/analysis.ipynb`, CONFLICT_CONTENT);
    expect(r.denied).toBe(false);
  });

  it("allows an Edit in a workspace", () => {
    expect(decide("Edit", `${SESSION}/src/a.ts`).denied).toBe(false);
  });
});

describe("checkEditDenial — Claude tools unchanged (mt#5425)", () => {
  const MAIN = MOCK_MAIN_WORKSPACE;
  const SESSIONS = MOCK_SESSIONS_ROOT;

  it("Edit on a main-workspace file_path is denied", () => {
    const r = checkEditDenial(
      "Edit",
      { file_path: `${MAIN}/src/a.ts` },
      `${SESSIONS}/abc`,
      fakeReadFile(CLEAN_CONTENT),
      MAIN,
      SESSIONS
    );
    expect(r.denied).toBe(true);
  });

  it("Edit with a relative file_path is still allowed, not resolved against cwd", () => {
    const r = checkEditDenial(
      "Edit",
      { file_path: "src/a.ts" },
      MAIN,
      fakeReadFile(CLEAN_CONTENT),
      MAIN,
      SESSIONS
    );
    expect(r.denied).toBe(false);
  });

  it("Write into a session workspace is allowed, and a non-edit tool is ignored", () => {
    expect(
      checkEditDenial(
        "Write",
        { file_path: `${SESSIONS}/abc/a.ts` },
        MAIN,
        undefined,
        MAIN,
        SESSIONS
      ).denied
    ).toBe(false);
    expect(
      checkEditDenial("Read", { file_path: `${MAIN}/a.ts` }, MAIN, undefined, MAIN, SESSIONS).denied
    ).toBe(false);
  });
});
