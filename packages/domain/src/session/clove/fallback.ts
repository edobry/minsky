import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { safeShellQuote } from "@minsky/shared/exec";
import type { GitServiceInterface } from "../../git";
import type { FallbackPin } from "./checkout";
import { absent, create, owned, read, replaceOwner } from "./host";
import {
  type compareLiveCloveInputs,
  compareFallbackInputs,
  confirmFallbackHead,
  confirmFallbackTarget,
  confirmFallbackInputs,
} from "./completion";
import { commitId } from "./volume";
import { CloveStartError, type WorkspaceIdentity, type WorkspaceSetup } from "./workspace";

const ORDINARY = "ordinary";
const PENDING = "pending";
const VERIFY = "verification";
const RECORD = "minsky-fallback.json";
const receipt = z.strictObject({
  id: z.string().min(1),
  source: z.literal(ORDINARY),
  ready: z.boolean(),
  reason: z.string().regex(/^[a-z][a-z0-9-]*$/),
  commit: commitId.optional(),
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
  return (setup: WorkspaceSetup, commit?: string) => {
    const next = receipt.parse({
      id,
      ...setup,
      ...(commit && commitId.safeParse(commit).success ? { commit } : {}),
    });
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

export interface FallbackChecks {
  files: FallbackFiles;
  verifyHead(dir: string, target: WorkspaceIdentity): Promise<void>;
  verifyTarget(dir: string, target: WorkspaceIdentity): Promise<void>;
  verify(dir: string, target: WorkspaceIdentity): Promise<void>;
}

// There is no reusable installation on a failed ordinary clone. Always run both installers,
// even if the checkout has no image-compatible tree to compare or HEAD did not move.
const repairOnly: typeof compareLiveCloveInputs = async () => "unsupported-install";

const checks: FallbackChecks = {
  files: local,
  verifyHead: confirmFallbackHead,
  verifyTarget: confirmFallbackTarget,
  verify: confirmFallbackInputs,
};

/**
 * Claim every opted-in ordinary clone before update, including a previously
 * healthy one. The existing update owns the stash, installers and compile.
 * Only a known failure can be repaired. Never take over a pending operation.
 */
export function fallbackRepair(id: string, dir: string, io: FallbackChecks = checks) {
  const { files } = io;
  const state = readFallbackSetup(id, dir, files);
  if (!state) return;
  if (!state.ready && !["install", "nested", "compile"].includes(state.reason)) {
    throw new Error("Cannot repair an interrupted or unverified fallback workspace");
  }
  const path = marker(dir);
  const stored = receipt.parse(JSON.parse(files.read(path) ?? ""));
  const previous = {
    id,
    ...state,
    ...(stored.commit ? { commit: stored.commit } : {}),
  };
  const pending = { ...previous, ready: false, reason: PENDING };
  // A failed refresh may have partially replaced the private installation.
  // A retry must install again even if Git reports no new commits.
  const retry = state.ready ? { ...pending, reason: "install" } : previous;
  function confirm(expected: typeof previous) {
    const raw = files.read(path);
    if (!raw || !Bun.deepEquals(receipt.parse(JSON.parse(raw)), expected)) {
      throw new Error("Fallback workspace changed during repair");
    }
    return dir;
  }
  async function verifyTarget(input: WorkspaceIdentity) {
    if (input.id !== id || input.logicalPath !== dir) throw new Error("Unexpected fallback path");
    await io.verifyTarget(dir, input);
    confirm(previous);
  }
  return {
    resume: async () => confirm(previous),
    verifyTarget,
    verifyInputs: async (input: WorkspaceIdentity) => io.verify(dir, input),
    compare: state.ready ? compareFallbackInputs : repairOnly,
    async begin(input: WorkspaceIdentity) {
      await verifyTarget(input);
      files.replace(path, previous, pending);
      let active = true;
      const confirmOwner = async () => {
        if (!active) throw new Error("Fallback repair has ended");
        return confirm(pending);
      };
      return {
        wasReady: previous.ready,
        ...((!previous.ready || !previous.commit) && { needsInstall: true as const }),
        installedCommit: previous.commit ?? input.commit,
        confirmOwner,
        release() {
          active = false;
        },
        async verifyInputs(identity: WorkspaceIdentity) {
          await confirmOwner();
          await io.verify(dir, identity);
        },
        async verify(identity: WorkspaceIdentity) {
          await confirmOwner();
          await io.verify(dir, identity);
        },
        async finishUnready(commit: string) {
          await confirmOwner();
          await io.verifyHead(dir, { ...input, commit });
          files.replace(path, pending, retry);
        },
        async complete(commit: string) {
          await confirmOwner();
          await io.verify(dir, { ...input, commit });
          files.replace(path, pending, {
            ...previous,
            ready: true,
            reason: "verified",
            commit,
          });
        },
      };
    },
  };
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
