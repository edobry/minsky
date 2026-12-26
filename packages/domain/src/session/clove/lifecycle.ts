import { z } from "zod";
import { commitId } from "./volume";

export type OwnerState = "mounted" | "attaching" | "releasing" | "released";
export type Operation = "resume" | "release" | "suspend";

export interface LifecycleHost {
  state(): OwnerState;
  /** Check the whole allocation. Only a proven detached image yields undefined. */
  check(): Promise<string | undefined>;
  transition(next: OwnerState, device?: string): void;
  mount(): Promise<void>;
  provePublication(): Promise<void>;
  recheckLocal(): Promise<void>;
  proveIdle(): Promise<void>;
  checkPresence(): Promise<void>;
  eject(): Promise<void>;
  verifyPurgeTool(): Promise<void>;
  /** Start the verified command without any asynchronous preparation. */
  purge(): Promise<void>;
  checkGone(): Promise<void>;
  unlink(): void;
}

/**
 * Runs under the same exclusive ownership lock as provisioning. An interrupted
 * external operation leaves a durable, non-retryable intent. Only a verified
 * release can be repeated, including after failure to remove the database row.
 */
export async function operate(action: Operation, host: LifecycleHost) {
  const state = host.state();
  if (state === "released" && action === "release") {
    await host.checkGone();
    await host.checkPresence();
    host.unlink();
    return;
  }
  if (state !== "mounted") throw new Error(`Clove owner is ${state}, inspect before reuse`);
  const device = await host.check();
  if (action === "resume") {
    if (!device) {
      host.transition("attaching");
      await host.mount();
      const mounted = await host.check();
      if (!mounted) throw new Error("Clove remount not confirmed");
      host.transition("mounted", mounted);
    }
    return;
  }

  if (!device) throw new Error("Clove mount missing, resume before release");
  await host.proveIdle();
  if (action === "release") await host.provePublication();
  if ((await host.check()) !== device) throw new Error("Clove mount changed before detach");
  if (action === "release") await host.recheckLocal();
  await host.proveIdle();
  // Access holds the same exclusive profile lock for resume and release. Keep
  // the owner mounted on refusal, then record intent and start eject without
  // yielding to another operation after this final claim read.
  if (action === "release") await host.checkPresence();
  host.transition("releasing");
  await host.eject();
  if (await host.check()) throw new Error("Clove detach not confirmed");
  if (action === "suspend") {
    // The offline fixture simulates a reboot with a detached, still-owned volume.
    host.transition("mounted");
    return;
  }
  // Clove may queue removal even when it reports a busy mount. Check again
  // after executable verification, then go straight to the named purge.
  await host.verifyPurgeTool();
  if (await host.check()) throw new Error("Clove remounted during removal");
  await host.purge();
  await host.checkGone();
  host.transition("released");
  host.unlink();
}

/** With -Fpf the only allowed open file is our own known descriptor. */
export function checkIdle(output: string, pid: number, fd: number) {
  if (output !== `p${pid}\nf${fd}\n`) throw new Error("Clove volume not proved idle");
}

export function checkRemoval(result: unknown, id: string) {
  const receipt = z.object({
    removed: z.tuple([z.literal(id)]),
    when_free: z.strictObject({}),
    trashed: z.tuple([]),
    removed_worktrees: z.tuple([]),
  });
  if (!receipt.safeParse(result).success) throw new Error("Unconfirmed Clove removal");
}

export interface GitEvidence {
  head: string;
  refs: string;
  /** Exact local tips Git found reachable from this HEAD, without grafts or replacements. */
  mergedBranches?: string;
  status: string;
  worktrees: string;
  entries: string;
  operations: string[];
}

const BRANCH = "refs/heads/";
const TAG = "refs/tags/";
const REMOTE = "refs/remotes/";

function parseRefs(text: string) {
  const refs = new Map<string, string>();
  const rows = text.split("\n");
  if (rows.pop() !== "") throw new Error("Truncated Git reference listing");
  for (const row of rows) {
    const [sha, name, extra] = row.split("\t");
    if (
      !name ||
      extra !== undefined ||
      !name.startsWith("refs/") ||
      refs.has(name) ||
      !commitId.safeParse(sha).success ||
      !sha
    ) {
      throw new Error("Invalid Git reference listing");
    }
    refs.set(name, sha);
  }
  return refs;
}

function checkCheckout(git: GitEvidence, repo: string) {
  // Both -v (assume-unchanged, skip-worktree) and --stage (gitlinks,
  // unresolved index stages) matter. Plain status can miss all of these.
  const entries = git.entries.split("\0");
  const [path, head, branch, ...rest] = git.worktrees.split("\0");
  if (
    !commitId.safeParse(git.head).success ||
    git.status ||
    git.operations.length ||
    path !== `worktree ${repo}` ||
    head !== `HEAD ${git.head}` ||
    !(branch === "detached" || branch?.startsWith(`branch ${BRANCH}`)) ||
    rest.length !== 2 ||
    rest.some(Boolean) ||
    entries.pop() !== "" ||
    entries.length === 0 ||
    entries.some((entry) => !/^H (?:100644|100755|120000) [a-f0-9]{40} 0\t./s.test(entry))
  ) {
    throw new Error("Clove Git checkout dirty, busy or unverified");
  }
  return branch === "detached" ? undefined : branch.slice("branch ".length);
}

export function pullRef(prNumber?: number) {
  if (prNumber === undefined) return;
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) throw new Error("Invalid PR number");
  return `refs/pull/${prNumber}/head`;
}

/** No tracking ref is a publication witness. The caller queried a trusted remote now. */
export function checkPublication(
  git: GitEvidence,
  repo: string,
  advertised: string,
  prNumber?: number
) {
  const branch = checkCheckout(git, repo);
  const local = parseRefs(git.refs);
  const merged = parseRefs(git.mergedBranches ?? "");
  const remote = parseRefs(advertised);
  const pr = pullRef(prNumber);
  const prHead = pr ? remote.get(pr) : undefined;
  const unverified = () => new Error("Clove work not proved published");
  if (
    (branch && local.get(branch) !== git.head) ||
    ![...remote].some(([name, sha]) => sha === git.head && (name.startsWith(BRANCH) || name === pr))
  ) {
    throw unverified();
  }
  for (const [name, sha] of local) {
    if (name.startsWith(REMOTE)) continue;
    if (name === branch && sha === prHead) continue;
    if (name !== branch && name.startsWith(BRANCH) && merged.get(name) === sha) continue;
    if (!(name.startsWith(BRANCH) || name.startsWith(TAG)) || remote.get(name) !== sha) {
      throw unverified();
    }
  }
}
