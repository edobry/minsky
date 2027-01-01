/**
 * FakeGitService — in-memory test double for GitServiceInterface.
 *
 * Follows the canonical FakeX pattern established in
 * `packages/domain/src/persistence/fake-persistence-provider.ts` and continued
 * in `fake-task-service.ts` and `fake-session-provider.ts`.
 *
 * This fake is more elaborate than the others because:
 * - Git operations are stateful (current branch, branch list per workdir)
 * - Tests routinely assert on the SEQUENCE of executed commands
 *
 * The fake records every command via `recordedCommands`, exposes a
 * `callCount` getter, and supports `setCommandResponse(pattern, response)`
 * for tests that need specific command-pattern matching (the old factory's
 * `branchExists` flag is implemented via this), and `setCommandError(pattern,
 * error)` for tests that need specific commands to throw.
 *
 * Hermetic by construction: no shell, no git binary, no filesystem.
 *
 * Default behavior mirrors the former `createMockGitService` factory
 * from `src/utils/test-utils/dependencies.ts` (now deleted):
 *   - execInRepository → pattern-matched responses (rev-list, show-ref, ls-remote, status)
 *   - clone → { workdir: "/mock/workdir", session: "test-session" }
 *   - branch → { workdir: "/mock/workdir", branch: "test-branch" }
 *   - getSessionWorkdir → "/mock/session/workdir" (sync)
 *   - stashChanges → { workdir: "/mock/workdir", stashed: true }
 *   - pullLatest → { workdir: "/mock/workdir", updated: true }
 *   - fetchLatest → { workdir: "/mock/workdir", updated: true }
 *   - mergeBranch → { workdir: "/mock/workdir", merged: true, conflicts: false }
 *   - push → { workdir: "/mock/workdir", pushed: true } (unless scripted via setPushOutcomes,
 *     mt#3205 — the default can never produce pushUnconfirmed/pushConfirmedVia/pushTimedOut)
 *   - popStash → { workdir: "/mock/workdir", stashed: true } (unless scripted to throw via setPopStashErrors)
 *   - commit → "fakecommitNNN" (unless scripted to throw via setCommitErrors; mt#2635)
 *   - getStatus → { modified: [], untracked: [], deleted: [] }
 *   - getCurrentBranch → "main"
 *   - hasUncommittedChanges → false
 *   - fetchDefaultBranch → "main"
 *
 * @see packages/domain/src/persistence/fake-persistence-provider.ts
 * @see packages/domain/src/tasks/fake-task-service.ts
 * @see packages/domain/src/session/fake-session-provider.ts
 */

import { assertGitCommand } from "./git-core-operations";
import type {
  GitServiceInterface,
  CloneOptions,
  CloneResult,
  BranchOptions,
  BranchResult,
  StashResult,
  PullResult,
  MergeResult,
  PushOptions,
  GitStatus,
} from "./types";
import type {
  ConflictPrediction,
  BranchDivergenceAnalysis,
  EnhancedMergeResult,
  SmartUpdateOptions,
  SmartUpdateResult,
} from "./conflict-detection-types";
import { ConflictType, ConflictSeverity } from "./conflict-detection-types";
import type { PushWithConfirmationResult, PushWithConfirmationConfig } from "./push-operations";

export class FakeGitService implements GitServiceInterface {
  /** Distinct histories keep the merge source and the publication destination observable. */
  static readonly destinationTip = "1".repeat(40);
  static readonly originCommit = "2".repeat(40);
  static readonly localCommit = "3".repeat(40);
  /** All commands passed to execInRepository, in order. */
  readonly recordedCommands: Array<{ workdir: string; command: string }> = [];
  /** All calls to push(), in order. */
  readonly pushedCalls: Array<PushOptions> = [];
  /** The config of each push() call, in the same order. */
  readonly pushConfigs: Array<PushWithConfirmationConfig | undefined> = [];
  /** All calls to popStash(), in order (repoPath values). */
  readonly popStashCalls: Array<string> = [];
  /**
   * All calls to commit(), in order (mt#2635 PR #1811 R1: brought FakeGitService
   * into parity with GitServiceInterface.commit's `allowEmpty` param, which
   * session_commit's noFiles/allow-empty path now requires end-to-end).
   */
  readonly commitCalls: Array<{
    message: string;
    repoPath?: string;
    amend?: boolean;
    allowEmpty?: boolean;
  }> = [];
  /**
   * Per-call commit() outcomes, consumed in order. An entry that is an Error
   * causes that call to throw; `undefined` (or running off the end) makes the
   * call succeed. Mirrors `popStashErrorQueue`'s pattern.
   */
  private commitErrorQueue: Array<Error | undefined> = [];
  /**
   * Per-call popStash outcomes, consumed in order. An entry that is an Error
   * causes that call to throw; `undefined` (or running off the end) makes the
   * call succeed. Lets tests script the pop-fails / pop-fails-then-succeeds
   * sequences used by the stash-restore path (mt#2325).
   */
  private popStashErrorQueue: Array<Error | undefined> = [];
  /**
   * Per-call push() outcomes, consumed in order. See `setPushOutcomes`
   * (mt#3205).
   */
  private pushOutcomeQueue: Array<Error | Partial<PushWithConfirmationResult> | undefined> = [];
  /** Configurable command-pattern responses (first match wins). */
  private readonly responses: Array<{ pattern: RegExp | string; response: string }> = [];
  /** Configurable command-pattern errors (first match wins; checked before responses). */
  private readonly errors: Array<{ pattern: RegExp | string; error: Error }> = [];

  private readonly defaultBranch: string;
  private readonly sessionWorkdir: string;
  private readonly mockWorkdir: string;
  private branchExists: boolean;

  /**
   * When set, smartSessionUpdate() returns this result instead of the default
   * happy-path response. Use this in tests to simulate conflict scenarios.
   */
  private smartSessionUpdateOverride: SmartUpdateResult | undefined;

  constructor(
    options: {
      defaultBranch?: string;
      sessionWorkdir?: string;
      mockWorkdir?: string;
      branchExists?: boolean;
    } = {}
  ) {
    this.defaultBranch = options.defaultBranch ?? "main";
    this.sessionWorkdir = options.sessionWorkdir ?? "/mock/session/workdir";
    this.mockWorkdir = options.mockWorkdir ?? "/mock/workdir";
    this.branchExists = options.branchExists ?? true;
  }

  /** Number of times execInRepository has been called. */
  get callCount(): number {
    return this.recordedCommands.length;
  }

  resetCallCount(): void {
    this.recordedCommands.length = 0;
    this.pushedCalls.length = 0;
    this.pushConfigs.length = 0;
    this.popStashCalls.length = 0;
    this.commitCalls.length = 0;
  }

  /** Configure a response for a specific command pattern. First match wins. */
  setCommandResponse(pattern: RegExp | string, response: string): void {
    this.responses.push({ pattern, response });
  }

  /** Configure an error to be thrown for a specific command pattern. First match wins. Errors take priority over responses. */
  setCommandError(pattern: RegExp | string, error: Error | string): void {
    this.errors.push({
      pattern,
      error: typeof error === "string" ? new Error(error) : error,
    });
  }

  setBranchExists(value: boolean): void {
    this.branchExists = value;
  }

  /**
   * Override the result returned by smartSessionUpdate().
   * Useful for simulating merge-conflict scenarios in tests.
   */
  setSmartSessionUpdateResult(result: SmartUpdateResult): void {
    this.smartSessionUpdateOverride = result;
  }

  async execInRepository(workdir: string, command: string): Promise<string> {
    this.recordedCommands.push({ workdir, command });
    // As the real service does, so a command without `git` fails here too.
    assertGitCommand(command);

    // Check user-configured errors first — they take priority over responses
    for (const { pattern, error } of this.errors) {
      if (typeof pattern === "string" ? command.includes(pattern) : pattern.test(command)) {
        throw error;
      }
    }

    // Check user-configured responses next
    for (const { pattern, response } of this.responses) {
      if (typeof pattern === "string" ? command.includes(pattern) : pattern.test(command)) {
        return response;
      }
    }

    // Default command-pattern responses (preserved from createMockGitService)
    if (command.includes("rev-list --left-right --count")) return "0\t0";
    // Full upstream lookup succeeds with no configured upstream. A refname lookup
    // lists the exact requested ref unless the test supplied another listing.
    if (command.includes("for-each-ref --format='%(upstream)'")) return "";
    const listing = command.match(/^git for-each-ref --format='%\(refname\)' '(refs\/.+)'$/);
    if (listing) return listing[1] ?? "";
    // Upstream resolution: @{u} throws by default (no upstream configured), causing
    // the caller to fall back to the conventional origin/<branch> ref name.
    if (command.includes("@{u}")) {
      throw new Error("fatal: no upstream configured for branch");
    }
    // show-ref for remote tracking refs: default to success (ref exists) unless the
    // command targets a pr/ branch (handled separately by branchExists flag).
    if (command.includes("show-ref") && command.includes("refs/remotes/")) {
      if (command.includes("pr/")) {
        return this.branchExists ? "ref-exists" : "not-exists";
      }
      // For non-pr remote refs, return success (ref exists) so the rev-list check runs.
      return "ref-exists";
    }
    if (command.includes("show-ref") && command.includes("pr/")) {
      return this.branchExists ? "ref-exists" : "not-exists";
    }
    if (command.includes("ls-remote") && command.includes("pr/")) {
      return this.branchExists ? "remote-ref-exists" : "";
    }
    if (command.includes("status --porcelain")) return "";
    // A workspace update sees a single endpoint, a normal fetch mapping and a branch
    // whose verified tracking tip agrees with the exact remote advertisement.
    if (command.startsWith("git remote get-url --")) return "fixture-remote";
    if (command.startsWith("git config --null --name-only --get-regexp ")) {
      return "remote.origin.url\0";
    }
    if (command === "git config --get-all remote.origin.fetch") {
      return "+refs/heads/*:refs/remotes/origin/*";
    }
    const tip = FakeGitService.destinationTip;
    if (command.startsWith("git ls-remote --heads ")) {
      return `${tip}\trefs/heads/${this.defaultBranch}`;
    }
    if (command.startsWith("git rev-parse --verify --end-of-options 'refs/heads/")) {
      return FakeGitService.localCommit;
    }
    if (command === "git rev-parse HEAD") return "4".repeat(40);
    if (command.startsWith("git rev-parse --verify --end-of-options 'refs/remotes/")) return tip;
    // A branch with one commit of its own, whose content the base branch lacks.
    if (command.includes("rev-list --count")) return "1";
    if (command.includes("^{tree}")) return "branch-tree\nbase-tree";
    // No unmerged paths — the normal state of a tree (mt#4307). Without this the
    // catch-all below answers `git diff --diff-filter=U` with "mock git output",
    // which reads as one unmerged file named `mock git output` and makes every
    // failed-pop test look like a CONFLICTED pop. That is this fake's standing
    // hazard: it answers any command, so an unmodelled query returns something
    // plausible rather than failing.
    // Narrowed to a `git diff` whose filter is exactly `U` (PR #3201 R1). A bare
    // `includes` also swallowed any command that merely CONTAINED the substring —
    // including a longer filter list like `--diff-filter=UXB` — which is the same
    // over-matching this fake is already prone to.
    if (/\bgit\s+diff\b.*--diff-filter=U(\s|$)/.test(command)) return "";
    return "mock git output";
  }

  async clone(_options: CloneOptions): Promise<CloneResult> {
    return { workdir: this.mockWorkdir, session: "test-session" };
  }

  async branch(_options: BranchOptions): Promise<BranchResult> {
    return { workdir: this.mockWorkdir, branch: "test-branch" };
  }

  async branchWithoutSession(_options: {
    repoName: string;
    session: string;
    branch: string;
  }): Promise<BranchResult> {
    return { workdir: this.mockWorkdir, branch: _options.branch };
  }

  getSessionWorkdir(_session: string): string {
    return this.sessionWorkdir;
  }

  async stashChanges(_repoPath: string): Promise<StashResult> {
    return { workdir: this.mockWorkdir, stashed: true };
  }

  async fetchLatest(_repoPath: string, _remote?: string): Promise<PullResult> {
    return { workdir: this.mockWorkdir, updated: true };
  }

  async pullLatest(_repoPath: string, _remote?: string): Promise<PullResult> {
    return { workdir: this.mockWorkdir, updated: true };
  }

  async mergeBranch(_repoPath: string, _branch: string): Promise<MergeResult> {
    return { workdir: this.mockWorkdir, merged: true, conflicts: false };
  }

  /**
   * `push()` — widened to `GitServiceInterface`'s post-mt#3205 contract
   * (`Promise<PushWithConfirmationResult>`, an optional `config` param).
   * Default behavior is a push that landed; scripted
   * outcomes let a test model the confirmation-path shapes
   * (`pushUnconfirmed`/`pushConfirmedVia`/`pushTimedOut`) that a plain
   * `{pushed: true}` fake previously could never produce — those tests had
   * no way to exercise "the push looked fine to a field-blind caller but
   * was actually unconfirmed," the exact bug class this task fixes. See
   * `setPushOutcomes`.
   */
  async push(
    options: PushOptions,
    config?: PushWithConfirmationConfig
  ): Promise<PushWithConfirmationResult> {
    this.pushedCalls.push(options);
    this.pushConfigs.push(config);
    const scripted = this.pushOutcomeQueue.shift();
    if (scripted instanceof Error) {
      throw scripted;
    }
    return { workdir: this.mockWorkdir, pushed: true, pushState: "landed", ...scripted };
  }

  /**
   * Script push() outcomes consumed in order: an Error throws for that
   * call; a partial `PushWithConfirmationResult` is merged over the default
   * landed push (e.g. `{pushed: false, pushState: "unknown", pushUnconfirmed:
   * true}`); `undefined` (or running off the end) returns the default.
   * Mirrors `setCommitErrors`/`setPopStashErrors`, extended to support
   * resolved-but-not-confirmed outcomes that aren't modeled as thrown
   * errors (mt#3205).
   */
  setPushOutcomes(outcomes: Array<Error | Partial<PushWithConfirmationResult> | undefined>): void {
    this.pushOutcomeQueue = [...outcomes];
  }

  /**
   * Script commit() outcomes consumed in order: an Error throws for that
   * call, `undefined` (or running off the end) succeeds. Mirrors
   * `setPopStashErrors`. e.g. `setCommitErrors([new Error("pre-commit hook
   * blocked the commit")])` fails the next commit() call.
   */
  setCommitErrors(errors: Array<Error | undefined>): void {
    this.commitErrorQueue = [...errors];
  }

  /**
   * `commit()` — parity method for `GitServiceInterface.commit`, including
   * the `allowEmpty` param `session_commit`'s noFiles/allow-empty path
   * (mt#2635) now requires end-to-end. Hermetic: records the call and
   * returns a deterministic mock hash; does NOT shell out or run hooks
   * (this fake has no shell, no git binary — see class doc comment). Tests
   * that need to exercise REAL hook behavior use a real temp git repo
   * instead (see `session-commit-no-files.test.ts`).
   */
  async commit(
    message: string,
    repoPath?: string,
    amend?: boolean,
    allowEmpty?: boolean
  ): Promise<string> {
    this.commitCalls.push({ message, repoPath, amend, allowEmpty });
    const scripted = this.commitErrorQueue.shift();
    if (scripted) {
      throw scripted;
    }
    return `fakecommit${this.commitCalls.length.toString().padStart(3, "0")}`;
  }

  /**
   * Script popStash() outcomes consumed in order: an Error throws for that call,
   * `undefined` succeeds. e.g. `setPopStashErrors([new Error("conflict")])` fails
   * the first pop; `[new Error("..."), undefined]` fails then succeeds.
   */
  setPopStashErrors(errors: Array<Error | undefined>): void {
    this.popStashErrorQueue = [...errors];
  }

  async popStash(_repoPath: string): Promise<StashResult> {
    this.popStashCalls.push(_repoPath);
    const scripted = this.popStashErrorQueue.shift();
    if (scripted) {
      throw scripted;
    }
    return { workdir: this.mockWorkdir, stashed: true };
  }

  async getStatus(_repoPath?: string): Promise<GitStatus> {
    return { modified: [], untracked: [], deleted: [] };
  }

  async getCurrentBranch(_repoPath: string): Promise<string> {
    return this.defaultBranch;
  }

  async hasUncommittedChanges(_repoPath: string): Promise<boolean> {
    return false;
  }

  async fetchDefaultBranch(_repoPath: string): Promise<string> {
    return this.defaultBranch;
  }

  async predictMergeConflicts(
    _repoPath: string,
    _sourceBranch: string,
    _targetBranch: string
  ): Promise<ConflictPrediction> {
    return {
      hasConflicts: false,
      conflictType: ConflictType.NONE,
      severity: ConflictSeverity.NONE,
      affectedFiles: [],
      resolutionStrategies: [],
      userGuidance: "No conflicts predicted",
      recoveryCommands: [],
    };
  }

  async analyzeBranchDivergence(
    _repoPath: string,
    sessionBranch: string,
    baseBranch: string
  ): Promise<BranchDivergenceAnalysis> {
    return {
      sessionBranch,
      baseBranch,
      aheadCommits: 0,
      behindCommits: 0,
      lastCommonCommit: "abc123",
      sessionChangesInBase: false,
      divergenceType: "none" as const,
      recommendedAction: "none" as const,
    };
  }

  async mergeWithConflictPrevention(
    _repoPath: string,
    _sourceBranch: string,
    _targetBranch: string,
    _options?: {
      skipConflictCheck?: boolean;
      autoResolveDeleteConflicts?: boolean;
      dryRun?: boolean;
    }
  ): Promise<EnhancedMergeResult> {
    return { merged: true, conflicts: false, workdir: this.mockWorkdir };
  }

  async smartSessionUpdate(
    _repoPath: string,
    _sessionBranch: string,
    _baseBranch: string,
    _options?: SmartUpdateOptions
  ): Promise<SmartUpdateResult> {
    return {
      integrationCommit: FakeGitService.originCommit,
      ...(this.smartSessionUpdateOverride ?? {
        workdir: this.mockWorkdir,
        updated: true,
        skipped: false,
      }),
    };
  }
}
