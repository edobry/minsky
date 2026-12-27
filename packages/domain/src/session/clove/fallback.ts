import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { safeShellQuote } from "@minsky/shared/exec";
import type { GitServiceInterface } from "../../git";
import type { FallbackPin } from "./checkout";
import { absent, create, owned, read, replaceOwner } from "./host";
import { CloveStartError, type WorkspaceSetup } from "./workspace";

const ORDINARY = "ordinary";
const PENDING = "pending";
const VERIFY = "verification";
const RECORD = "minsky-fallback.json";
const receipt = z.strictObject({
  id: z.string().min(1),
  source: z.literal(ORDINARY),
  ready: z.boolean(),
  reason: z.string().regex(/^[a-z][a-z0-9-]*$/),
});
const failures = new Set([PENDING, VERIFY, "compile", "nested", "install", "target"]);

/** The marker belongs to one independent clone. It is never checked out from a branch. */
export interface FallbackFiles {
  read(path: string): string | undefined;
  create(path: string, contents: string): void;
  replace(path: string, expected: unknown, next: unknown): void;
}

const local: FallbackFiles = {
  read(path) {
    const dir = dirname(path);
    const git = lstatSync(dir, { throwIfNoEntry: false });
    // An existing linked worktree uses a gitfile and cannot be a pilot fallback.
    if (!git || git.isFile()) return;
    if (!git.isDirectory() || !absent(`${path}.next`)) throw new Error("Uncertain fallback state");
    if (absent(path)) return;
    owned(dir, "dir");
    return read(path);
  },
  create(path, contents) {
    owned(dirname(path), "dir");
    create(path, contents);
  },
  replace(path, expected, next) {
    owned(dirname(path), "dir");
    replaceOwner(path, expected, next);
  },
};

function marker(dir: string) {
  return join(dir, ".git", RECORD);
}

/** Claim before inserting the workspace row. A crash anywhere in setup leaves a refusal. */
export function beginFallback(id: string, dir: string, files: FallbackFiles = local) {
  const path = marker(dir);
  const pending = { id, source: ORDINARY, ready: false, reason: PENDING };
  files.create(path, JSON.stringify(pending));
  return (setup: WorkspaceSetup) => {
    const next = receipt.parse({ id, ...setup });
    if (next.ready === failures.has(next.reason)) throw new Error("Invalid fallback state");
    files.replace(path, pending, next);
  };
}

export function readFallbackSetup(
  id: string,
  dir: string,
  files: Pick<FallbackFiles, "read"> = local
): WorkspaceSetup | undefined {
  try {
    const raw = files.read(marker(dir));
    if (raw === undefined) return;
    const state = receipt.parse(JSON.parse(raw));
    if (state.id !== id || state.ready === failures.has(state.reason)) {
      throw new Error("Unexpected fallback receipt");
    }
    return { source: ORDINARY, ready: state.ready, reason: state.reason };
  } catch {
    // intentional-swallow: refuse unknown state without forwarding filesystem diagnostics.
    return { source: ORDINARY, ready: false, reason: VERIFY };
  }
}

/** Recheck the actual clone AND the reference's current advertisement across the handoff. */
export async function confirmFallbackPin(
  pin: FallbackPin,
  dir: string,
  git: Pick<GitServiceInterface, "execInRepository">
) {
  const { target } = pin;
  const expectRef = async (command: string, value: string) => {
    if ((await git.execInRepository(dir, command)).trimEnd() !== value) {
      throw new Error("Unexpected ordinary checkout");
    }
  };
  try {
    await expectRef("git remote get-url --all origin", target.repository);
    await expectRef("git remote get-url --push --all origin", target.repository);
    await expectRef("git symbolic-ref HEAD", `refs/heads/${target.branchName}`);
    await expectRef("git rev-parse --verify HEAD", target.commit);
    await expectRef("git rev-parse --verify refs/remotes/origin/main", target.main);
    if (target.recoverFromRemoteBranch) {
      const ref = safeShellQuote(`refs/remotes/origin/${target.branchName}`);
      await expectRef(`git rev-parse --verify ${ref}`, target.commit);
    }
    await pin.confirm();
  } catch {
    throw new CloveStartError(target.id, "stopped", "target");
  }
}
