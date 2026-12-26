import { createHash, randomUUID } from "crypto";
import { validateGitError } from "../schemas/error";
import { validateProcess } from "../schemas/runtime";
import { raceAgainstTimeout } from "@minsky/shared/timeout";
import { safeShellQuote } from "@minsky/shared/exec";
import { CommandStoppedError, type StartedCommand } from "@minsky/shared/process-tree";
import type { ClaimPush, PushClaim, PushClaimResult, RunningPush } from "./push-claims";

/**
 * Options for push operations.
 * Session resolution must be done before calling pushImpl — pass resolved repoPath.
 */
export interface PushOptions {
  claimedTarget?: {
    branch: string;
    expectedSha: string;
    destination?: Destination;
    isOwner?: () => boolean;
  };
  repoPath?: string;
  remote?: string;
  force?: boolean;
  debug?: boolean;
  /** GitHub App installation token for push authentication (mt#1477).
   * When set, overrides the system credential helper with an HTTP
   * Authorization header — same approach as actions/checkout. */
  authToken?: string;
  /** Stops the push and every process it started, its hooks included (mt#3881). */
  stopSignal?: AbortSignal;
  /** Called with the push's process as soon as it exists. */
  onStart?: (command: StartedCommand) => void;
}

/** What a redacted credential is replaced WITH — kept recognizable so a reader can tell redaction happened. */
export const REDACTED_CREDENTIAL = "***REDACTED***";

/**
 * Strips credential material from text that may echo the push command (mt#3219).
 *
 * `deps.execAsync` takes a shell STRING, so a failed push throws an error whose
 * message begins `Command failed: <the entire command>` — and when `authToken`
 * is set that command carries
 * `-c http.https://github.com/.extraheader='AUTHORIZATION: basic <base64>'`,
 * where the base64 decodes straight to `x-access-token:<installation token>`.
 * Tool output is persisted AND ingested into the transcripts DB, so every push
 * failure was writing a live credential into durable, searchable storage. This
 * fired on every failure, and for a period push failures were the steady state
 * (mt#3210 measured 8-of-8 first attempts), so the volume was not incidental.
 *
 * Redaction happens HERE, where the error is constructed, rather than at any
 * display layer — every consumer (MCP result, log line, task record, transcript
 * ingest) is downstream of this point, and filtering at one of them would leave
 * the others leaking.
 *
 * Deliberately narrow: it removes the credential and NOTHING else, so the
 * remote's own message ("Permission ... denied to ...", "403") survives intact.
 * That text is what made mt#3210 diagnosable, and redaction must not cost that.
 *
 * Exported for tests.
 */
export function redactPushCredentials(text: string): string {
  return (
    text
      // PRIMARY, and the only path that actually leaked: the injected header.
      // The base64 payload is the secret. The character class deliberately
      // excludes the quote the value is wrapped in, so the match ends at the
      // closing quote instead of running on into following text — the
      // over-match risk PR #2319 R1 flagged.
      .replace(
        /AUTHORIZATION:\s*basic\s+[A-Za-z0-9+/=]+/gi,
        `AUTHORIZATION: basic ${REDACTED_CREDENTIAL}`
      )
      // SECONDARY net for a raw token appearing outside the header. Anchored on
      // word boundaries so a pattern cannot chew a matching prefix out of a
      // longer identifier and corrupt diagnostic text. That risk is why these
      // stay conservative rather than broadening to every GitHub token shape
      // (R1 non-blocking): the header above is the guaranteed path, and a
      // wider net here trades a real diagnosability cost for a hypothetical
      // leak the injection site cannot currently produce.
      .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, REDACTED_CREDENTIAL)
      .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, REDACTED_CREDENTIAL)
  );
}

/**
 * Rebuilds a subprocess error with its credential-bearing text redacted,
 * preserving the fields callers branch on.
 *
 * `mt#3210`'s keychain-fallback detector inspects the error's message/stderr for
 * a permission-denial signature, so those fields must survive redaction — hence
 * copying them through rather than replacing the error with a generic one.
 */
export function redactPushError(err: unknown): unknown {
  if (!(err instanceof Error)) {
    return typeof err === "string" ? redactPushCredentials(err) : err;
  }

  // Mutated IN PLACE rather than rewrapped (PR #2319 R1). A `new Error(...)`
  // copy silently drops the original's prototype (a `GitExecError` subclass
  // stops satisfying `instanceof`), its `name`, and any non-enumerable
  // properties — a behavior change well beyond redaction, and one a caller
  // branching on error type would hit without warning.
  //
  // Editing in place also means no unredacted copy of the error survives
  // anywhere, which a wrap-and-return cannot guarantee: the caller may still
  // hold a reference to the original.
  err.message = redactPushCredentials(err.message);
  if (typeof err.stack === "string") {
    err.stack = redactPushCredentials(err.stack);
  }

  // The string-valued extras Node's exec attaches (stderr/stdout/cmd).
  // mt#3210's keychain fallback reads stderr, so these must survive redaction
  // rather than be dropped.
  for (const [key, value] of Object.entries(err)) {
    if (typeof value === "string") {
      Object.assign(err, { [key]: redactPushCredentials(value) });
    }
  }

  return err;
}

/**
 * Prefixes one of `pushImpl`'s two actionable rewrites onto git's own error,
 * IN PLACE, and returns that same error for rethrowing (mt#3264).
 *
 * Two separate problems, one fix.
 *
 * The rewrites used to REPLACE the stderr outright, throwing away the only text
 * that said what actually went wrong. A non-fast-forward and a `cannot lock ref`
 * conflict both surface as `[rejected]` and produced the same "you may need to
 * pull or use --force" sentence — right for the first, useless for the second,
 * with nothing left to tell them apart. The guidance is a GUESS at the cause;
 * git already reported the cause, so keep both.
 *
 * They also threw a fresh `new Error(...)`, which silently dropped the original
 * error's prototype (a `GitExecError` stops satisfying `instanceof`), its
 * `name`, and the string extras Node's exec attaches (`stderr`/`stdout`/`cmd`).
 * `redactPushError` in this same module already rejects re-wrapping for exactly
 * that reason and says so in its doc block; these two paths contradicted it.
 * So mutate the message and hand the original error back, preserving everything
 * a consumer might branch on. Reviewer-caught (PR #3174 R1).
 *
 * Redaction runs over the whole error via `redactPushError` — necessary because
 * the stderr is now being copied into the MESSAGE, which is a channel the
 * fall-through path's redaction would have covered but these two paths, by
 * building their own string, previously bypassed.
 */
function withGitReason(err: unknown, guidance: string, stderr: string): unknown {
  const reason = redactPushCredentials(stderr).trim();
  const message = reason ? `${guidance}\n\nGit reported:\n${reason}` : guidance;

  if (err instanceof Error) {
    err.message = message;
    return redactPushError(err);
  }

  // Non-Error throw (a string, or something exotic from a custom execAsync):
  // there is no prototype or field set worth preserving, so the guidance-bearing
  // Error is strictly better than what was thrown.
  return new Error(message);
}

/**
 * Result of push operations
 */
export interface PushResult {
  workdir: string;
  pushed: boolean;
}

/**
 * Dependencies for push operations
 */
export interface PushDependencies {
  execAsync: (
    command: string,
    options?: Record<string, unknown>
  ) => Promise<{ stdout: string; stderr: string }>;
  /**
   * Clock seam for the mt#3480 elapsed-time reporting. Optional — production
   * omits it and gets `Date.now`. Injectable so a test can assert an exact
   * `elapsedMs` instead of a range, which would otherwise make the assertion
   * timing-dependent and flaky on a loaded machine.
   */
  now?: () => number;
}

/**
 * Push the current branch to a remote, supporting --repo, --remote, and --force.
 * Session resolution must happen at the adapter boundary before calling this.
 *
 * Error policy: errors from execAsync propagate raw across all phases
 * (rev-parse, remote-list, push), preserving original type, stack, and
 * structured fields. Two intentional UX overrides apply in the push catch:
 * stderr containing "[rejected]" or "no upstream" gets an actionable
 * user-facing message PREPENDED to git's own reason (mt#3264 — the message used
 * to replace the reason, leaving a rejection indistinguishable from any other).
 * All other push failures re-throw the original error unchanged.
 *
 * Note the "[rejected]" test is narrower than it reads and deliberately so: a
 * server-side `! [remote rejected]` does not contain the substring `[rejected]`,
 * so a rejection like the App-permission one in mt#3264 falls through to the
 * unchanged-error path and keeps its message already.
 */
export async function pushImpl(options: PushOptions, deps: PushDependencies): Promise<PushResult> {
  const remote = options.remote || "origin";
  const workdir = options.repoPath ?? validateProcess(process).cwd();
  const qWorkdir = safeShellQuote(workdir);
  const qRemote = safeShellQuote(remote);

  // Resolve current branch via rev-parse --abbrev-ref HEAD. The literal
  // string "HEAD" is git's machine-readable signal for detached HEAD —
  // locale-independent across git versions. Surface an actionable error
  // for that case (with current commit SHA when available, for context).
  // Unrelated rev-parse failures (not a git repo, missing git binary,
  // permission errors) propagate as the original error from execAsync —
  // preserving type, stack, and structured fields. See mt#994; mt#1217
  // fixed the upstream session_update path that was leaving sessions
  // detached.
  const { stdout } = await deps.execAsync(`git -C ${qWorkdir} rev-parse --abbrev-ref HEAD`);
  const branch = stdout.trim();
  if (branch === "HEAD") {
    let sha = "";
    try {
      const { stdout: shaOut } = await deps.execAsync(`git -C ${qWorkdir} rev-parse --short HEAD`);
      sha = shaOut.trim();
    } catch {
      // Best-effort; if SHA lookup fails, fall back to the message without it.
    }
    const shaSuffix = sha ? ` (currently at ${sha})` : "";
    throw new Error(
      `Cannot push: HEAD is detached in ${workdir}${shaSuffix}. ` +
        `Check out a branch first (e.g. 'git switch <branch>' or 'git checkout -b <new-branch>').`
    );
  }
  if (!branch) {
    throw new Error(`Cannot push: rev-parse returned an empty branch name for ${workdir}.`);
  }
  const target = options.claimedTarget;
  if (target && branch !== target.branch) throw new Error("Checkout branch changed before push");
  const qBranch = safeShellQuote(
    target ? `${target.expectedSha}:refs/heads/${target.branch}` : branch
  );

  // 2. Validate remote exists
  const { stdout: remotesOut } = await deps.execAsync(`git -C ${qWorkdir} remote`);
  const remotes = remotesOut
    .split("\n")
    .map((r) => r.trim())
    .filter(Boolean);
  if (!remotes.includes(remote)) {
    throw new Error(`Remote '${remote}' does not exist in repository at ${workdir}`);
  }

  // 3. Build push command
  let pushCmd = `git -C ${qWorkdir}`;

  // mt#1477: when an auth token is provided, disable the system credential
  // helper and inject the token as an HTTP Authorization header. This causes
  // the push to authenticate as the GitHub App, which triggers pull_request
  // workflows (unlike GITHUB_TOKEN or system-keychain credentials).
  // Same approach as actions/checkout: -c credential.helper= clears the
  // helper, -c http.extraheader sets the auth for github.com requests.
  if (options.authToken) {
    const encoded = Buffer.from(`x-access-token:${options.authToken}`).toString("base64");
    pushCmd += ` -c credential.helper= -c http.https://github.com/.extraheader=${safeShellQuote(`AUTHORIZATION: basic ${encoded}`)}`;
  }

  const destination = target?.destination;
  if (destination && target) {
    // Git updates tracking refs from the push remote's fetch refspecs. Preserve
    // that mapping for our invocation-local alias without changing repository config.
    const mapping = await trackingConfig(workdir, remote, destination.alias, deps);
    const current = await resolvePushDestination(workdir, remote, deps);
    if (current?.id !== destination.id) throw new Error("Push destination changed before launch");
    const checkout = await resolveVerificationTarget(workdir, deps, {});
    if (checkout?.branch !== target.branch || checkout.expectedSha !== target.expectedSha)
      throw new Error("Checkout changed before push");
    if (target.isOwner && !target.isOwner())
      throw new Error("Push ownership changed before launch");
    pushCmd += destinationConfig(destination) + mapping;
  }
  pushCmd += ` push ${destination ? safeShellQuote(destination.alias) : qRemote} ${qBranch}`;
  if (options.force) {
    pushCmd += " --force";
  }

  // 4. Execute push
  try {
    await deps.execAsync(pushCmd, {
      ...(destination && target
        ? {
            env: {
              ...process.env,
              MINSKY_PUSH_URL: destination.url,
              MINSKY_EXPECTED_PUSH_HEAD: target.expectedSha,
              MINSKY_EXPECTED_PUSH_BRANCH: target.branch,
            },
          }
        : {}),
      ...(options.stopSignal ? { stopSignal: options.stopSignal } : {}),
      ...(options.onStart ? { onStart: options.onStart } : {}),
    });
    return { workdir, pushed: true };
  } catch (err: unknown) {
    // Two intentional UX rewrites — see policy in JSDoc above. Each APPENDS
    // git's own stderr rather than replacing it (mt#3264): the guidance is a
    // guess at the cause, and git already said what the cause was.
    const gitError = validateGitError(err);
    if (gitError.stderr && gitError.stderr.includes("[rejected]")) {
      throw withGitReason(
        err,
        "Push was rejected by the remote. You may need to pull or use --force if you intend to overwrite remote history.",
        gitError.stderr
      );
    }
    if (gitError.stderr && gitError.stderr.includes("no upstream")) {
      throw withGitReason(
        err,
        "No upstream branch is set for this branch. Set the upstream with 'git push --set-upstream' or push manually first.",
        gitError.stderr
      );
    }
    // mt#3219: the raw error's message is `Command failed: <full command>`,
    // which carries the injected Authorization header when authToken is set.
    // The two rewrites above build fresh strings and are already safe; this is
    // the path that echoed a live credential into persisted output.
    throw redactPushError(err);
  }
}

/**
 * Default bound for the remote-ref verification check (mt#3177) — a single
 * `git ls-remote` round-trip. Kept short by design: this check exists
 * specifically to resolve an AMBIGUOUS outcome (the push call itself timed
 * out) quickly, not to itself become a second multi-minute wait.
 */
export const DEFAULT_REMOTE_VERIFY_TIMEOUT_MS = 15 * 1000;

/**
 * Result of a `verifyRemoteRefAdvanced` check.
 */
export interface RemoteRefVerification {
  /** true when the remote branch head equals `expectedSha`. */
  confirmed: boolean;
  /** the SHA `ls-remote` reported for the branch, when the call succeeded. */
  remoteSha?: string;
  /**
   * Set when the verification check itself could not produce an answer
   * (network failure or the check's own timeout), and when the remote has no
   * such branch. Only the second is evidence about the push: see `branchMissing`.
   */
  checkError?: string;
  /** The remote answered that it has no such branch. */
  branchMissing?: true;
  /**
   * Set when the check was inconclusive specifically because IT ran out of
   * time, as distinct from a network failure or a missing ref (mt#3480,
   * PR #2506 R1). Structured rather than inferred from `checkError`'s wording,
   * so the caller can report which phase timed out without string-matching a
   * message that is free to change.
   */
  timedOut?: boolean;
}

type Destination = { url: string; id: string; alias: string };

async function readDestination(
  read: (push: boolean) => Promise<string>,
  timeoutMs = DEFAULT_REMOTE_VERIFY_TIMEOUT_MS
): Promise<string | undefined> {
  try {
    const result = await raceAgainstTimeout(Promise.all([read(false), read(true)]), timeoutMs);
    if (result.timedOut) return undefined;
    const [url, pushUrl] = result.value.map((value) => value.replace(/\n$/, ""));
    if (!url || /[\r\n]/.test(url) || url !== pushUrl) return undefined;
    // Git passes the URL to hooks and helpers. Require credentials out of band.
    if (url.includes("://")) {
      const parsed = new URL(url);
      if (
        parsed.password ||
        (parsed.username && parsed.protocol !== "ssh:") ||
        parsed.search ||
        parsed.hash ||
        !["ssh:", "https:", "http:", "git:", "file:"].includes(parsed.protocol)
      )
        return undefined;
    }
    return url;
  } catch {
    // intentional-swallow: failed or invalid URL reads make verification inconclusive.
    return undefined;
  }
}

export async function samePushDestination(
  read: (push: boolean) => Promise<string>,
  timeoutMs = DEFAULT_REMOTE_VERIFY_TIMEOUT_MS
): Promise<boolean> {
  return !!(await readDestination(read, timeoutMs));
}

export async function resolvePushDestination(
  workdir: string,
  remote: string,
  deps: PushDependencies,
  timeoutMs?: number
): Promise<Destination | undefined> {
  const prefix = `git -C ${safeShellQuote(workdir)} remote get-url`;
  const url = await readDestination(
    async (push) =>
      (await deps.execAsync(`${prefix}${push ? " --push" : ""} --all ${safeShellQuote(remote)}`))
        .stdout,
    timeoutMs
  );
  if (!url) return undefined;
  return {
    url,
    id: createHash("sha256").update(url).digest("hex"),
    alias: `minsky-${randomUUID()}`,
  };
}

async function trackingConfig(
  workdir: string,
  remote: string,
  alias: string,
  deps: PushDependencies
): Promise<string> {
  let refs: string;
  try {
    refs = (
      await deps.execAsync(
        `git -C ${safeShellQuote(workdir)} config --null --get-all ${safeShellQuote(`remote.${remote}.fetch`)}`
      )
    ).stdout;
  } catch (error) {
    // git config exits 1 when this remote has no tracking mapping.
    if (error instanceof Error && "code" in error && error.code === 1) return "";
    throw error;
  }
  return refs
    .split("\0")
    .filter(Boolean)
    .map((ref) => ` -c ${safeShellQuote(`remote.${alias}.fetch=${ref}`)}`)
    .join("");
}

// An invocation-local alias keeps Git from resolving the mutable name again.
// Do not persist the URL or interpolate it into a shell command.
function destinationConfig(destination: Destination): string {
  const key = `remote.${destination.alias}`;
  return ["url", "pushurl"]
    .map((field) => ` ${safeShellQuote(`--config-env=${key}.${field}=MINSKY_PUSH_URL`)}`)
    .join("");
}

/**
 * Bounded, direct check of whether `<remote>`'s `<branch>` head already
 * matches `expectedSha` (mt#3177). Uses `git ls-remote`, which queries the
 * remote directly over the network WITHOUT touching any local ref or
 * requiring a prior `git fetch` — unlike the fetch + `git rev-parse
 * origin/<branch>` pattern `tryResumePendingPush` already uses in
 * `session-commands.ts`, this makes no local state change, so it is safe to
 * call speculatively after ANY uncertain push outcome.
 *
 * Bounded via `raceAgainstTimeout`, mirroring the mt#3049 push-phase bound:
 * the underlying `ls-remote` subprocess is not killed on timeout (same
 * documented limitation as the push call itself), but the CALLER's wait is
 * bounded so this check can never itself become a second unbounded hang.
 */
export async function verifyRemoteRefAdvanced(
  workdir: string,
  branch: string,
  expectedSha: string,
  deps: PushDependencies,
  options: {
    remote?: string;
    timeoutMs?: number;
    exactRef?: boolean;
    destination?: Destination;
  } = {}
): Promise<RemoteRefVerification> {
  const remote = options.remote ?? "origin";
  const timeoutMs = options.timeoutMs ?? DEFAULT_REMOTE_VERIFY_TIMEOUT_MS;
  const qWorkdir = safeShellQuote(workdir);
  const qRemote = safeShellQuote(remote);
  const qRef = safeShellQuote(`refs/heads/${branch}`);
  const destination =
    options.destination ??
    (options.exactRef ? await resolvePushDestination(workdir, remote, deps, timeoutMs) : undefined);
  const unavailable = {
    confirmed: false,
    checkError: "Push destination is unavailable or differs from fetch.",
  };
  if (options.exactRef && !destination) return unavailable;

  try {
    const raced = await raceAgainstTimeout(
      destination
        ? deps.execAsync(
            [
              `git -C ${qWorkdir}`,
              destinationConfig(destination),
              ` ls-remote ${safeShellQuote(destination.alias)} ${qRef}`,
            ].join(""),
            { env: { ...process.env, MINSKY_PUSH_URL: destination.url } }
          )
        : deps.execAsync(`git -C ${qWorkdir} ls-remote ${qRemote} ${qRef}`),
      timeoutMs
    );
    if (
      destination &&
      (await resolvePushDestination(workdir, remote, deps, timeoutMs))?.id !== destination.id
    )
      return unavailable;
    if (raced.timedOut) {
      return {
        confirmed: false,
        checkError: `ls-remote check exceeded ${timeoutMs}ms`,
        timedOut: true,
      };
    }
    const lines = raced.value.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const firstLine = lines[0];
    if (
      options.exactRef &&
      firstLine &&
      (lines.length !== 1 ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})\t/.test(firstLine) ||
        firstLine.split("\t").slice(1).join("\t") !== `refs/heads/${branch}`)
    )
      return { confirmed: false, checkError: "unexpected remote ref response" };
    const remoteSha = firstLine ? firstLine.split(/\s+/)[0] : undefined;
    if (!remoteSha) {
      return {
        confirmed: false,
        checkError: `ls-remote returned no matching ref for ${branch} on ${remote}`,
        branchMissing: true,
      };
    }
    return { confirmed: remoteSha === expectedSha, remoteSha };
  } catch (err) {
    return { confirmed: false, checkError: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Default bound for the push call itself inside `pushWithConfirmation`
 * (mt#3177), raised from 2 to 10 minutes by mt#3480 and to 15 by mt#3881.
 *
 * The original 2 minutes rested on "a push that needs longer than 2 minutes on
 * a healthy network is itself diagnostic-worthy." That premise is FALSE in this
 * repo, and measurably so: `.husky/pre-push` (mt#2716) runs the full local test
 * suite on every push — deliberately, as the tier that replaced a slow
 * pre-commit gate. Measured 2026-07-31 from a session workspace:
 *
 *   Ran 10865 tests across 770 files. [209.71s]     <- main suite
 *   + ~19 further suites                             <- ~15s
 *
 * So a HEALTHY push here costs ~4 minutes before a single byte moves. The bound
 * was structurally shorter than the gate it had to wait for, which made every
 * session push a coin flip and PR creation fail outright (mt#3367 was blocked
 * for an hour by exactly this).
 *
 * Since mt#3881 a push that reaches the bound is stopped, so a bound that is too
 * short wastes the whole test run. Over seven days in December 2026, 1 of 1,142
 * `session_commit` calls reached 10 minutes. But a push of mt#3881 itself needed
 * 577 s for 342 test files, on a machine with a load average of about 85. Hence
 * 15 minutes, which is also the main test run's own limit
 * (`scripts/spawn-with-watchdog.ts`). With the commit's 10 minutes it stays below
 * the 30 minutes after which Claude Code gives up on a silent call. The cost
 * of the larger bound is that a GENUINELY stuck push now blocks longer — which
 * is why mt#3480 also added `elapsedMs`/`pushTimeoutMs`/`timedOutDuring` to the
 * result: a slow push is now distinguishable from a stuck one without re-running
 * it. The mt#3177 remote-ref check still runs on timeout regardless.
 *
 * `MINSKY_SKIP_PREPUSH_TESTS=1` (the hook's own documented escape hatch) makes
 * pushes fast again when the caller has already run the suite.
 */
export const DEFAULT_PUSH_CONFIRM_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * What is known about a push once the call returns (mt#3881).
 *
 * - `landed`: the remote branch has the commit.
 * - `failed`: it does not, and nothing is running any more.
 * - `in-flight`: a push of this branch is still running.
 * - `unknown`: nothing is running any more, and the remote could not be asked.
 */
export type PushState = "landed" | "failed" | "in-flight" | "unknown";

/**
 * Result of `pushWithConfirmation` — a superset of `PushResult` (all
 * existing consumers of the plain `pushed`/`workdir` fields remain
 * unaffected) that adds the mt#3177 confirmation/timeout fields.
 */
export interface PushWithConfirmationResult extends PushResult {
  pushState: PushState;
  /** One or two sentences for the caller, always set unless the push landed. */
  pushDetail?: string;
  /** The push that is still running, when this one was refused because of it (mt#3881). */
  runningPush?: RunningPush;
  /**
   * The push reached its limit and was stopped. `pushed` and `pushState` say what
   * became of it: `pushTimedOut: true` appears alongside `pushed: true` when the
   * remote turned out to have the commit already.
   */
  pushTimedOut?: boolean;
  /**
   * The underlying push call threw (network error, auth failure, rejected,
   * etc.) — a DEFINITE failure, distinct from the ambiguous timeout case.
   * `pushUnconfirmed`/remote verification are NOT attempted on this path:
   * an explicit thrown error is already an unambiguous "not pushed" signal.
   */
  pushError?: string;
  /**
   * Set (with `pushed: true`) when the push was stopped but a follow-up
   * `verifyRemoteRefAdvanced` check confirmed the remote branch head already
   * matches the local commit (mt#3177 recurrence: the observed 2nd
   * occurrence's push had already landed while the tool's response was still
   * hanging).
   */
  pushConfirmedVia?: "remote-check";
  /**
   * Set (with `pushed: false`) when nobody could tell whether the push landed:
   * it was stopped and the remote could not be asked, or it could not be
   * stopped. No consumer should read this as anything resembling success. A
   * push that was stopped and that the remote does not have is `failed` instead.
   */
  pushUnconfirmed?: boolean;
  /**
   * Wall-clock milliseconds of the WHOLE call (mt#3480). For a push that was
   * stopped it also contains the stopping and the question to the remote, so it
   * is larger than `pushTimeoutMs`. That is what tells a slow push, which needed
   * more time, from a broken one.
   */
  elapsedMs?: number;
  /** The bound that applied, so `elapsedMs` can be read against it (mt#3480). */
  pushTimeoutMs?: number;
  /**
   * How far the call got (mt#3480). `"push"` means the push itself was still
   * running when the bound elapsed; `"remote-verify"` means the push was
   * stopped and the follow-up remote-ref check is what did not settle.
   * Absent on a clean success, where there is no phase to disambiguate.
   */
  timedOutDuring?: "push" | "remote-verify";
}

/** Config for `pushWithConfirmation` — all fields optional/overridable. */
export interface PushWithConfirmationConfig {
  /** A clean-tree retry must recheck origin after obtaining the claim. */
  resume?: boolean;
  beforePush?: () => Promise<void>;
  /** HEAD on which the caller checked the retry gates. */
  expectedSha?: string;
  /** Bound for the underlying push call itself. Default `DEFAULT_PUSH_CONFIRM_TIMEOUT_MS`. */
  pushTimeoutMs?: number;
  /** Bound for the remote-ref verification fallback. Default `DEFAULT_REMOTE_VERIFY_TIMEOUT_MS`. */
  verifyTimeoutMs?: number;
  /**
   * Branch to verify against, when already known to the caller (skips a
   * `rev-parse --abbrev-ref HEAD` call). Falls back to resolving it locally
   * when omitted.
   */
  branch?: string;
  /** Fires when the caller gives up on this push. The push is then stopped (mt#3881). */
  callSignal?: AbortSignal;
  /** How long a push may take to end after it was told to. Default `DEFAULT_PUSH_STOP_WAIT_MS`. */
  stopWaitMs?: number;
  /** What says that `pushTimeoutMs` has passed. A timer, unless a test decides it (mt#5956). */
  startPushLimit?: StartPushLimit;
}

/** Calls `expire` when the push has had `ms`, and returns how to cancel that. */
export type StartPushLimit = (expire: () => void, ms: number) => () => void;

const startPushLimitTimer: StartPushLimit = (expire, ms) => {
  const timer = setTimeout(expire, ms);
  return () => clearTimeout(timer);
};

/** What `pushWithConfirmation` needs on top of a plain push. */
export interface PushWithConfirmationDependencies extends PushDependencies {
  /** Takes the branch for this push, or names the push that has it (mt#3881). */
  claimPush: ClaimPush;
  requireClaim?: boolean;
}

/**
 * Resolve the (branch, expectedSha) pair that names this push, bounded
 * (mt#3177 R1 review). Both `rev-parse` calls are LOCAL — no
 * network — but local git commands can still hang (an `.git/index.lock`
 * left by another process, a stalled filesystem/NFS mount, a concurrent
 * `git gc`). Leaving these unbounded while only the push call and the
 * remote `ls-remote` check were bounded would silently reintroduce the
 * exact "never hang" guarantee this task exists to establish — a reviewer
 * finding on PR #2297 caught this gap in the first version of this
 * function. Reuses `verifyTimeoutMs` (the SAME bound `verifyRemoteRefAdvanced`
 * applies to the remote check) rather than introducing a separate knob.
 * Fails open (returns `undefined`) on EITHER a timeout or a thrown error. A
 * caller that gets `undefined` back treats it as "could not resolve" either
 * way: it then claims no branch and asks the remote nothing.
 */
async function resolveVerificationTarget(
  workdir: string,
  deps: PushDependencies,
  config: PushWithConfirmationConfig
): Promise<{ branch: string; expectedSha: string } | undefined> {
  const timeoutMs = config.verifyTimeoutMs ?? DEFAULT_REMOTE_VERIFY_TIMEOUT_MS;

  let branch = config.branch;
  if (!branch) {
    try {
      const raced = await raceAgainstTimeout(
        deps.execAsync(`git -C ${safeShellQuote(workdir)} rev-parse --abbrev-ref HEAD`),
        timeoutMs
      );
      if (raced.timedOut) return undefined;
      branch = raced.value.stdout.trim();
    } catch {
      return undefined;
    }
  }
  if (!branch || branch === "HEAD") {
    // Detached HEAD or unresolvable branch — nothing sensible to verify against.
    return undefined;
  }

  try {
    const raced = await raceAgainstTimeout(
      deps.execAsync(`git -C ${safeShellQuote(workdir)} rev-parse HEAD`),
      timeoutMs
    );
    if (raced.timedOut) return undefined;
    const expectedSha = raced.value.stdout.trim();
    if (!expectedSha) return undefined;
    return { branch, expectedSha };
  } catch {
    return undefined;
  }
}

/**
 * How long a stopped push may take to end: five seconds after SIGTERM, two after SIGKILL
 * (`@minsky/shared/process-tree`), and some room for a busy machine.
 */
export const DEFAULT_PUSH_STOP_WAIT_MS = 15 * 1000;

type PushRun =
  | { end: "pushed"; workdir: string }
  | { end: "error"; message: string }
  /** `stillRunning` is null when the push had started and never ended. */
  | { end: "stopped"; by: "limit" | "caller"; stillRunning: number[] | null };

/** Runs the push until it ends, reaches its limit or loses its caller. */
async function runPush(
  options: PushOptions,
  deps: PushDependencies,
  limits: {
    pushTimeoutMs: number;
    stopWaitMs: number;
    callSignal?: AbortSignal;
    startPushLimit?: StartPushLimit;
  }
): Promise<PushRun> {
  const stop = new AbortController();
  let hasStarted = false;
  let stoppedBy: "limit" | "caller" | undefined;
  const stopFor = (reason: "limit" | "caller") => () => {
    stoppedBy ??= reason;
    stop.abort();
  };
  const onCallerGone = stopFor("caller");
  const cancelLimit = (limits.startPushLimit ?? startPushLimitTimer)(
    stopFor("limit"),
    limits.pushTimeoutMs
  );
  const timers: ReturnType<typeof setTimeout>[] = [];
  if (limits.callSignal?.aborted) onCallerGone();
  limits.callSignal?.addEventListener("abort", onCallerGone, { once: true });

  const onStart = (command: StartedCommand): void => {
    hasStarted = true;
    options.onStart?.(command);
  };
  const push = pushImpl({ ...options, onStart, stopSignal: stop.signal }, deps).then(
    (result): PushRun => ({ end: "pushed", workdir: result.workdir }),
    (error: unknown): PushRun => {
      if (stoppedBy !== undefined) {
        const stillRunning = error instanceof CommandStoppedError ? error.survivors : [];
        return { end: "stopped", by: stoppedBy, stillRunning };
      }
      return { end: "error", message: error instanceof Error ? error.message : String(error) };
    }
  );
  // A git call before the push itself may hang, and no signal reaches those. The push cannot start
  // after them any more, because the signal has fired.
  const neverEnded = new Promise<PushRun>((resolve) => {
    const giveUp = () => {
      timers.push(
        setTimeout(
          () =>
            resolve({
              end: "stopped",
              by: stoppedBy ?? "limit",
              stillRunning: hasStarted ? null : [],
            }),
          limits.stopWaitMs
        )
      );
    };
    if (stop.signal.aborted) giveUp();
    else stop.signal.addEventListener("abort", giveUp, { once: true });
  });

  try {
    return await Promise.race([push, neverEnded]);
  } finally {
    cancelLimit();
    for (const timer of timers) clearTimeout(timer);
    limits.callSignal?.removeEventListener("abort", onCallerGone);
  }
}

const shortSha = (sha: string): string => sha.slice(0, 9);

/** Why a push did not start, for the caller who has to decide what to do next. */
export function describeRunningPush(running: RunningPush, ownCommit: string): string {
  const { branch, commit, startedAt, ownerPid, command } = running;
  const processes = [
    ...(command ? [`process ${command.pid}`] : []),
    ownerPid === null
      ? "whose starter has ended, so it finishes by itself"
      : `started by process ${ownerPid}`,
  ].join(", ");
  const next =
    commit === ownCommit
      ? "It pushes the same commit. Wait until it has ended, then push again to see whether it landed."
      : `Your commit ${shortSha(ownCommit)} is not part of it. Wait until it has ended, then push again.`;
  return (
    `Not started: a push of ${branch} is already running (commit ${shortSha(commit)}, ` +
    `since ${startedAt}, ${processes}). ${next}`
  );
}

/**
 * Push with a bounded wait, one push per branch at a time, and an answer about
 * what became of it (mt#3177, mt#3881).
 *
 * A push here runs the local tests first, so it can take minutes, and its
 * caller can give up on it. Three things follow:
 *
 * 1. **Nothing is left running.** When the limit is reached or the caller is
 *    gone, the push and every process it started are stopped.
 * 2. **No second run.** While a push of the branch is running, another one is
 *    refused and told about it. It is refused rather than joined, because it
 *    usually carries a newer commit than the one that is running.
 * 3. **The remote decides what a stopped push achieved.** It may have landed
 *    just before it was stopped, so the remote branch is read before anything is
 *    reported (mt#3177: a session_commit push and a standalone `git_push` both
 *    hung after the push had already landed). A definite `pushError` needs no
 *    such question.
 */
export async function pushWithConfirmation(
  options: PushOptions,
  deps: PushWithConfirmationDependencies,
  config: PushWithConfirmationConfig = {}
): Promise<PushWithConfirmationResult> {
  const pushTimeoutMs = config.pushTimeoutMs ?? DEFAULT_PUSH_CONFIRM_TIMEOUT_MS;
  const workdir = options.repoPath ?? validateProcess(process).cwd();
  // mt#3480: every return path reports how long it took and against what bound,
  // so a slow push is distinguishable from a stuck one WITHOUT re-running it.
  const startedAt = deps.now?.() ?? Date.now();
  const timing = () => ({
    elapsedMs: (deps.now?.() ?? Date.now()) - startedAt,
    pushTimeoutMs,
  });

  const target = await resolveVerificationTarget(workdir, deps, config);
  const uncertain = (): PushWithConfirmationResult => ({
    workdir,
    pushed: false,
    pushUnconfirmed: true,
    pushState: "unknown",
    pushDetail: "Could not verify exclusive ownership or the push target. No push started.",
    ...timing(),
  });
  if (!target && (deps.requireClaim || config.resume)) return uncertain();
  if (config.expectedSha !== undefined && config.expectedSha !== target?.expectedSha) {
    return uncertain();
  }
  const destination =
    target && (deps.requireClaim || config.resume)
      ? await resolvePushDestination(
          workdir,
          options.remote ?? "origin",
          deps,
          config.verifyTimeoutMs
        )
      : undefined;
  if ((deps.requireClaim || config.resume) && !destination) return uncertain();
  let claim: PushClaim | undefined;
  if (target) {
    const { branch, expectedSha: commit } = target;
    const remote = options.remote ?? "origin";
    const limitMs = pushTimeoutMs;
    let claimed: PushClaimResult;
    try {
      claimed = await deps.claimPush({
        workdir,
        remote,
        branch,
        commit,
        limitMs,
        requireClaim: deps.requireClaim || config.resume,
        destinationId: destination?.id,
      });
    } catch {
      // intentional-swallow: an unreadable or unavailable claim prevents a new launch.
      return uncertain();
    }
    if (!claimed.claimed) {
      return {
        workdir,
        pushed: false,
        pushState: "in-flight",
        pushDetail: describeRunningPush(claimed.running, commit),
        runningPush: claimed.running,
        ...timing(),
      };
    }
    claim = claimed.claim;
    if (config.resume) {
      const check = await verifyRemoteRefAdvanced(workdir, branch, commit, deps, {
        remote,
        timeoutMs: config.verifyTimeoutMs,
        exactRef: true,
        destination,
      });
      // A handover can change the checkout while origin is answering. Read both
      // values again, without the caller's cached branch, before accepting or launching.
      const current = await resolveVerificationTarget(workdir, deps, {
        verifyTimeoutMs: config.verifyTimeoutMs,
      });
      // The checkout probes above can outlive a change to the configured remote.
      // Never use the old answer to confirm or retry against another destination.
      if (
        current?.branch !== branch ||
        current.expectedSha !== commit ||
        !destination ||
        (await resolvePushDestination(workdir, remote, deps, config.verifyTimeoutMs))?.id !==
          destination.id
      ) {
        claimed.claim.release();
        return uncertain();
      }
      if (claim.isOwner && !claim.isOwner()) {
        claim.release();
        return uncertain();
      }
      if (check.confirmed) {
        claimed.claim.release();
        return {
          workdir,
          pushed: true,
          pushConfirmedVia: "remote-check",
          pushState: "landed",
          ...timing(),
        };
      }
      if (!check.branchMissing && !check.remoteSha) {
        claimed.claim.release();
        return uncertain();
      }
    }
  }

  let run: PushRun;
  try {
    if (config.resume) await config.beforePush?.();
    if (claim?.isOwner && !claim.isOwner()) {
      claim.release();
      return uncertain();
    }
    run = await runPush(
      {
        ...options,
        claimedTarget: target && { ...target, destination, isOwner: claim?.isOwner },
        onStart: (command) => claim?.started(command),
      },
      deps,
      {
        pushTimeoutMs,
        stopWaitMs: config.stopWaitMs ?? DEFAULT_PUSH_STOP_WAIT_MS,
        callSignal: config.callSignal,
        startPushLimit: config.startPushLimit,
      }
    );
  } catch (error) {
    claim?.release();
    throw error;
  }
  const isStillRunning =
    run.end === "stopped" && (run.stillRunning === null || run.stillRunning.length > 0);
  // Before the remote is asked: the push has ended, and a retry should not have to wait for that.
  if (isStillRunning) claim?.abandon();
  else if (run.end === "pushed") claim?.release("pushed");
  else if (run.end === "error")
    claim?.release(
      run.message.includes("Tests must pass before pushing") ? "hook-failed" : "failed"
    );
  else claim?.release(run.by === "limit" ? "timed-out" : "cancelled");

  if (run.end === "pushed") {
    if (
      destination &&
      (
        await resolvePushDestination(
          workdir,
          options.remote ?? "origin",
          deps,
          config.verifyTimeoutMs
        )
      )?.id !== destination.id
    )
      return {
        ...uncertain(),
        pushDetail:
          "Push completed but the configured destination changed or could not be confirmed.",
      };
    return { workdir: run.workdir, pushed: true, pushState: "landed", ...timing() };
  }
  if (run.end === "error") {
    return {
      workdir,
      pushed: false,
      pushState: "failed",
      pushDetail: "The push failed. Git's reason is in `pushError`.",
      pushError: run.message,
      ...timing(),
    };
  }

  const timedOut = run.by === "limit" ? { pushTimedOut: true } : {};
  const verification = target
    ? await verifyRemoteRefAdvanced(workdir, target.branch, target.expectedSha, deps, {
        remote: options.remote,
        exactRef: deps.requireClaim,
        destination,
        timeoutMs: config.verifyTimeoutMs,
      })
    : undefined;
  if (verification?.confirmed) {
    return {
      workdir,
      pushed: true,
      pushState: "landed",
      ...timedOut,
      ...(run.by === "limit" ? { timedOutDuring: "push" as const } : {}),
      pushConfirmedVia: "remote-check",
      ...timing(),
    };
  }

  const reason =
    run.by === "limit"
      ? `The push reached its limit of ${pushTimeoutMs / 1000} s`
      : "The push lost its caller";
  // Which phase ran out of time: "remote-verify" when the ls-remote check ITSELF
  // timed out, leaving the outcome doubly unknown; "push" when the check
  // completed and simply did not find the commit (PR #2506 R1).
  const timedOutDuring = verification?.timedOut ? "remote-verify" : "push";
  const phase: Pick<PushWithConfirmationResult, "timedOutDuring"> =
    run.by === "limit" ? { timedOutDuring } : {};
  const rest = { workdir, pushed: false, ...timedOut, ...phase } as const;

  if (isStillRunning) {
    const processes = run.stillRunning ? ` (${run.stillRunning.join(", ")})` : "";
    return {
      ...rest,
      pushState: "in-flight",
      pushDetail: `${reason} and could not be stopped. It may still be running${processes}.`,
      pushUnconfirmed: true,
      ...timing(),
    };
  }
  if (target && (verification?.remoteSha !== undefined || verification?.branchMissing)) {
    return {
      ...rest,
      pushState: "failed",
      pushDetail:
        `${reason} and was stopped with everything it had started. The remote does not have ` +
        `commit ${shortSha(target.expectedSha)}. Push again, with a larger pushTimeoutMs if its ` +
        `checks need more time.`,
      ...timing(),
    };
  }
  return {
    ...rest,
    pushState: "unknown",
    pushDetail:
      `${reason} and was stopped with everything it had started. Whether the commit had arrived ` +
      `before that is not known (${verification?.checkError ?? "the branch could not be read"}). ` +
      `Pushing again is safe.`,
    pushUnconfirmed: true,
    ...timing(),
  };
}
