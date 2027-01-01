#!/usr/bin/env bun
import "reflect-metadata";
import {
  appendFileSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { absent, owned } from "@minsky/domain/session/clove/host";
import { CLOVE_SHA256, digest, generationPaths } from "@minsky/domain/session/clove/seed";
import { fixtureOperation } from "@minsky/domain/session/clove/storage";
import type { CloveVolume } from "@minsky/domain/session/clove/volume";
import { mapWorkspacePath } from "@minsky/domain/session/clove/workspace-path";
import { taskIdToBranchName } from "@minsky/domain/tasks/task-id";
import { JOURNAL, RUNTIME, checks, options, type Check } from "../verify-clove-start";
import { CONTROL, DIRECT, DISPATCH, createProject, ensure } from "./project";

interface Copy {
  path: string;
  volume: CloveVolume;
}

function confirmMapping({ path, volume }: Copy) {
  const { repoPath, mountPath, device } = volume;
  const block = lstatSync(device);
  ensure(block.isBlockDevice() && block.rdev === lstatSync(mountPath).dev);
  ensure(realpathSync(path) === repoPath && block.rdev === lstatSync(repoPath).dev);
  for (const root of [path, repoPath]) {
    ensure(mapWorkspacePath(root, dirname(path)) === path);
    ensure(mapWorkspacePath(join(root, "src"), dirname(path)) === join(path, "src"));
  }
}

async function release(state: string, copy: Copy) {
  confirmMapping(copy);
  const { volume, path } = copy;
  ensure((await fixtureOperation(state, volume.id, "release")) === path);
  ensure((await fixtureOperation(state, volume.id, "confirm-release")) === path);
  ensure(absent(path) && absent(volume.mountPath) && absent(dirname(volume.backingPath)));
}

async function run() {
  const { execute, clove } = options(process.argv.slice(2));
  const state = realpathSync(process.cwd());
  ensure(execute && clove && /^\/private\/tmp\/minsky-clove-smoke-[A-Za-z0-9]+$/.test(state));
  const runtime = join(state, RUNTIME);
  ensure(
    process.env.HOME === runtime &&
      process.env.TMPDIR === runtime &&
      process.env.XDG_STATE_HOME === join(runtime, "state") &&
      process.env.GIT_ALLOW_PROTOCOL === "file"
  );
  // Startup caches belong under runtime. All repository and volume names must still be free.
  ensure((owned(state, "dir").mode & 0o077) === 0 && (owned(runtime, "dir").mode & 0o077) === 0);
  ensure(Bun.deepEquals(readdirSync(state), [RUNTIME]));
  owned(clove);
  ensure(digest(readFileSync(clove)) === CLOVE_SHA256);
  const journal = join(state, JOURNAL);
  writeFileSync(journal, "", { mode: 0o600, flag: "wx" });
  let index = 0;
  function passed(check: Check) {
    ensure(checks[index] === check);
    appendFileSync(journal, `${check}\n`);
    index++;
  }

  // Load the command graph only after the isolated process environment has been checked.
  const { workflow } = await import("./workflow");
  const project = await createProject(state);
  const starts = workflow(state, clove, project);
  passed("offline-origin");
  const control = await starts.ordinary();
  await project.verify(control, CONTROL, project.seed);
  passed("ordinary-control");

  const direct = await starts.direct();
  const seed = direct.volume;
  ensure(seed.sourceCommit === project.seed.commit && seed.targetCommit === project.seed.commit);
  await project.verify(direct.path, DIRECT, project.seed);
  passed("direct-start");
  confirmMapping(direct);
  passed("mounted-device-and-path");

  const next = await project.advance();
  ensure(next.commit !== project.seed.commit);
  const dispatched = await starts.dispatch();
  confirmMapping(dispatched);
  ensure(
    dispatched.volume.generation === seed.generation &&
      dispatched.volume.backingId !== seed.backingId &&
      dispatched.volume.targetCommit === next.commit
  );
  const branch = taskIdToBranchName(DISPATCH);
  await project.verify(dispatched.path, branch, next);
  await project.verify(direct.path, DIRECT, project.seed);
  passed("newer-main-dispatch");
  const manifest = await project.stageManifest(dispatched.path);
  const newer = await project.advance(false, "after-dispatch");
  ensure(newer.commit !== next.commit);
  await starts.update(dispatched.id, "verification");
  await project.verify(dispatched.path, branch, newer);
  await manifest.restoreOriginal();
  passed("manifest-edit-update");
  await starts.update(dispatched.id, "retry");
  confirmMapping(dispatched);
  await project.verify(dispatched.path, branch, newer);
  await starts.verifyReady(dispatched.id);
  passed("manifest-retry");
  await manifest.publishEdit();
  await project.publish(dispatched.path, branch);
  await release(state, dispatched);
  passed("dispatch-release");

  const recovered = await starts.recover();
  ensure(
    recovered.volume.targetCommit === project.recovered.commit &&
      recovered.volume.generation === seed.generation &&
      project.recovered.commit !== next.commit
  );
  await project.verify(recovered.path, project.recoveredBranch, project.recovered, newer);
  passed("remote-branch-recovery");
  await release(state, recovered);
  passed("recovery-release");

  project.edit(direct.path);
  await starts.update(direct.id, "unchanged");
  await project.verify(direct.path, DIRECT, newer);
  await project.checkEdit(direct.path);
  passed("source-only-update");
  const changed = await project.advance(true);
  await starts.update(direct.id, "refreshed");
  await project.verify(direct.path, DIRECT, changed);
  await project.checkEdit(direct.path);
  passed("lockfile-refresh");

  await project.userCommit(direct.path);
  await starts.verifyReady(direct.id);
  await project.verify(control, CONTROL, project.seed);
  passed("user-commit-and-hook");
  await release(state, direct);
  passed("direct-release");
  const root = join(state, "clove");
  const { namespace } = generationPaths(root, seed.profile, seed.generation);
  const generations = readdirSync(namespace, { withFileTypes: true }).filter((entry) =>
    entry.isDirectory()
  );
  ensure(generations.length === 1 && generations[0]?.name === seed.generation);
  ensure(readdirSync(join(root, "mounts")).length === 0);
  passed("cleanup-confirmed");
}

if (import.meta.main) {
  try {
    await run();
  } catch {
    // Leave all evidence in place. The parent reports only the first unconfirmed step.
    process.exitCode = 1;
  }
}
