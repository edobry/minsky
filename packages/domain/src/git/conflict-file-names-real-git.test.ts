/* eslint-disable custom/no-real-fs-in-tests -- real git repositories in temporary folders: only a real shell shows what it does with a file name (mt#6348) */
/**
 * Conflicting files whose names a shell or git's status output would change (mt#6348).
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { getSessionsDir } from "@minsky/shared/paths";
import { ConflictDetectionService } from "./conflict-detection";
import { execGitWithTimeout } from "../utils/git-exec";
import { GitService } from "../git";
import {
  createMergeConflictErrorMessage,
  createSessionPrBranchErrorMessage,
} from "../errors/enhanced-error-templates";
import { updateSessionImpl } from "../session/session-update-operations";
import { FakeSessionProvider } from "../session/fake-session-provider";
import { analyzeConflictFiles, autoResolveDeleteConflicts } from "./conflict-analysis-operations";
import { generateResolutionStrategies } from "./conflict-resolution-strategies";
import {
  createFormattingOnlyStrategy,
  createGeneralStrategy,
  generateAdvancedResolutionStrategiesImpl,
} from "./advanced-resolution-strategies";
import { ConflictType, FileConflictStatus } from "./conflict-detection-types";
import { commitFile, git, makeRepoWithOrigin, makeRoot } from "./test-utils/odd-names-repo";

// No slash, so each is one file. Git's plain status output puts the spaced ones into quotes.
const NAMES = ["with space.txt", "$(touch PWNED)", "fix(a)&b"];
const SESSION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-634800000003";

let root: string;
let originalXdgStateHome: string | undefined;

beforeEach(() => {
  root = makeRoot();
  originalXdgStateHome = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = root;
});

afterEach(() => {
  if (originalXdgStateHome === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = originalXdgStateHome;
  delete process.env.MT6348_MARK;
  rmSync(root, { recursive: true, force: true });
});

describe("unmerged paths from the index", () => {
  const changed = ["two words", "naïve", 'a"quote', "old -> new"];
  const removed = "gone";
  const added = "both added";
  const sharedDeletion = "both removed";
  const side = "other";
  const expected = [...changed, added, removed].sort();

  function divergentBranches(paths: string[]) {
    const { repo } = makeRepoWithOrigin(root);
    for (const path of [...paths, sharedDeletion]) commitFile(repo, path, "base\n", "base");
    git(repo, "checkout", "-b", side);
    git(repo, "rm", "--", sharedDeletion, ...paths.filter((path) => path === removed));
    commitFile(repo, added, "theirs\n", "their addition and deletions");
    for (const path of paths) {
      if (path !== removed) commitFile(repo, path, "theirs\n", "their change");
    }
    git(repo, "checkout", "main");
    git(repo, "rm", "--", sharedDeletion);
    commitFile(repo, added, "ours\n", "our addition and deletion");
    for (const path of paths) commitFile(repo, path, "ours\n", "our change");
    return repo;
  }

  it("resolves the old name of a rename/rename without staging other paths", async () => {
    const { repo } = makeRepoWithOrigin(root);
    const original = "a * old.md";
    const ours = "a new old.md";
    const theirs = "theirs.md";
    commitFile(repo, original, "unique original\n", "base");
    git(repo, "checkout", "-b", side);
    git(repo, "mv", original, theirs);
    commitFile(repo, added, "theirs\n", "rename one way");
    git(repo, "checkout", "main");
    git(repo, "mv", original, ours);
    commitFile(repo, added, "ours\n", "rename another way");

    const prediction = await ConflictDetectionService.predictConflicts(repo, side, "main");
    const message = await execGitWithTimeout("merge", "merge other", { workdir: repo }).then(
      () => "",
      (error: unknown) => String(error)
    );
    const before = git(repo, "status", "--porcelain", "-z").split("\0");
    expect(before).toContain(`DD ${original}`);
    expect(before).toContain(`AU ${ours}`);
    expect(before).toContain(`UA ${theirs}`);
    expect(before).toContain(`AA ${added}`);

    const remove = "git --literal-pathspecs rm -- 'a * old.md'";
    expect(prediction.conflictType).toBe(ConflictType.BOTH_DELETED);
    expect(prediction.userGuidance).toContain(remove);
    expect(prediction.recoveryCommands).toContain(remove);
    expect(prediction.recoveryCommands).toContain(`# Edit: ${added}`);
    expect(prediction.recoveryCommands).not.toContain(`# Edit: ${original}`);
    expect(prediction.recoveryCommands).not.toContain("git add .");
    expect(prediction.resolutionStrategies.map((strategy) => strategy.type)).toEqual(["manual"]);
    expect(prediction.resolutionStrategies.flatMap((strategy) => strategy.commands)).toContain(
      remove
    );
    const advanced = await generateAdvancedResolutionStrategiesImpl(repo, prediction.affectedFiles);
    expect(advanced.flatMap((strategy) => strategy.commands)).toContain(remove);
    expect(message).toContain(remove);
    expect(message).not.toContain(`code '${original}'`);

    expect(Bun.spawnSync(["sh", "-c", remove], { cwd: repo }).exitCode).toBe(0);
    expect(git(repo, "status", "--porcelain", "-z").split("\0")).toEqual(
      before.filter((entry) => entry !== `DD ${original}`)
    );
  });

  it("returns the literal names left unmerged after a refused merge", async () => {
    const repo = divergentBranches([...changed, removed]);

    const result = await ConflictDetectionService.mergeWithConflictPrevention(repo, side, "main", {
      skipConflictCheck: true,
    });

    expect(result.conflictedFiles?.sort()).toEqual(expected);
  });

  it("names each conflict in the merge error including the modified file left in the tree", async () => {
    const repo = divergentBranches([...changed, removed]);

    const message = await execGitWithTimeout("merge", "merge other", { workdir: repo }).then(
      () => "",
      (error: unknown) => String(error)
    );

    for (const path of expected) expect(message).toContain(`${path} (`);
    expect(message).toContain("gone (delete/modify conflict)");
    expect(message).not.toContain("tree. (");
    expect(message).not.toContain(sharedDeletion);
  });

  it("predicts the add/add conflict alone when both branches also removed a file", async () => {
    const repo = divergentBranches([]);

    const prediction = await ConflictDetectionService.predictConflicts(repo, side, "main");

    expect(prediction.hasConflicts).toBe(true);
    expect(prediction.affectedFiles.map((file) => file.path)).toEqual([added]);
    expect(Bun.spawnSync(["git", "merge", side], { cwd: repo }).exitCode).toBe(1);
    expect(git(repo, "status", "--porcelain", "-z")).toBe(`AA ${added}\0`);
  });
});

/** A repository stopped in a merge: each file deleted on `other` and changed on `main`. */
function makeDeleteConflicts(): string {
  const { repo } = makeRepoWithOrigin(root);
  for (const name of NAMES) commitFile(repo, name, "one\n", "add a file");
  git(repo, "checkout", "-b", "other");
  git(repo, "rm", "--", ...NAMES);
  git(repo, "commit", "-m", "delete them");
  git(repo, "checkout", "main");
  for (const name of NAMES) commitFile(repo, name, "two\n", "change a file");
  Bun.spawnSync(["git", "merge", "other"], { cwd: repo });
  return repo;
}

describe("conflicting files with names a shell reads as syntax", () => {
  it("are read by their own names and resolved, running nothing", async () => {
    const repo = makeDeleteConflicts();

    const files = await analyzeConflictFiles(repo);

    expect(existsSync(join(repo, "PWNED"))).toBe(false);
    expect(files.map((file) => file.path).sort()).toEqual([...NAMES].sort());
    for (const file of files) {
      expect(file.deletionInfo?.lastCommitHash).toBe(
        git(repo, "log", "-n", "1", "--format=%H", "--", file.path)
      );
    }

    await autoResolveDeleteConflicts(repo, files);

    expect(existsSync(join(repo, "PWNED"))).toBe(false);
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  it("are compared for a formatting-only conflict", async () => {
    const { repo } = makeRepoWithOrigin(root);
    const name = "fix(a)&b";
    commitFile(repo, name, "x = 1\n", "add");
    git(repo, "checkout", "-b", "other");
    commitFile(repo, name, "x =  2\n", "theirs");
    git(repo, "checkout", "main");
    commitFile(repo, name, "x=2\n", "ours");
    Bun.spawnSync(["git", "merge", "other"], { cwd: repo });

    const strategies = await generateAdvancedResolutionStrategiesImpl(repo, [
      { path: name, status: FileConflictStatus.MODIFIED_BOTH },
    ]);

    expect(JSON.stringify(strategies)).toContain("formatting");
  });
});

describe("commands suggested for a person to run", () => {
  it("name the file without running it", () => {
    const { repo } = makeRepoWithOrigin(root);
    const name = "$(touch PWNED)";
    commitFile(repo, name, "one\n", "add");
    const file = {
      path: name,
      status: FileConflictStatus.DELETED_BY_US,
      deletionInfo: { canAutoResolve: true } as never,
    };
    const suggested = [
      ...createGeneralStrategy([file]).commands,
      ...createFormattingOnlyStrategy([file]).commands,
      ...generateResolutionStrategies([file], ConflictType.DELETE_MODIFY).flatMap(
        (strategy) => strategy.commands
      ),
    ]
      .flatMap((command) => command.split("\n"))
      .filter((line) => /^(git (add|rm|checkout)|bunx prettier) /.test(line) && /PWNED/.test(line));

    expect(suggested.length).toBeGreaterThan(0);
    for (const line of suggested.filter((l) => l.startsWith("git "))) {
      Bun.spawnSync(["sh", "-c", line], { cwd: repo });
    }

    expect(existsSync(join(repo, "PWNED"))).toBe(false);
  });
});

describe("commands shown in error messages", () => {
  it("name the branch and the file without running them", () => {
    const name = "$(touch PWNED)";
    const messages = [
      createSessionPrBranchErrorMessage("pr/x", undefined, undefined, name),
      createMergeConflictErrorMessage("merge", [name], {}),
    ].join("\n");
    const shown = messages.match(/(git switch|code) '.*'/g) ?? [];

    expect(shown).toHaveLength(2);
    // `code` opens an editor; only what the shell makes of its argument matters here.
    for (const line of shown) {
      Bun.spawnSync(["sh", "-c", line.replace(/^code /, ": ")], { cwd: root });
    }

    expect(existsSync(join(root, "PWNED"))).toBe(false);
  });
});

describe("updating a session when a conflicting file's name holds a command", () => {
  it("predicts the conflict without running the command", async () => {
    // The name has no slash, so the path to write comes from the environment.
    const mark = join(root, "PWNED");
    process.env.MT6348_MARK = mark;
    const name = "$(touch $MT6348_MARK)";
    const { repo, origin } = makeRepoWithOrigin(root, join(getSessionsDir(), SESSION_ID));
    expect(repo.startsWith(root)).toBe(true);
    commitFile(repo, name, "one\n", "add");
    git(repo, "push", "origin", "main");
    git(repo, "checkout", "-b", "task/mt-6348");
    commitFile(repo, name, "two\n", "our change");
    git(repo, "checkout", "main");
    git(repo, "rm", "--", name);
    git(repo, "commit", "-m", "delete it");
    git(repo, "push", "origin", "main");
    git(repo, "checkout", "task/mt-6348");
    const sessionDB = new FakeSessionProvider({
      initialSessions: [
        {
          sessionId: SESSION_ID,
          repoName: "repo",
          repoUrl: origin,
          createdAt: new Date().toISOString(),
          branch: "task/mt-6348",
        } as never,
      ],
    });
    sessionDB.getSessionWorkdir = async () => repo;

    const failure = await updateSessionImpl(
      { sessionId: SESSION_ID, remote: "origin", noStash: true, noPush: true } as never,
      { sessionDB, gitService: new GitService(), getCurrentSession: async () => undefined }
    ).then(
      () => undefined,
      (error: unknown) => String(error)
    );

    expect(existsSync(mark)).toBe(false);
    expect(failure).toContain("conflicts detected");
    expect(failure).toContain(name);
  });
});
