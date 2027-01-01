import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { getMinskyStateDir } from "@minsky/shared/paths";
import { CLOVE, isManagedPath, localProbe, SESSIONS } from "../../utils/managed-workspace-path";
import {
  checkoutCloveWorkspace,
  trustedRepository,
  type CheckoutDependencies,
  type CheckoutRequest,
  type CheckoutResult,
} from "./checkout";
import { parseAdvertisement, restoreHistory, verifyHistory, type WorkerGit } from "./history";
import {
  absent,
  create,
  createLocalCloveHost,
  lockProfile,
  mutationPath,
  completeMutation,
  owned,
  read,
  replaceOwner,
  type CloveControls,
} from "./host";
import { checkWorkerDependencies } from "./local-install";
import {
  confirmRevision,
  confirmUpdateRecord,
  confirmUpdateTarget,
  firstCompletion,
  NEEDS_INSTALL,
  NEEDS_VERIFICATION,
  READY,
  readCompletion,
} from "./completion";
import type { WorkspaceIdentity } from "./workspace";
import {
  BUN_VERSION,
  checkTree,
  decode,
  digest,
  GIT,
  runBounded,
  runChecked,
  safePath,
} from "./seed";
import { checkAlternate, checkOwner, verifyMountedCopy } from "./storage";
import { ownerPath, workspaceId, type CloveVolume } from "./volume";

const GIT_DIR = ".git";
const RECEIPT = "minsky-prepared.json";
const OBJECTS = "objects";
const ALTERNATE = "info/alternates";
const REMOTE = "remote";
const ORIGIN = "origin";
const GET = "get-url";
const ALL = "--all";
const REV = "rev-parse";
const EMPTY = "/var/empty";
const ORDINARY = "ordinary";
const STOP = "stopped";
const RETAINED = "retained";
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
const SMOKE = /^\/private\/tmp\/minsky-clove-smoke-[A-Za-z0-9]+$/;

export interface LocalCheckoutRequest extends CheckoutRequest {
  taskId?: string;
  logicalPath: string;
  skipInstall?: boolean;
  packageManager?: string;
}

export interface LocalCheckoutOptions {
  /** The validated local reference from start preconditions, never the target worker. */
  trustedRepository: string;
  /** Explicitly supplied for this invocation by a trusted caller. */
  cloveBinary: string;
}

interface Runtime {
  platform: string;
  arch: string;
  bunVersion: string;
  executable: string;
}

export function checkRuntime(runtime: Runtime) {
  if (
    runtime.platform !== "darwin" ||
    runtime.arch !== "arm64" ||
    runtime.bunVersion !== BUN_VERSION ||
    basename(runtime.executable) !== "bun"
  )
    throw new Error("Unsupported Clove runtime");
}

export function localEligibility(input: LocalCheckoutRequest, state: string, runtime: Runtime) {
  try {
    checkRuntime(runtime);
  } catch {
    // intentional-swallow: standalone executables cannot serve as the pinned Bun CLI.
    return "unsupported-runtime";
  }
  if (input.skipInstall) return "install-disabled";
  if (input.packageManager && input.packageManager !== "bun") return "unsupported-installer";
  if (input.logicalPath !== join(state, SESSIONS, input.id)) return "workspace-path";
  return undefined;
}

interface SourceEvidence {
  root: string;
  gitDir: string;
  shallow: string;
  literal: string;
  fetch: string;
  push: string;
}

export function checkSource(
  repo: string,
  repository: string,
  proof: SourceEvidence,
  root?: string
) {
  if (
    proof.root !== repo ||
    proof.gitDir !== join(repo, GIT_DIR) ||
    proof.shallow !== "false" ||
    !trustedRepository(repository, root) ||
    !trustedRepository(proof.literal, root) ||
    proof.fetch !== proof.literal ||
    proof.push !== proof.literal
  )
    throw new Error("Unexpected trusted reference or origin");
}

export async function readTarget(branch: string, git: WorkerGit) {
  if ((await git("check-ref-format", "--branch", branch)) !== `${branch}\n`) {
    throw new Error("Expected a literal task branch");
  }
  return parseAdvertisement(
    await git("ls-remote", "--refs", ORIGIN, "refs/heads/main", `refs/heads/${branch}`),
    branch
  );
}

function gitIn(cwd: string, fixture: boolean): WorkerGit {
  const local = (args: string[]) =>
    runChecked({ executable: GIT, args: [...NO_HOOKS, ...args], cwd, home: EMPTY });
  return async (...args) => {
    const [verb, operation] = args;
    // Only the trusted Git installation's remote operations need its credential helpers.
    if (
      fixture ||
      !(verb === "fetch" || verb === "ls-remote" || (verb === REMOTE && operation === GET))
    ) {
      return local(args);
    }
    const authenticated = (argv: string[]) =>
      runBounded(
        { executable: GIT, args: [...NO_HOOKS, "-c", "http.followRedirects=false", ...argv], cwd },
        {
          HOME: homedir(),
          PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin",
          GIT_ALLOW_PROTOCOL: "https",
          GIT_TERMINAL_PROMPT: "0",
          GIT_NO_REPLACE_OBJECTS: "1",
          GIT_NO_LAZY_FETCH: "1",
          GIT_OPTIONAL_LOCKS: "0",
        }
      );
    if (verb === "fetch" || verb === "ls-remote") {
      const origin = await authenticated([REMOTE, GET, ALL, ORIGIN]);
      if (!trustedRepository(origin.replace(/\n$/, ""))) throw new Error("Unverified remote");
    }
    return authenticated(args);
  };
}

function referenceObjects(repo: string) {
  owned(repo, "dir");
  const dir = join(repo, GIT_DIR);
  owned(dir, "dir");
  const objects = join(dir, OBJECTS);
  owned(objects, "dir");
  for (const path of [
    join(objects, ALTERNATE),
    join(objects, "info/http-alternates"),
    join(dir, "commondir"),
    join(dir, "info/grafts"),
  ]) {
    if (!absent(path)) throw new Error("Indirect Git reference");
  }
  return objects;
}

// A fresh workspace UUID does not identify a retry. Keep the normalized task
// reserved across mount, history restoration and database registration.
const startKey = (taskId: string) => `start-${digest(taskId)}`;

export function pendingCloveStart(taskId: string, state = getMinskyStateDir()) {
  const root = join(state, CLOVE);
  const path = mutationPath(root, startKey(taskId));
  if (absent(path)) return;
  owned(root, "dir");
  return workspaceId.parse(read(path));
}

function localProvider(
  options: LocalCheckoutOptions,
  bunBinary: string,
  state: string,
  fixture: boolean,
  taskId?: string
): CheckoutDependencies {
  const repo = safePath(options.trustedRepository);
  const host = createLocalCloveHost({
    trustedRepository: repo,
    cloveBinary: options.cloveBinary,
    ...(fixture ? { fixtureState: state } : {}),
  });
  const controls: CloveControls = {
    kind: "clove",
    trustedRepository: repo,
    cloveBinary: options.cloveBinary,
    bunBinary,
  };
  const { root } = host;
  if (root !== join(state, CLOVE)) throw new Error("Unexpected workspace state");
  const git = gitIn(repo, fixture);
  const line = async (...args: string[]) => (await git(...args)).replace(/\n$/, "");
  const check = (volume: CloveVolume) => verifyMountedCopy(root, volume, controls);
  const acquire = host.lock.bind(host);
  let held = 0;
  let releaseHeld: (() => void) | undefined;
  host.lock = async () => {
    if (held === 0) releaseHeld = await acquire();
    held += 1;
    return () => {
      held -= 1;
      if (held === 0) {
        releaseHeld?.();
        releaseHeld = undefined;
      }
    };
  };
  const locked = async (work: () => Promise<void>) => {
    const release = await host.lock();
    try {
      await work();
    } finally {
      release();
    }
  };
  return {
    host,
    reserveStart: taskId
      ? (id) => {
          const key = startKey(taskId);
          create(mutationPath(root, key), id);
          return () => completeMutation(root, key, id);
        }
      : undefined,
    async profileBusy() {
      return !absent(mutationPath(root, host.profile));
    },
    async unreserved(id) {
      const logical = join(state, SESSIONS, id);
      return (
        absent(logical) &&
        !isManagedPath(logical, id, localProbe(state)) &&
        (!taskId || !pendingCloveStart(taskId, state))
      );
    },
    async advertised(request) {
      referenceObjects(repo);
      const literal = await line(
        "config",
        "--local",
        "--no-includes",
        "--get-all",
        "remote.origin.url"
      );
      checkSource(
        repo,
        request.repository,
        {
          root: await line(REV, "--show-toplevel"),
          gitDir: await line(REV, "--absolute-git-dir"),
          shallow: await line(REV, "--is-shallow-repository"),
          literal,
          fetch: await line(REMOTE, GET, ALL, ORIGIN),
          push: await line(REMOTE, GET, "--push", ALL, ORIGIN),
        },
        root
      );
      if (fixture) owned(literal, "dir");
      return { origin: literal, ...(await readTarget(request.branchName, git)) };
    },
    async available(target) {
      const refs = [target.main, target.commit];
      const objects = await runChecked({
        executable: GIT,
        args: ["cat-file", "--batch-check=%(objecttype)"],
        cwd: repo,
        home: EMPTY,
        input: `${refs.join("\n")}\n`,
      });
      if (objects !== "commit\ncommit\n") return false;
      checkTree(await git("ls-tree", "-rz", "--full-tree", target.commit));
      return true;
    },
    restore: (volume, target) =>
      locked(async () => {
        const { repo: copy, device } = await check(volume);
        await host.verify(volume);
        const objects = join(copy, GIT_DIR, OBJECTS);
        for (const path of [objects, join(objects, "info")]) {
          if (owned(path, "dir").dev !== device) throw new Error("Redirected Git metadata");
        }
        create(join(objects, ALTERNATE), `${referenceObjects(repo)}\n`);
        await restoreHistory(gitIn(copy, fixture), target, target.repository);
      }),
    verify: (volume, target, phase) =>
      locked(async () => {
        const { repo: copy } = await check(volume);
        referenceObjects(repo);
        checkAlternate(read(join(copy, GIT_DIR, OBJECTS, ALTERNATE)), repo);
        await verifyHistory(gitIn(copy, fixture), target, target.repository, copy, phase);
      }),
    recordPrepared: (volume) =>
      locked(async () => {
        const { repo: copy } = await check(volume);
        create(join(copy, GIT_DIR, RECEIPT), preparation(volume));
      }),
    prepare: (volume) =>
      locked(async () => {
        const owner = () => check(volume);
        if (fixture) {
          // The offline project has only workspace links. No registry or lifecycle commands.
          const { repo: copy } = await owner();
          await runChecked({
            executable: bunBinary,
            args: [
              "install",
              "--frozen-lockfile",
              "--no-env-file",
              "--offline",
              "--backend=copyfile",
            ],
            cwd: copy,
            home: state,
          });
          return;
        }
        await checkWorkerDependencies(owner, bunBinary, "prepare");
      }),
  };
}

type PreparedOwner = Pick<CloveVolume, "id" | "targetCommit">;

function preparation({ id, targetCommit }: PreparedOwner) {
  return JSON.stringify({ id, targetCommit });
}

export function checkPreparation(receipt: string, owner: PreparedOwner) {
  if (receipt !== preparation(owner)) throw new Error("Unconfirmed private installation");
}

const COMPLETION = "minsky-completion.json";

interface Fixture {
  state: string;
  verify(repo: string): void;
}

interface PreparedCopy {
  volume: CloveVolume;
  executable: string;
  verify: () => Promise<{ repo: string; device: number }>;
  receipt: () => Promise<string>;
}

/** All proof reads and writes use the verified physical .git directory under the profile lock. */
async function acquirePreparedCopy(fixture: Fixture | undefined, id: string, logicalPath: string) {
  const state = fixture?.state ?? getMinskyStateDir();
  const root = join(state, CLOVE);
  const owner = checkOwner(decode(read(ownerPath(root, id))), root, id);
  const executable = realpathSync(process.execPath);
  checkRuntime({
    platform: process.platform,
    arch: process.arch,
    bunVersion: Bun.version,
    executable,
  });
  if (
    (fixture && owner.trustedRepository !== join(state, "main")) ||
    owner.logicalPath !== logicalPath ||
    owner.state !== "mounted" ||
    owner.bunBinary !== executable
  ) {
    throw new Error("Unexpected workspace or runtime");
  }
  const volume = { ...owner, state: owner.state };
  const release = await lockProfile(root, owner.profile);
  let held = true;
  const verify = async () => {
    if (!held) throw new Error("Clove profile already released");
    const proof = await verifyMountedCopy(root, volume, owner);
    const dir = join(proof.repo, GIT_DIR);
    checkAlternate(read(join(dir, OBJECTS, ALTERNATE)), owner.trustedRepository);
    checkPreparation(read(join(dir, RECEIPT)), owner);
    return proof;
  };
  const receipt = async () => {
    const { repo, device } = await verify();
    const dir = join(repo, GIT_DIR);
    const path = join(dir, COMPLETION);
    if (owned(dir, "dir").dev !== device || !absent(`${path}.next`)) {
      throw new Error("Uncertain workspace completion state");
    }
    if (!absent(path) && owned(path).dev !== device) throw new Error("Unexpected receipt device");
    return path;
  };
  return {
    volume,
    executable,
    verify,
    receipt,
    release() {
      if (!held) return;
      held = false;
      release();
    },
  };
}

async function withPreparedCopy<T>(
  fixture: Fixture | undefined,
  id: string,
  logicalPath: string,
  work: (copy: PreparedCopy) => Promise<T>
): Promise<T> {
  const copy = await acquirePreparedCopy(fixture, id, logicalPath);
  try {
    return await work(copy);
  } finally {
    copy.release();
  }
}

function completionOperations(fixture?: Fixture) {
  async function verifyInstall({ verify, executable }: PreparedCopy, input: WorkspaceIdentity) {
    if (fixture) fixture.verify((await verify()).repo);
    else await checkWorkerDependencies(verify, executable, "verify");
    await confirmRevision((await verify()).repo, input);
  }

  // A local commit can change the lock or add a member before this update. Prove
  // the live checkout and existing links now, and installed versions after refresh.
  async function verifyInputs({ verify, executable }: PreparedCopy, input: WorkspaceIdentity) {
    await confirmRevision((await verify()).repo, input);
    if (!fixture) await checkWorkerDependencies(verify, executable, "before-update");
  }

  async function verifyCloveUpdateInputs(input: WorkspaceIdentity) {
    await withPreparedCopy(fixture, input.id, input.logicalPath, (copy) =>
      verifyInputs(copy, input)
    );
  }

  async function verifyPreparedCloveWorkspace(input: WorkspaceIdentity) {
    await withPreparedCopy(fixture, input.id, input.logicalPath, (copy) =>
      verifyInstall(copy, input)
    );
  }

  /** The installer receipt alone never permits issuing a worker after a restart. */
  async function verifyLocalCloveDependencies(id: string, logicalPath: string) {
    await withPreparedCopy(
      fixture,
      id,
      logicalPath,
      async ({ volume, receipt, verify, executable }) => {
        const ready = readCompletion(read(await receipt()), volume);
        if (fixture) fixture.verify((await verify()).repo);
        else await checkWorkerDependencies(verify, executable, "verify");
        await confirmRevision((await verify()).repo, ready, true);
        if (!Bun.deepEquals(ready, readCompletion(read(await receipt()), volume))) {
          throw new Error("Workspace completion changed");
        }
      }
    );
  }

  async function publishCloveWorkspace(input: WorkspaceIdentity) {
    await withPreparedCopy(
      fixture,
      input.id,
      input.logicalPath,
      async ({ volume, verify, receipt }) => {
        const ready = firstCompletion(volume, input);
        await confirmRevision((await verify()).repo, input);
        create(await receipt(), JSON.stringify(ready));
      }
    );
  }

  // Both the initial read and the later claim run under the profile lock. The fetch
  // in between may take time, so never carry the earlier proof into the mutation.
  async function updateTarget(input: WorkspaceIdentity, copy: PreparedCopy) {
    const path = await copy.receipt();
    const { repo } = await copy.verify();
    const previous = await confirmUpdateTarget(repo, input, read(path), copy.volume);
    return { path, previous };
  }

  async function verifyCloveUpdateTarget(input: WorkspaceIdentity) {
    await withPreparedCopy(fixture, input.id, input.logicalPath, async (copy) => {
      await updateTarget(input, copy);
    });
  }

  /**
   * Acquire once before the first mutation. Another checkout cannot take this
   * profile between stashing, rechecking the mount and finishing the receipt.
   * A crash still leaves an explicit refusal in the updating record.
   */
  async function beginCloveUpdate(input: WorkspaceIdentity) {
    const { id, logicalPath } = input;
    const copy = await acquirePreparedCopy(fixture, id, logicalPath);
    try {
      const { path, previous } = await updateTarget(input, copy);
      const pending = { ...previous, state: "updating", revision: previous.revision + 1 };
      replaceOwner(path, previous, pending);
      const needsInstall = previous.state === NEEDS_INSTALL;
      const { receipt, verify, volume } = copy;
      const confirmOwner = async (): Promise<string | undefined> => {
        // A retained descriptor does not replace proof of the live mount and claim.
        if (!Bun.deepEquals(decode(read(await receipt())), pending)) {
          throw new Error("Unexpected Clove update claim");
        }
        return logicalPath;
      };
      return {
        wasReady: previous.state === READY,
        ...(needsInstall && { needsInstall }),
        installedCommit: pending.commit,
        release: copy.release,
        confirmOwner,
        async verifyInputs(identity: WorkspaceIdentity) {
          await confirmOwner();
          await verifyInputs(copy, identity);
        },
        async verify(identity: WorkspaceIdentity) {
          await confirmOwner();
          await verifyInstall(copy, identity);
        },
        async finishUnready(
          commit: string,
          outcome: "verified" | "preserve" | "incomplete" = "verified"
        ) {
          // Only a proven installation can advance the baseline.
          const incomplete = outcome === "incomplete" || (outcome === "preserve" && needsInstall);
          const state = incomplete ? NEEDS_INSTALL : NEEDS_VERIFICATION;
          const installed = outcome === "verified" ? commit : pending.commit;
          const checkpoint = await confirmUpdateRecord(
            (await verify()).repo,
            { ...input, commit },
            JSON.stringify({ ...pending, state, commit: installed }),
            volume
          );
          replaceOwner(await receipt(), pending, checkpoint);
        },
        async complete(commit: string) {
          const ready = readCompletion(
            JSON.stringify({ ...pending, state: READY, commit }),
            volume
          );
          await confirmRevision((await verify()).repo, ready);
          replaceOwner(await receipt(), pending, ready);
        },
      };
    } catch (error) {
      copy.release();
      throw error;
    }
  }

  return {
    verifyPreparedCloveWorkspace,
    verifyLocalCloveDependencies,
    publishCloveWorkspace,
    verifyCloveUpdateTarget,
    verifyCloveUpdateInputs,
    beginCloveUpdate,
  };
}

// Production callers cannot override the state path or dependency verifier.
export const {
  verifyPreparedCloveWorkspace,
  verifyLocalCloveDependencies,
  publishCloveWorkspace,
  verifyCloveUpdateTarget,
  verifyCloveUpdateInputs,
  beginCloveUpdate,
} = completionOperations();

/** Use the same identity proof and receipts with only the two offline workspace packages. */
export function fixtureCompletion(state: string, verify: Fixture["verify"]) {
  if (!SMOKE.test(state)) throw new Error("Expected an isolated Clove smoke fixture");
  owned(state, "dir");
  return completionOperations({ state, verify });
}

async function start(
  input: LocalCheckoutRequest,
  options: LocalCheckoutOptions,
  state: string,
  fixture: boolean
): Promise<CheckoutResult> {
  const { id, logicalPath } = input;
  if (!workspaceId.safeParse(id).success) return { status: STOP, reason: "invalid-workspace" };
  if (isManagedPath(logicalPath, id, localProbe(state))) {
    return { status: RETAINED, id, reason: "ownership" };
  }
  try {
    const executable = safePath(realpathSync(process.execPath));
    const reason = localEligibility(input, state, {
      platform: process.platform,
      arch: process.arch,
      bunVersion: Bun.version,
      executable,
    });
    if (reason) return { status: ORDINARY, reason };
    const paths = [options.trustedRepository, options.cloveBinary, executable, import.meta.path];
    for (const path of paths) {
      const real = realpathSync(path);
      if (
        real.startsWith(`${join(state, SESSIONS)}/`) ||
        real.startsWith(`${join(state, CLOVE)}/`)
      ) {
        return { status: STOP, reason: "worker-supplied-tool" };
      }
    }
    owned(executable);
    const deps = localProvider(options, executable, state, fixture, input.taskId);
    // Do not catch provider errors as preflight errors once allocation is possible.
    return checkoutCloveWorkspace(input, deps);
  } catch {
    // intentional-swallow: local tool/path failures before acquisition.
    return { status: ORDINARY, reason: "unsupported-installation" };
  }
}

export function checkoutLocalCloveWorkspace(
  input: LocalCheckoutRequest,
  options?: LocalCheckoutOptions
): Promise<CheckoutResult> {
  if (!options) return checkoutCloveWorkspace(input);
  return start(input, options, getMinskyStateDir(), false);
}

/** Restrict the smoke entry to the disposable project and its file-only remote. */
export function checkoutCloveFixture(
  input: LocalCheckoutRequest,
  state: string,
  cloveBinary: string
) {
  if (!SMOKE.test(state) || input.repository !== join(state, "published.git")) {
    throw new Error("Expected a private Clove smoke project");
  }
  owned(state, "dir");
  return start(input, { trustedRepository: join(state, "main"), cloveBinary }, state, true);
}
