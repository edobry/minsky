/**
 * One merge at a time into a base branch, each with a check of what it is about to make.
 *
 * All gates of a merge have passed before it gets here. What is left between them and the merge
 * call is time, in which the base branch moves on. So a merge takes the lock of its base branch,
 * checks the pull request together with the newest base when that is not what its own checks ran
 * on, and merges while nobody else can.
 *
 * Limits, all together well under half an hour for a call: {@link WAIT_LIMIT_MS} for the turn and
 * {@link HOLD_LIMIT_MS} for all checks in it.
 */
import { log } from "@minsky/shared/logger";
import type { PersistenceProvider } from "../../persistence/types";
import { isSqlCapable } from "../../persistence/types";
import { UnconfiguredPersistenceProvider } from "../../persistence/unconfigured-provider";
import type { MergeTarget } from "../../repository/index";
import { isRestartDue, SERVER_RESTARTS } from "../../utils/server-restart";
import { getLoggableErrorSummary } from "../../errors/index";
import {
  checkCombination,
  combinationCheckDeps,
  type CombinationCheckRequest,
  type Verdict,
} from "./combination-check";
import type { CombinedTreeSource } from "./combined-tree";
import { withDatabaseLock, type HeldLock, type LockDatabase } from "./database-lock";
import { LocalQueue } from "./local-queue";
import {
  describeMinutes,
  MergeRefusedError,
  NOTHING_MERGED,
  systemClock,
  type MergeClock,
} from "./patience";
import {
  localMergeEvidence,
  phaseRecorder,
  type MergeEvidence,
  writeRecord,
  type MergeTurnRecord,
  type WriteRecord,
} from "./record";
import { describeRefusal } from "./refusal";

export const WAIT_LIMIT_MS = 10 * 60_000;
export const HOLD_LIMIT_MS = 8 * 60_000;
/** The first check, and one more when the base moved meanwhile. */
const MOST_ROUNDS = 2;

export interface MergeTurnRequest<T> {
  /** `owner/name`. */
  repository: string;
  /** 0 when the backend has no numbers. */
  pullRequest: number;
  /** Absent when the backend cannot tell which commits it merges. */
  target?: {
    /** The head that the gates have judged, and the branch it was to go into then. */
    gated: Pick<MergeTarget, "headSha" | "baseRef">;
    /** Reads what would be merged into what, now. */
    read: () => Promise<MergeTarget>;
  };
  source: CombinedTreeSource;
  /** Sample task state inside the turn, before the last safety checks of each round. */
  beforeFinalChecks?: () => Promise<void>;
  /** Merges. With a head commit, exactly that one or nothing. */
  merge: (headSha?: string) => Promise<T>;
  /** Fires when the caller cancels. */
  signal?: AbortSignal;
  /** Tells the caller what the turn is doing. */
  onProgress?: (message: string) => void;
}

/** What a turn did, for the caller of the merge. */
export interface MergeTurnReport {
  waitedMs: number;
  /** `process-only`: there is no database, so other processes could merge at the same time. */
  lock: "database" | "process-only";
  check: Exclude<Verdict["outcome"], "failed" | "did-not-run">;
  /** Why no check was needed, when none was. */
  why?: string;
  checkMs: number;
  notes: string[];
}

export interface MergeTurnDeps {
  clock: MergeClock;
  queue: LocalQueue;
  /**
   * `none` when this installation has no database; then only the merges of one process take turns.
   * Rejects when there should be one and it cannot be used.
   */
  database: () => Promise<LockDatabase | "none">;
  check: (request: CombinationCheckRequest) => Promise<Verdict>;
  write: WriteRecord;
  evidence?: MergeEvidence;
  restartIsDue: () => boolean;
  /** For the record only. */
  now: () => Date;
}

export class MergeTurn {
  constructor(private readonly deps: MergeTurnDeps) {}

  /** @throws MergeRefusedError when nothing was merged, or whatever the merge call throws. */
  async run<T>(request: MergeTurnRequest<T>): Promise<{ result: T; report: MergeTurnReport }> {
    const { clock, write, now } = this.deps;
    const startedAt = clock.now();
    const turn: MergeTurnRecord = {
      at: now().toISOString(),
      repository: request.repository,
      pullRequest: request.pullRequest,
      waitedMs: 0,
      rounds: 0,
      heldMs: 0,
      outcome: "error",
    };
    const phase = phaseRecorder(
      this.deps.evidence,
      turn,
      request.target?.gated,
      now,
      request.source.url
    );
    phase("queued");
    let started = false;
    let hasTurnSince: number | undefined;
    const afterwards: (() => Promise<void>)[] = [];
    try {
      // Where nobody can tell the base branch, the repository alone has to do. GitHub does not tell
      // upper and lower case apart in it.
      const name = `${request.repository.toLowerCase()}#${request.target?.gated.baseRef ?? ""}`;
      const result = await this.inTurn(name, request, startedAt, (lock, kind) => {
        hasTurnSince = clock.now();
        turn.lock = kind;
        turn.waitedMs = Math.round(hasTurnSince - startedAt);
        return this.checkAndMerge(
          request,
          lock,
          turn,
          afterwards,
          () => phase("checking"),
          () => {
            started = true;
            phase("merge-started");
          }
        );
      });
      turn.outcome = "merged";
      phase("merged");
      return { result, report: reportOf(turn) };
    } catch (error) {
      if (error instanceof MergeRefusedError) turn.outcome = error.kind;
      phase(started ? "unknown" : request.signal?.aborted ? "cancelled-before-merge" : "refused");
      throw error;
    } finally {
      // The next merge has the turn by now.
      const endedAt = clock.now();
      if (hasTurnSince === undefined) turn.waitedMs = Math.round(endedAt - startedAt);
      else turn.heldMs = Math.round(endedAt - hasTurnSince);
      write(turn);
      for (const work of afterwards) await work();
    }
  }

  private async inTurn<T>(
    name: string,
    request: MergeTurnRequest<unknown>,
    startedAt: number,
    work: (lock: HeldLock, kind: MergeTurnReport["lock"]) => Promise<T>
  ): Promise<T> {
    const { clock, queue, restartIsDue } = this.deps;
    const { pullRequest, signal, onProgress } = request;
    const patience = { deadline: startedAt + WAIT_LIMIT_MS, signal };
    let ahead = queue.first(name);

    // Whoever waits already keeps the server from restarting, for a time that has an end. If later
    // merges could join them, it would have none.
    if (ahead !== undefined && restartIsDue()) {
      throw new MergeRefusedError(
        "waited",
        `${ahead} is being merged, and this one would have to wait. ${SERVER_RESTARTS} ` +
          `${NOTHING_MERGED} Ask for the merge again in about a minute.`
      );
    }
    if (ahead !== undefined) onProgress?.(`Waiting for the merge of ${ahead}`);

    const leave = await queue.enter(name, nameOf(pullRequest), patience);
    if (!leave) throw waitedInVain(queue.first(name) ?? ahead, signal);
    try {
      const database = await this.openDatabase();
      if (database === "none") return await work({ confirm: async () => {} }, "process-only");
      const onBusy = (holder?: number): void => {
        ahead = nameOf(holder);
        onProgress?.(`Waiting for the merge of ${ahead}`);
      };
      const turn = await withDatabaseLock(
        database,
        { name, pullRequest, patience, clock, onBusy },
        (lock) => work(lock, "database")
      );
      if (!turn) throw waitedInVain(ahead, signal);
      return turn.result;
    } finally {
      leave();
    }
  }

  private async openDatabase(): Promise<LockDatabase | "none"> {
    try {
      return await this.deps.database();
    } catch (error) {
      throw new MergeRefusedError(
        "no-lock",
        `The database cannot be used, so nobody can tell whether another merge is running: ` +
          `${getLoggableErrorSummary(error)}. ${NOTHING_MERGED}`,
        error
      );
    }
  }

  private async checkAndMerge<T>(
    input: MergeTurnRequest<T>,
    lock: HeldLock,
    turn: MergeTurnRecord,
    afterwards: (() => Promise<void>)[],
    checking: () => void,
    starting: () => void
  ): Promise<T> {
    const { clock, check } = this.deps;
    const { pullRequest, target: request, source, merge, signal, onProgress } = input;
    const confirmAndMerge = async (headSha?: string): Promise<T> => {
      if (signal?.aborted) throw waitedInVain(undefined, signal);
      await lock.confirm();
      if (signal?.aborted) throw waitedInVain(undefined, signal);
      starting();
      return merge(headSha);
    };
    if (!request) {
      await input.beforeFinalChecks?.();
      return confirmAndMerge();
    }
    const { gated, read } = request;
    /** @throws when it is no longer the pull request that passed the gates. */
    const readTarget = async (): Promise<MergeTarget> => {
      const now = await read();
      if (now.headSha !== gated.headSha) throw hasNewHead(pullRequest);
      if (now.baseRef !== gated.baseRef) throw hasNewBase(pullRequest, gated.baseRef, now.baseRef);
      return now;
    };

    const holdUntil = clock.now() + HOLD_LIMIT_MS;
    let target = await readTarget();
    while (turn.rounds < MOST_ROUNDS) {
      turn.rounds++;
      Object.assign(turn, {
        base: target.baseRef,
        baseSha: target.baseSha,
        headSha: target.headSha,
      });
      onProgress?.(`Checking PR #${pullRequest} together with the newest ${target.baseRef}`);
      checking();
      const checkedSince = clock.now();
      const verdict = await check({
        target,
        source,
        limitMs: Math.max(0, holdUntil - checkedSince),
        signal,
        afterwards: (work) => afterwards.push(work),
      });
      turn.check = summarize(verdict, Math.round(clock.now() - checkedSince));

      const refusal = describeRefusal(verdict, pullRequest, target);
      if (refusal) throw refusal;

      await input.beforeFinalChecks?.();
      const current = await readTarget();
      const isSame = current.baseSha === target.baseSha;
      // With the check off there is nothing that a move could make out of date.
      const isUnchecked = verdict.outcome === "not-needed" && verdict.why !== "contains-base";
      if (isSame || isUnchecked) return confirmAndMerge(gated.headSha);
      log.info("merge turn: the base moved during the check", { pullRequest, target, current });
      target = current;
    }
    throw new MergeRefusedError(
      "moved",
      `${gated.baseRef} got new commits during both checks, so what would be made of it now has ` +
        `not been checked. Somebody merges without taking turns. ${NOTHING_MERGED} Ask for the ` +
        `merge again.`
    );
  }
}

function nameOf(pullRequest: number | undefined): string {
  return pullRequest ? `PR #${pullRequest}` : "another merge";
}

function hasNewHead(pullRequest: number): MergeRefusedError {
  return new MergeRefusedError(
    "pull-request-changed",
    `PR #${pullRequest} got a new commit after this merge was asked for. Its review and its checks ` +
      `are about the older one. ${NOTHING_MERGED} Ask for the merge again when the new commit has both.`
  );
}

function hasNewBase(pullRequest: number, before: string, now: string): MergeRefusedError {
  return new MergeRefusedError(
    "pull-request-changed",
    `PR #${pullRequest} goes into ${now} now, and this merge has the turn for ${before}. ` +
      `${NOTHING_MERGED} Ask for the merge again.`
  );
}

function waitedInVain(ahead: string | undefined, signal?: AbortSignal): MergeRefusedError {
  const reason = signal?.aborted
    ? "The merge was cancelled before it began."
    : `Merges run one at a time, and the turn of this one did not come within ` +
      `${describeMinutes(WAIT_LIMIT_MS)}.${ahead ? ` In front of it: ${ahead}.` : ""}`;
  const next = signal?.aborted ? "" : " Ask for the merge again.";
  return new MergeRefusedError("waited", `${reason} ${NOTHING_MERGED}${next}`);
}

function summarize(verdict: Verdict, durationMs: number): MergeTurnRecord["check"] {
  return {
    outcome: verdict.outcome,
    durationMs,
    ...(verdict.outcome === "not-needed" ? { why: verdict.why } : {}),
    ...(verdict.outcome === "did-not-run" ? { why: verdict.reason } : {}),
    ...(verdict.outcome === "failed"
      ? { failures: verdict.failures.map(({ check, what }) => ({ check, what })) }
      : {}),
    ...("notes" in verdict && verdict.notes.length > 0 ? { notes: verdict.notes } : {}),
  };
}

function reportOf({ waitedMs, lock, check }: MergeTurnRecord): MergeTurnReport {
  const isChecked = check?.outcome === "passed";
  return {
    waitedMs,
    lock: lock ?? "process-only",
    check: isChecked ? "passed" : "not-needed",
    ...(isChecked ? {} : { why: check?.why ?? "backend-cannot-tell" }),
    checkMs: check?.durationMs ?? 0,
    notes: check?.notes ?? [],
  };
}

/** One line for all merges of this process, however many commands and sessions ask for them. */
const processQueue = new LocalQueue(systemClock);

/**
 * The database that the merges of all processes share, or `none` for an installation that was set up
 * without one.
 *
 * @throws in every other case. A process whose database did not come up at its start has a
 *   placeholder in its place; merging without the lock then would go unnoticed.
 */
export async function openLockDatabase(
  persistence: PersistenceProvider | undefined
): Promise<LockDatabase | "none"> {
  if (persistence instanceof UnconfiguredPersistenceProvider) {
    if (!persistence.configuredButUnavailable) return "none";
    throw new Error(`it did not come up when this process started: ${persistence.reason}`);
  }
  if (!isSqlCapable(persistence)) throw new Error("this process has no database that can lock");
  const database = await persistence.getDatabaseConnection();
  if (!database) throw new Error("it has no connection");
  return database;
}

/** The merge turn that production code uses. */
export function createMergeTurn(persistence: PersistenceProvider | undefined): MergeTurn {
  const checkDeps = combinationCheckDeps(systemClock);
  return new MergeTurn({
    clock: systemClock,
    queue: processQueue,
    database: () => openLockDatabase(persistence),
    check: (request) => checkCombination(request, checkDeps),
    write: writeRecord,
    evidence: localMergeEvidence,
    restartIsDue: isRestartDue,
    now: () => new Date(),
  });
}
