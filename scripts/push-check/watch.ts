/**
 * Watches the branches of the repository and checks each newly pushed commit, for the trial of the
 * quick check beside CI. It posts nothing and gates nothing: it only writes records.
 *
 * One check at a time. A newer commit of a branch replaces an older one that still waits. While the
 * machine is busy the check takes fewer programs, and above a load that is given it waits, because
 * other work on this machine comes first. Every record says what the load was and how long the
 * commit was held back for it.
 */
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import type { CommitCheck } from "./commit";
import type { PartTime } from "./run";

export interface Waiting {
  head: string;
  /** When this watcher first saw the commit, in milliseconds. */
  seenAt: number;
  loadAtSeen: number;
  /** Since when it is held back because the machine is busy. None while it is not. */
  heldSince?: number;
  /** How long it was held back before that, in earlier busy times. */
  heldMs?: number;
}

/** How long a commit has been held back for a busy machine, all its busy times together. */
export function heldFor({ heldSince, heldMs = 0 }: Waiting, now: number): number {
  return heldMs + (heldSince === undefined ? 0 : now - heldSince);
}

/**
 * The machine is busy: every waiting commit is held back from now on, not only the one whose turn
 * it is. The others wait for the same reason.
 */
export function holdAll(state: WatchState, now: number): WatchState {
  const waiting = Object.entries(state.waiting).map(([branch, entry]) => [
    branch,
    { ...entry, heldSince: entry.heldSince ?? now },
  ]);
  return { ...state, waiting: Object.fromEntries(waiting) };
}

/**
 * The busy time is over, or nobody watched it: what it added is kept, and the clock stands.
 *
 * @param now Until when the commits were held. Undefined after a start of the watcher: how long
 *   the load stayed high while it was not running, nobody knows, so that time does not count.
 */
export function releaseAll(state: WatchState, now?: number): WatchState {
  const waiting = Object.entries(state.waiting).map(([branch, entry]) => {
    const { heldSince: _since, ...rest } = entry;
    return [branch, { ...rest, heldMs: heldFor(now === undefined ? rest : entry, now ?? 0) }];
  });
  return { ...state, waiting: Object.fromEntries(waiting) };
}

export interface WatchState {
  /** The newest commit of every branch at the last look. None before the first look. */
  heads?: Record<string, string>;
  /** By branch. */
  waiting: Record<string, Waiting>;
}

export interface Limits {
  cores: number;
  /** The most programs at once on a quiet machine. */
  processes: number;
  /** Above this load average no check starts. */
  maxLoad: number;
  /** A commit that was held back this long gets a record without a check. */
  patienceMs: number;
}

/**
 * Takes in a new look at the branches.
 *
 * @param checked Commits that have a record already.
 */
export function noteBranches(
  state: WatchState,
  heads: Record<string, string>,
  checked: ReadonlySet<string>,
  now: number,
  load: number,
  baseBranch: string
): WatchState {
  // The first look: what is there now was pushed before the trial began.
  if (state.heads === undefined) return { heads, waiting: {} };
  const waiting: Record<string, Waiting> = {};
  for (const [branch, head] of Object.entries(heads)) {
    // A commit with a record never waits again: not as the head of a second branch, and not
    // when the watcher died between writing the record and forgetting the commit.
    if (branch === baseBranch || checked.has(head)) continue;
    const before = state.waiting[branch];
    if (before?.head === head) waiting[branch] = before;
    else if (state.heads[branch] !== head)
      waiting[branch] = { head, seenAt: now, loadAtSeen: load };
  }
  return { heads, waiting };
}

/**
 * The waiting commits that are not waiting any more after a new look and have no record: a newer
 * commit of the branch came before their turn, or the branch is gone.
 */
export function replacedBy(
  before: WatchState,
  after: WatchState,
  checked: ReadonlySet<string>
): [branch: string, waiting: Waiting][] {
  // Once for a commit, also when two branches waited with it.
  const told = new Set(Object.values(after.waiting).map(({ head }) => head));
  return Object.entries(before.waiting).filter(([, { head }]) => {
    if (told.has(head) || checked.has(head)) return false;
    told.add(head);
    return true;
  });
}

export type Step =
  | { do: "nothing" }
  | { do: "check"; branch: string; waiting: Waiting; processes: number }
  | { do: "hold"; branch: string }
  | { do: "give-up"; branch: string; waiting: Waiting };

/** Fewer programs while the machine has more to do than it has cores. */
export function processesAt(load: number, { cores, processes }: Limits): number {
  return load <= cores ? processes : Math.min(2, processes);
}

export function nextStep(state: WatchState, load: number, limits: Limits, now: number): Step {
  const [first] = Object.entries(state.waiting).toSorted(([, a], [, b]) => a.seenAt - b.seenAt);
  if (first === undefined) return { do: "nothing" };
  const [branch, waiting] = first;
  if (load <= limits.maxLoad) {
    return { do: "check", branch, waiting, processes: processesAt(load, limits) };
  }
  return heldFor(waiting, now) >= limits.patienceMs
    ? { do: "give-up", branch, waiting }
    : { do: "hold", branch };
}

/** One line of the record: one pushed commit. Times are ISO strings, durations milliseconds. */
export interface CheckRecord {
  branch: string;
  head: string;
  /** By the commit's own word. The push came later; the report takes its time from CI. */
  committedAt?: string;
  seenAt: string;
  startedAt?: string;
  endedAt: string;
  loadAtSeen: number;
  loadAtStart?: number;
  loadAtEnd: number;
  /** How long it waited for a quieter machine. */
  heldForLoadMs: number;
  /** How many programs at once it was allowed. Fewer than usual: it stepped back. */
  processes?: number;
  /** How often the watcher looks at the branches. A push waits half of this on average. */
  pollMs: number;
  /**
   * `not-run`: the machine stayed too busy. `replaced`: a newer commit of the branch came, or the
   * branch went, before its turn.
   */
  verdict: CommitCheck["verdict"] | "not-run" | "replaced";
  problem?: string;
  /**
   * The first verdict: from the tests that load a changed file, the type checks, lint and format
   * alone, with the milliseconds from the start of the check to it. `verdict` above is the final
   * one. None in a record from before the check had two steps, and none for a check that had no
   * result before step 1 was done.
   */
  first?: CommitCheck["first"];
  /**
   * A failing test has its `step`, 2 when the first verdict did not have it, and then why: its
   * `edge` to the change and its distance `steps`. See `PushCheckResult.failures`.
   */
  failures: CommitCheck["failures"];
  notes: string[];
  parts: PartTime[];
  /** How many test files ran. */
  testFiles: number;
  /** With the names of the test files, unless every test ran: then the reasons say enough. */
  selection?: CommitCheck["selection"];
}

export interface Store {
  readState(): WatchState;
  writeState(state: WatchState): void;
  /** The commits that have a record. */
  checked(): Set<string>;
  append(record: CheckRecord): void;
}

export const RECORDS = "checks.jsonl";

/**
 * @returns `unreadable`: lines that are no record, such as one that a crash cut short. They are
 *   left out and counted, so that one of them does not stop the watcher and the report.
 */
export function readRecordLines(folder: string): { records: CheckRecord[]; unreadable: number } {
  const path = join(folder, RECORDS);
  const records: CheckRecord[] = [];
  let unreadable = 0;
  const lines = existsSync(path) ? String(readFileSync(path)).split("\n") : [];
  for (const line of lines.filter((text) => text.trim() !== "")) {
    try {
      records.push(JSON.parse(line));
    } catch {
      // intentional-swallow: counted, and said by `status` and the report.
      unreadable += 1;
    }
  }
  return { records, unreadable };
}

export const readRecords = (folder: string): CheckRecord[] => readRecordLines(folder).records;

/** Reads the last byte only: the file grows with every commit of the trial. */
function endsWithNewLine(path: string): boolean {
  const { size } = statSync(path);
  if (size === 0) return true;
  const last = Buffer.alloc(1);
  const file = openSync(path, "r");
  try {
    readSync(file, last, 0, 1, size - 1);
  } finally {
    closeSync(file);
  }
  return last.toString() === "\n";
}

export function storeIn(folder: string): Store {
  const statePath = join(folder, "watch-state.json");
  mkdirSync(folder, { recursive: true });
  return {
    readState: () =>
      existsSync(statePath) ? JSON.parse(String(readFileSync(statePath))) : { waiting: {} },
    writeState(state) {
      writeFileSync(`${statePath}.new`, JSON.stringify(state));
      renameSync(`${statePath}.new`, statePath);
    },
    // From the records themselves, so that a restart at any moment repeats no commit.
    checked: () => new Set(readRecords(folder).map(({ head }) => head)),
    append(record) {
      const path = join(folder, RECORDS);
      // After a line that was cut short the next record starts on a line of its own.
      const cut = existsSync(path) && !endsWithNewLine(path);
      appendFileSync(path, `${cut ? "\n" : ""}${JSON.stringify(record)}\n`);
    },
  };
}

export interface WatchDeps {
  now(): number;
  /** Ends early when the watcher is told to stop. */
  sleep(ms: number): Promise<void>;
  branches(): Promise<Record<string, string>>;
  load(): number;
  check(head: string, processes: number): Promise<CommitCheck>;
  store: Store;
  stopped(): boolean;
  log(message: string): void;
}

export interface WatchSettings {
  /** The watcher ends by itself at this time, in milliseconds. */
  until: number;
  pollMs: number;
  baseBranch: string;
  limits: Limits;
}

const iso = (ms: number): string => new Date(ms).toISOString();

export async function watch(deps: WatchDeps, settings: WatchSettings): Promise<void> {
  const { store, now } = deps;
  const { limits, pollMs } = settings;
  const checked = store.checked();
  const forget = (state: WatchState, heads: ReadonlySet<string>): WatchState => ({
    ...state,
    waiting: Object.fromEntries(
      Object.entries(state.waiting).filter(([, { head }]) => !heads.has(head))
    ),
  });
  // What has a record does not wait, whatever the state says: the watcher may have died between
  // the two writes. And nobody watched the load while it was not running.
  let state = releaseAll(forget(store.readState(), checked));
  store.writeState(state);
  const done = (record: CheckRecord): void => {
    store.append(record);
    checked.add(record.head);
    state = forget(state, new Set([record.head]));
    store.writeState(state);
    deps.log(`${record.verdict} ${record.head.slice(0, 9)} ${record.branch}`);
  };
  const unchecked = (
    branch: string,
    waiting: Waiting,
    verdict: "not-run" | "replaced",
    problem: string
  ): CheckRecord => ({
    ...{ branch, head: waiting.head, seenAt: iso(waiting.seenAt), endedAt: iso(now()) },
    ...{ loadAtSeen: waiting.loadAtSeen, loadAtEnd: deps.load(), pollMs, verdict, problem },
    ...{ heldForLoadMs: heldFor(waiting, now()), failures: [], notes: [], parts: [] },
    testFiles: 0,
  });

  while (!deps.stopped() && now() < settings.until) {
    try {
      const heads = await deps.branches();
      const next = noteBranches(state, heads, checked, now(), deps.load(), settings.baseBranch);
      const replaced = replacedBy(state, next, checked);
      state = next;
      store.writeState(state);
      for (const [branch, waiting] of replaced) {
        done(unchecked(branch, waiting, "replaced", "a newer commit came before its turn"));
      }
    } catch (error) {
      deps.log(`could not look at the branches: ${getLoggableErrorSummary(error)}`);
    }

    const step = nextStep(state, deps.load(), limits, now());
    if (step.do === "nothing") {
      await deps.sleep(pollMs);
      continue;
    }
    if (step.do === "hold") {
      const held = holdAll(state, now());
      if (state.waiting[step.branch]?.heldSince === undefined) {
        deps.log(`holding back what waits: load ${deps.load().toFixed(0)}`);
      }
      state = held;
      store.writeState(state);
      await deps.sleep(pollMs);
      continue;
    }

    const { branch, waiting } = step;
    if (step.do === "give-up") {
      const problem = `the load stayed above ${limits.maxLoad} for ${limits.patienceMs / 60_000} minutes`;
      done(unchecked(branch, waiting, "not-run", problem));
      continue;
    }

    // The busy time is over for everything that waits. From here they wait for their turn.
    const startedAt = now();
    state = releaseAll(state, startedAt);
    store.writeState(state);
    const common = {
      branch,
      head: waiting.head,
      seenAt: iso(waiting.seenAt),
      loadAtSeen: waiting.loadAtSeen,
      heldForLoadMs: heldFor(waiting, startedAt),
      pollMs,
    };
    const loadAtStart = deps.load();
    const result = await deps.check(waiting.head, step.processes);
    // Stopped half-way: that is no result of the commit. It waits for the next start.
    if (deps.stopped()) break;
    // Another check has the folder, such as one by hand. The commit keeps its turn.
    if (result.busy) {
      deps.log(`waiting with ${waiting.head.slice(0, 9)}: ${result.problem}`);
      await deps.sleep(pollMs);
      continue;
    }
    // The watcher never asks for the first verdict alone.
    const { head: _head, base: _base, mergeBase: _mergeBase, firstOnly: _only, ...all } = result;
    const { selection, ...rest } = all;
    const everything = selection.everything.length > 0;
    done({
      ...common,
      ...rest,
      testFiles: selection.tests.length,
      selection: { ...selection, tests: everything ? [] : selection.tests },
      ...{ startedAt: iso(startedAt), endedAt: iso(now()), loadAtStart, loadAtEnd: deps.load() },
      processes: step.processes,
    });
  }
}
