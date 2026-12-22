/* eslint-disable custom/no-real-fs-in-tests -- the behavior under test is what lands on disk and what git says about it; a per-test mkdtemp keeps the rule's fixed-path race from applying. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { plan, run, type Options } from "./local-copy";
import { lock, readStatus, staleness, writeMarker } from "./local-copy-folders";
import { cpCopier, removeTree, type Copier } from "./local-copy-fs";
import { SKIPPED_DIR_NAMES, type Source } from "./local-copy-sources";
import { git, inspectWorkspace } from "./local-copy-workspace";

const SOURCES: readonly Source[] = [
  { path: "history", required: true },
  { path: "design", required: false },
];
const IDENTITY = [
  ...["-c", "user.name=t", "-c", "user.email=t@example.invalid"],
  ...["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"],
];

let root: string;
let home: string;
let dest: string;
let workspace: string;
/** Stands in for GitHub: a bare repository that the GitHub address is rewritten to. */
let github: string;
const GITHUB_URL = "https://github.com/example/repo.git";

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}
const read = (path: string): string => String(readFileSync(path, "utf8"));
const day = (date: number): Date => new Date(2026, 0, date, 12);

function options(date: number, extra: Partial<Options> = {}): Options {
  return { home, dest, keep: 7, sources: SOURCES, repositories: [], now: day(date), ...extra };
}

const g = (dir: string, ...args: string[]): Promise<string> => git(dir, [...IDENTITY, ...args]);

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "local-copy-"));
  home = join(root, "home");
  dest = join(root, "copies");
  workspace = join(home, ".local/state/minsky/sessions/ws-1");
  github = join(root, "github.git");
  write(join(home, "history/a.jsonl"), "one\n");
  write(join(home, "history/project/node_modules/dep/index.js"), "installed\n");
  write(join(home, "history/project/b.jsonl"), "two\n");

  mkdirSync(workspace, { recursive: true });
  await g(workspace, "init", "--quiet", "--initial-branch=main");
  write(join(workspace, "tracked.txt"), "base\n");
  write(join(workspace, ".gitignore"), "dist/\n.minsky/sessions/\n");
  await g(workspace, "add", "-A");
  await g(workspace, "commit", "--quiet", "-m", "base");
  await git(root, ["init", "--bare", "--quiet", "--initial-branch=main", github]);
  await g(workspace, "remote", "add", "origin", GITHUB_URL);
  await g(workspace, "config", `url.${github}.insteadOf`, GITHUB_URL);
  await g(workspace, "push", "--quiet", "origin", "main");
});

afterEach(() => removeTree(root));

/** What someone has who lost this Mac: a new clone of GitHub and nothing else. */
async function freshClone(): Promise<string> {
  const restored = join(root, "restored");
  await git(root, ["clone", "--quiet", "--no-local", github, restored]);
  return restored;
}

/** A workspace with a stash, a local commit, a staged and unstaged edit and new files. */
async function dirty(): Promise<void> {
  write(join(workspace, "tracked.txt"), "stashed\n");
  await g(workspace, "stash", "--quiet");
  write(join(workspace, "committed.txt"), "local only\n");
  await g(workspace, "add", "committed.txt");
  await g(workspace, "commit", "--quiet", "-m", "local");
  write(join(workspace, "tracked.txt"), "staged\n");
  await g(workspace, "add", "tracked.txt");
  write(join(workspace, "tracked.txt"), "staged\nunstaged\n");
  write(join(workspace, "new/file.txt"), "untracked\n");
  write(join(workspace, "node_modules/x.js"), "installed\n");
  write(join(workspace, "dist/out.js"), "built\n");
  write(join(workspace, ".minsky/sessions/s/handoff.md"), "notes\n");
}

const copyOf = (date: number): string => join(dest, `daily-2026-01-0${date}`);

describe("a good run", () => {
  test("saves what exists only here, and it can be restored from the copy", async () => {
    await dirty();
    const before = await inspectWorkspace(workspace);
    const refsBefore = await git(workspace, ["for-each-ref"]);

    const { status, folder } = await run(options(1));

    expect(status.problems).toEqual([]);
    expect(status.lastResult).toBe("good");
    expect(folder).toBe(copyOf(1));
    expect(statSync(copyOf(1)).mode & 0o777).toBe(0o700);
    expect(read(join(copyOf(1), "folders/history/project/b.jsonl"))).toBe("two\n");
    expect(existsSync(join(copyOf(1), "folders/history/project/node_modules"))).toBe(false);
    expect(status.notes).toContain("~/design is missing");

    const saved = join(copyOf(1), "workspaces/ws-1");
    expect(read(join(saved, "untracked/new/file.txt"))).toBe("untracked\n");
    expect(read(join(saved, "session-notes/s/handoff.md"))).toBe("notes\n");
    expect(existsSync(join(saved, "untracked/node_modules"))).toBe(false);
    expect(existsSync(join(saved, "untracked/dist"))).toBe(false);

    const restored = await freshClone();
    await git(restored, [
      "fetch",
      "--quiet",
      join(saved, "commits.bundle"),
      "refs/saved/*:refs/saved/*",
    ]);
    const info = JSON.parse(read(join(saved, "info.json")));
    await git(restored, ["checkout", "--quiet", "--detach", info.head]);
    await git(restored, ["apply", join(saved, "changes.patch")]);
    expect(read(join(restored, "tracked.txt"))).toBe("staged\nunstaged\n");
    expect(read(join(restored, "committed.txt"))).toBe("local only\n");
    expect(await git(restored, ["show", "refs/saved/stash/0:tracked.txt"])).toBe("stashed\n");
    expect(read(join(saved, "staged.patch"))).toContain("+staged");

    // The workspace was only read.
    expect((await inspectWorkspace(workspace)).fingerprint).toBe(before.fingerprint);
    expect(await git(workspace, ["for-each-ref"])).toBe(refsBefore);
  });

  test("saves nothing for a clean workspace, and copies a leftover folder whole", async () => {
    write(join(home, ".local/state/minsky/sessions/leftover/.minsky/note"), "kept\n");
    const { status } = await run(options(1));
    expect(status.lastResult).toBe("good");
    expect(existsSync(join(copyOf(1), "workspaces/ws-1"))).toBe(false);
    expect(read(join(copyOf(1), "workspaces/leftover/.minsky/note"))).toBe("kept\n");
  });

  test("a remote-tracking ref whose object is gone does not fail the workspace", async () => {
    write(join(workspace, ".git/refs/remotes/origin/HEAD"), `${"1".repeat(40)}\n`);
    await dirty();
    const { status } = await run(options(1));
    expect(status.lastResult).toBe("good");
    expect(status.notes.filter((note) => note.includes("ws-1"))).toEqual([]);
    expect(existsSync(join(copyOf(1), "workspaces/ws-1/commits.bundle"))).toBe(true);
  });

  test("a repository git cannot read is copied whole and noted", async () => {
    writeFileSync(join(workspace, ".git/HEAD"), "garbage\n");
    const { status } = await run(options(1));
    expect(status.lastResult).toBe("good");
    expect(status.notes.join()).toContain("ws-1 copied whole");
    expect(read(join(copyOf(1), "workspaces/ws-1.whole/tracked.txt"))).toBe("base\n");
  });

  test("the dry run reports a missing workspaces folder instead of crashing", async () => {
    removeTree(join(home, ".local/state/minsky/sessions"));
    expect((await plan(options(1))).join("\n")).toContain("Workspaces: cannot be read");
  });

  test("the dry run writes nothing", async () => {
    await dirty();
    const output = (await plan(options(1))).join("\n");
    expect(output).toContain("ws-1: 1 uncommitted, 1 untracked, 3 commits not in main");
    expect(output).toContain("~/history: 2 files, 1 folders left out");
    expect(output).toContain("minsky-eval-runs");
    expect(existsSync(dest)).toBe(false);
  });
});

describe("a checkout outside the workspaces folder", () => {
  const listed = [{ path: "checkout", required: true }];

  test("is saved like a workspace, and so is its linked worktree", async () => {
    const checkout = join(home, "checkout");
    const linked = join(root, "linked");
    await git(root, ["clone", "--quiet", "--no-local", workspace, checkout]);
    await git(checkout, ["remote", "set-url", "origin", GITHUB_URL]);
    await g(checkout, "worktree", "add", "--quiet", "-b", "side", linked);
    write(join(checkout, "loose.txt"), "main checkout\n");
    write(join(linked, "side.txt"), "committed in the worktree\n");
    await g(linked, "add", "side.txt");
    await g(linked, "commit", "--quiet", "-m", "side");
    write(join(linked, "tracked.txt"), "edited in the worktree\n");

    const { status } = await run(options(1, { repositories: listed }));

    expect(status.problems).toEqual([]);
    expect(status.notes.filter((note) => note.includes("copied whole"))).toEqual([]);
    const saved = join(copyOf(1), "repositories");
    expect(read(join(saved, "checkout/untracked/loose.txt"))).toBe("main checkout\n");
    expect(read(join(saved, "checkout.worktree-1/changes.patch"))).toContain(
      "+edited in the worktree"
    );
    const bundle = join(saved, "checkout.worktree-1/commits.bundle");
    await git(workspace, ["bundle", "verify", "--quiet", bundle]);
    expect(await git(workspace, ["bundle", "list-heads", bundle])).toContain("refs/saved/head");
  });

  test("a missing one that is required is not a good copy", async () => {
    const { status } = await run(options(1, { repositories: listed }));
    expect(status.lastResult).toBe("incomplete");
    expect(status.problems.join()).toContain("~/checkout is missing");
  });
});

/** Fails with `reason` once the path being copied contains `marker`, after writing part of it. */
function failingOn(marker: string, reason: string): Copier {
  return async (sources, target) => {
    if (!sources.some((source) => source.includes(marker))) return cpCopier(sources, target);
    write(join(target, "half-written"), "partial");
    throw new Error(reason);
  };
}

describe("a run that cannot finish", () => {
  for (const reason of ["cp exited 1: interrupted", "cp: No space left on device"]) {
    test(`keeps the last good copy and reports no success: ${reason}`, async () => {
      await run(options(1, { keep: 1 }));
      const { status, folder } = await run(
        options(2, { keep: 1, copy: failingOn("history", reason) })
      );

      expect(status.lastResult).toBe("incomplete");
      expect(status.problems.join()).toContain(reason);
      expect(status.lastGoodFolder).toBe("daily-2026-01-01");
      expect(folder).toContain("incomplete-2026-01-02");
      expect(existsSync(copyOf(1))).toBe(true);
      expect(existsSync(copyOf(2))).toBe(false);
      expect(readStatus(dest)?.lastResult).toBe("incomplete");
    });
  }

  test("only the newest incomplete copy stays, and a good run clears it", async () => {
    const copy = failingOn("history", "boom");
    await run(options(1, { copy }));
    await run(options(2, { copy }));
    const names = () => readdirSync(dest).filter((name) => name.startsWith("incomplete-"));
    expect(names()).toEqual(["incomplete-2026-01-02-120000"]);
    await run(options(3));
    expect(names()).toEqual([]);
  });

  test("a second run of the same day that fails leaves the first one in place", async () => {
    await run(options(1));
    write(join(home, "history/a.jsonl"), "changed\n");
    await run(options(1, { copy: failingOn("history", "boom") }));
    expect(read(join(copyOf(1), "folders/history/a.jsonl"))).toBe("one\n");
    await run(options(1));
    expect(read(join(copyOf(1), "folders/history/a.jsonl"))).toBe("changed\n");
    expect(readdirSync(dest).filter((name) => name.startsWith("."))).toEqual([]);
  });

  test("a copy that fails once is taken again from the start", async () => {
    let failed = false;
    const copy: Copier = async (sources, target) => {
      if (!failed) {
        failed = true;
        throw new Error("cp: vanished: No such file or directory");
      }
      await cpCopier(sources, target);
    };
    expect((await run(options(1, { copy }))).status.lastResult).toBe("good");
  });

  test("a missing required folder is not a good copy", async () => {
    removeTree(join(home, "history"));
    const { status } = await run(options(1));
    expect(status.lastResult).toBe("incomplete");
  });
});

describe("a workspace that changes during the copy", () => {
  test("once: it is taken again and holds the later content", async () => {
    await dirty();
    let calls = 0;
    const hooks = {
      afterWrite: (dir: string) => {
        if (calls++ === 0) appendFileSync(join(dir, "new/file.txt"), "later\n");
      },
    };
    const { status } = await run(options(1, { hooks }));
    expect(status.lastResult).toBe("good");
    expect(calls).toBe(2);
    expect(read(join(copyOf(1), "workspaces/ws-1/untracked/new/file.txt"))).toBe(
      "untracked\nlater\n"
    );
  });

  test("every time: the run is not reported as good", async () => {
    await dirty();
    const hooks = {
      afterWrite: (dir: string) => appendFileSync(join(dir, "new/file.txt"), "more\n"),
    };
    const { status } = await run(options(1, { hooks }));
    expect(status.lastResult).toBe("incomplete");
    expect(status.problems.join()).toContain("changed during");
  });
});

describe("removal", () => {
  test("keeps the stated number and removes only folders it can prove it made", async () => {
    mkdirSync(join(dest, "daily-2020-01-01"), { recursive: true });
    write(join(dest, "daily-2020-01-02/.local-copy.json"), "{}");
    await run(options(1, { keep: 2 }));
    // A copy of a real one carries its marker but not its identity.
    cpSync(copyOf(1), join(dest, "daily-2020-01-03"), { recursive: true });
    // A link to an owned folder elsewhere.
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    writeMarker(elsewhere, true);
    symlinkSync(elsewhere, join(dest, "daily-2020-01-04"));
    // Read-only folders must not stop an owned copy from being removed.
    mkdirSync(join(copyOf(1), "readonly/inner"), { recursive: true });
    chmodSync(join(copyOf(1), "readonly"), 0o500);

    await run(options(2, { keep: 2 }));
    await run(options(3, { keep: 2 }));

    expect(
      readdirSync(dest)
        .filter((name) => name.startsWith("daily-"))
        .sort()
    ).toEqual([
      "daily-2020-01-01",
      "daily-2020-01-02",
      "daily-2020-01-03",
      "daily-2020-01-04",
      "daily-2026-01-02",
      "daily-2026-01-03",
    ]);
    expect(existsSync(elsewhere)).toBe(true);
  });

  test("refuses a destination inside what it copies", async () => {
    await expect(run(options(1, { dest: join(home, "history/copies") }))).rejects.toThrow(
      "inside history"
    );
  });
});

describe("noticing a missed day", () => {
  test("is quiet after a good run and speaks up when it is old, absent or gone", async () => {
    expect(staleness(dest, 30, day(1))).toContain("no good copy");
    await run(options(1));
    expect(staleness(dest, 30, day(2))).toBeNull();
    await run(options(2, { copy: failingOn("history", "boom") }));
    expect(staleness(dest, 30, day(3))).toContain("48 hours old");
    removeTree(copyOf(1));
    expect(staleness(dest, 30, day(1))).toContain("is gone");
  });

  test("a status that names no good folder is not taken as a good copy", async () => {
    await run(options(1));
    const path = join(dest, "status.json");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(read(path)), lastGoodFolder: null }));
    expect(staleness(dest, 30, day(1))).toContain("names no good copy");
  });

  test("a second run is refused while one holds the lock", async () => {
    mkdirSync(dest, { recursive: true });
    const release = lock(dest);
    await expect(run(options(1))).rejects.toThrow("another run");
    release();
    writeFileSync(join(dest, ".lock"), "999999999");
    expect((await run(options(1))).status.lastResult).toBe("good");
  });

  test("dependency folders are the only thing skipped by name", () => {
    expect([...SKIPPED_DIR_NAMES]).toEqual(["node_modules", ".venv"]);
  });
});

describe("a workspace that goes away", () => {
  const sessions = (): string => join(home, ".local/state/minsky/sessions");

  test("deleted between listing and copying: left out, named, and the copy is good", async () => {
    await dirty();
    for (const name of ["a1", "a2", "a3", "a4", "a5", "z9"]) {
      write(join(sessions(), name, "note.txt"), "leftover\n");
    }
    // The copy of the first entry removes a repository and a leftover folder listed after it.
    const copy: Copier = async (sources, target) => {
      if (sources.some((source) => source.endsWith("/a1"))) {
        removeTree(workspace);
        removeTree(join(sessions(), "z9"));
      }
      await cpCopier(sources, target);
    };

    const { status } = await run(options(1, { copy }));

    expect(status.problems).toEqual([]);
    expect(status.lastResult).toBe("good");
    expect(status.notes).toContain("workspace ws-1 was deleted during the run, left out");
    expect(status.notes).toContain("workspace z9 was deleted during the run, left out");
    expect(existsSync(join(copyOf(1), "workspaces/z9"))).toBe(false);
    expect(existsSync(join(copyOf(1), "workspaces/ws-1"))).toBe(false);
    expect(read(join(copyOf(1), "workspaces/a5/note.txt"))).toBe("leftover\n");
  });

  for (const [name, recreate] of [
    ["is removed", false],
    ["is removed and made again", true],
  ] as const) {
    test(`the whole sessions folder ${name}: not a good copy, the older one stays`, async () => {
      for (const leftover of ["a1", "a2", "a3", "a4", "a5", "z9"]) {
        write(join(sessions(), leftover, "note.txt"), "leftover\n");
      }
      await run(options(1, { keep: 1 }));
      const copy: Copier = async (sources, target) => {
        await cpCopier(sources, target);
        if (sources.some((source) => source.endsWith("/a1") || source.includes("/a1/"))) {
          removeTree(sessions());
          if (recreate) mkdirSync(sessions());
        }
      };

      const { status } = await run(options(2, { keep: 1, copy }));

      expect(status.lastResult).toBe("incomplete");
      expect(status.problems.join()).toContain("the workspaces folder");
      expect(status.lastGoodFolder).toBe("daily-2026-01-01");
      expect(existsSync(join(copyOf(1), "workspaces/z9/note.txt"))).toBe(true);
    });
  }

  test("being deleted: left out and named, in the dry run too", async () => {
    write(join(sessions(), "gone.deleting/half.txt"), "half\n");
    const line = "workspace gone.deleting is being deleted, left out";

    expect((await plan(options(1))).join("\n")).toContain(line);
    const { status } = await run(options(1));

    expect(status.lastResult).toBe("good");
    expect(status.notes).toContain(line);
    expect(existsSync(join(copyOf(1), "workspaces/gone.deleting"))).toBe(false);
  });

  test("still there but unreadable: the copy is incomplete", async () => {
    const locked = join(sessions(), "locked");
    write(join(locked, "note.txt"), "x\n");
    chmodSync(locked, 0o000);
    try {
      const { status } = await run(options(1));
      expect(status.lastResult).toBe("incomplete");
      expect(status.problems.join()).toContain("workspace locked");
    } finally {
      chmodSync(locked, 0o700);
    }
  });
});

describe("a branch that is gone from GitHub without having been merged", () => {
  const FEATURE = "pushed, then deleted\n";

  /** Push a branch, then delete it on "GitHub". The workspace keeps its tracking ref. */
  async function pushThenDelete(): Promise<void> {
    await g(workspace, "checkout", "--quiet", "-b", "feature");
    write(join(workspace, "feature.txt"), FEATURE);
    await g(workspace, "add", "feature.txt");
    await g(workspace, "commit", "--quiet", "-m", "feature");
    await g(workspace, "push", "--quiet", "origin", "feature");
    await git(github, ["branch", "--quiet", "-D", "feature"]);
    expect(await git(workspace, ["rev-parse", "refs/remotes/origin/feature"])).toBeTruthy();
  }

  /** Follow the restore instructions on a fresh clone of GitHub. */
  async function restore(): Promise<{ restored: string; needs: string[] }> {
    const saved = join(copyOf(1), "workspaces/ws-1");
    const restored = await freshClone();
    await git(restored, [
      "fetch",
      "--quiet",
      join(saved, "commits.bundle"),
      "refs/saved/*:refs/saved/*",
    ]);
    return { restored, needs: JSON.parse(read(join(saved, "info.json"))).bundleNeeds };
  }

  test("its commits are saved", async () => {
    await pushThenDelete();
    const main = (await git(workspace, ["rev-parse", "main"])).trim();

    expect((await run(options(1))).status.lastResult).toBe("good");

    const { restored, needs } = await restore();
    expect(await git(restored, ["show", "refs/saved/head:feature.txt"])).toBe(FEATURE);
    expect(needs).toEqual([main]);
  });

  test("with a local commit on top, the bundle still restores", async () => {
    await pushThenDelete();
    const main = (await git(workspace, ["rev-parse", "main"])).trim();
    write(join(workspace, "local.txt"), "never pushed\n");
    await g(workspace, "add", "local.txt");
    await g(workspace, "commit", "--quiet", "-m", "local");

    expect((await run(options(1))).status.lastResult).toBe("good");

    const { restored, needs } = await restore();
    expect(await git(restored, ["show", "refs/saved/head:local.txt"])).toBe("never pushed\n");
    expect(await git(restored, ["show", "refs/saved/head:feature.txt"])).toBe(FEATURE);
    expect(needs).toEqual([main]);
  });
});
