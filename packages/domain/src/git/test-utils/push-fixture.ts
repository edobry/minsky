/**
 * A clone whose pushes run a `pre-push` hook that the test controls (mt#3881).
 *
 * The hook stands in for `.husky/pre-push`: it records each process it starts, then waits until the
 * test lets it go. The remote is a bare repository beside the clone, so nothing reaches a network.
 * Real git, processes and files are the point: what a push leaves behind cannot be faked.
 */
import { execFileSync } from "child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

export const BRANCH = "task/x";

export interface PushFixture {
  root: string;
  work: string;
  remote: string;
  /** One line per hook run: the hook's own pid. */
  hookRuns: string;
  /** One line per process a hook run started below itself. */
  hookChildren: string;
  /** Hooks wait until this file exists. */
  letGo: string;
}

const MARKER_DIRECTORY = ".minsky-push";
const fixtures: PushFixture[] = [];

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"] })
    .toString()
    .trim();
}

export async function makePushFixture(): Promise<PushFixture> {
  const root = await mkdtemp(join(tmpdir(), "minsky-push-lifecycle-"));
  const work = join(root, "work");
  const remote = join(root, "remote.git");
  const hooks = join(root, "hooks");
  const fixture: PushFixture = {
    root,
    work,
    remote,
    hookRuns: join(root, "hook-runs"),
    hookChildren: join(root, "hook-children"),
    letGo: join(root, "let-go"),
  };
  await mkdir(hooks);
  const hook = join(hooks, "pre-push");
  await writeFile(
    hook,
    [
      "#!/bin/sh -e",
      `(while [ ! -e '${fixture.letGo}' ]; do sleep 0.1; done) &`,
      `echo $! >> '${fixture.hookChildren}'`,
      `echo $$ >> '${fixture.hookRuns}'`,
      "wait",
      // Under `-e` a push without anybody to read this would fail here, after all its work.
      "echo 'Tests passed'",
      "",
    ].join("\n")
  );
  await chmod(hook, 0o755);
  git(root, "init", "--bare", "-b", "main", remote);
  git(root, "init", "-b", BRANCH, work);
  git(work, "config", "user.email", "test@example.com");
  git(work, "config", "user.name", "Test");
  git(work, "config", "commit.gpgsign", "false");
  git(work, "config", "core.hooksPath", hooks);
  git(work, "commit", "--allow-empty", "-m", "first");
  git(work, "remote", "add", "origin", remote);
  fixtures.push(fixture);
  return fixture;
}

export function pidsIn(path: string): number[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map(Number);
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function until(
  what: string,
  condition: () => boolean,
  limitMs = 20_000
): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    await Bun.sleep(20);
  }
}

export const hookRunning = (fixture: PushFixture, runs = 1) =>
  until("the hook runs", () => pidsIn(fixture.hookRuns).length >= runs);

/** Lets the running hooks and all later ones end. */
export function letHooksGo(fixture: PushFixture): void {
  writeFileSync(fixture.letGo, "");
}

/** Processes of any hook run that are still there. */
export function survivors(fixture: PushFixture): number[] {
  return [...pidsIn(fixture.hookRuns), ...pidsIn(fixture.hookChildren)].filter(isAlive);
}

export function remoteHead(fixture: PushFixture): string | null {
  try {
    return git(fixture.remote, "rev-parse", "--verify", `refs/heads/${BRANCH}`);
  } catch {
    return null;
  }
}

export const markerDirectory = (fixture: PushFixture) =>
  join(fixture.work, ".git", MARKER_DIRECTORY);

/** The fixture's marker files, which exist only while a push is claimed. */
export function markers(fixture: PushFixture): string[] {
  const directory = markerDirectory(fixture);
  if (!existsSync(directory)) return [];
  return readdirSync(directory).map((name) => join(directory, name));
}

/**
 * The marker itself, `<name>.json`. Its lock (`<name>.json.lock`) and the draft that is written in
 * full and then put in its place (`<name>.json.<token>`) lie in the same folder.
 */
const isMarkerFile = (path: string) => path.endsWith(".json");

function namesPush(markerPath: string): boolean {
  try {
    const marker = JSON.parse(readFileSync(markerPath, "utf8")) as { command?: { pid?: unknown } };
    return typeof marker.command?.pid === "number";
  } catch {
    // intentional-swallow: a marker that was removed since the folder was listed names no push.
    return false;
  }
}

/**
 * The starter of the running push has written the push's own process into the marker. A running
 * hook does not show that: the starter records the push only after it has started it. A draft
 * does not show it either: a starter killed before the draft took the marker's place leaves a
 * marker that names no push.
 */
export function markerNamesPush(fixture: PushFixture): boolean {
  return markers(fixture).filter(isMarkerFile).some(namesPush);
}

export const pushRecorded = (fixture: PushFixture) =>
  until("the marker names the running push", () => markerNamesPush(fixture));

/** Lets every hook go, waits for its processes to end, and removes the files. */
export async function removePushFixtures(): Promise<void> {
  for (const fixture of fixtures.splice(0)) {
    letHooksGo(fixture);
    await until("the hooks end", () => survivors(fixture).length === 0).catch(() => undefined);
    await rm(fixture.root, { recursive: true, force: true });
  }
}
