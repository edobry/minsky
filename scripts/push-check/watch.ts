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
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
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
  /** Since when it is held back because the machine is busy. */
  heldSince?: number;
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
    if (branch === baseBranch) continue;
    const before = state.waiting[branch];
    if (before?.head === head) waiting[branch] = before;
    else if (state.heads[branch] !== head && !checked.has(head)) {
      waiting[branch] = { head, seenAt: now, loadAtSeen: load };
    }
  }
  return { heads, waiting };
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
  const held = now - (waiting.heldSince ?? now);
  return held >= limits.patienceMs ? { do: "give-up", branch, waiting } : { do: "hold", branch };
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
  verdict: CommitCheck["verdict"] | "not-run";
  problem?: string;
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

export function readRecords(folder: string): CheckRecord[] {
  const path = join(folder, RECORDS);
  if (!existsSync(path)) return [];
  return String(readFileSync(path))
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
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
    append: (record) => appendFileSync(join(folder, RECORDS), `${JSON.stringify(record)}\n`),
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
  let state = store.readState();
  const checked = store.checked();
  const done = (branch: string, record: CheckRecord): void => {
    store.append(record);
    checked.add(record.head);
    const { [branch]: _checked, ...waiting } = state.waiting;
    state = { ...state, waiting };
    store.writeState(state);
    deps.log(`${record.verdict} ${record.head.slice(0, 9)} ${branch}`);
  };

  while (!deps.stopped() && now() < settings.until) {
    try {
      const heads = await deps.branches();
      state = noteBranches(state, heads, checked, now(), deps.load(), settings.baseBranch);
      store.writeState(state);
    } catch (error) {
      deps.log(`could not look at the branches: ${getLoggableErrorSummary(error)}`);
    }

    const step = nextStep(state, deps.load(), limits, now());
    if (step.do === "nothing") {
      await deps.sleep(pollMs);
      continue;
    }
    if (step.do === "hold") {
      const waiting = state.waiting[step.branch];
      if (waiting !== undefined && waiting.heldSince === undefined) {
        state.waiting[step.branch] = { ...waiting, heldSince: now() };
        store.writeState(state);
        deps.log(`holding ${waiting.head.slice(0, 9)} back: load ${deps.load().toFixed(0)}`);
      }
      await deps.sleep(pollMs);
      continue;
    }

    const { branch, waiting } = step;
    const startedAt = now();
    const common = {
      branch,
      head: waiting.head,
      seenAt: iso(waiting.seenAt),
      loadAtSeen: waiting.loadAtSeen,
      heldForLoadMs: waiting.heldSince === undefined ? 0 : startedAt - waiting.heldSince,
      pollMs,
    };
    if (step.do === "give-up") {
      const problem = `the load stayed above ${limits.maxLoad} for ${limits.patienceMs / 60_000} minutes`;
      done(branch, {
        ...common,
        ...{ endedAt: iso(startedAt), loadAtEnd: deps.load(), verdict: "not-run", problem },
        ...{ failures: [], notes: [], parts: [], testFiles: 0 },
      });
      continue;
    }

    const loadAtStart = deps.load();
    const result = await deps.check(waiting.head, step.processes);
    // Stopped half-way: that is no result of the commit. It waits for the next start.
    if (deps.stopped()) break;
    const { head: _head, base: _base, mergeBase: _mergeBase, selection, ...rest } = result;
    const everything = selection.everything.length > 0;
    done(branch, {
      ...common,
      ...rest,
      testFiles: selection.tests.length,
      selection: { ...selection, tests: everything ? [] : selection.tests },
      ...{ startedAt: iso(startedAt), endedAt: iso(now()), loadAtStart, loadAtEnd: deps.load() },
      processes: step.processes,
    });
  }
}
