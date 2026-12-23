/**
 * Opt-in recording path for the dispatch ledger (mt#5584): opens the private
 * local SQLite ledger and applies one event. I/O edge only; it never changes
 * dispatch behavior, schedules, polls or reads credentials.
 *
 * Opt-in: nothing opens or writes unless `MINSKY_DISPATCH_LEDGER=1`.
 */
import { Database } from "bun:sqlite";
import { join } from "node:path";
import {
  DispatchLedger,
  baselineMetrics,
  type CompletionInput,
  type DecisionInput,
} from "./dispatch-ledger";
import { defaultCapacityStateDir, ensurePrivateDir, ensurePrivateFile } from "./live";
import { SqliteLedgerStore } from "./sqlite-ledger-store";

export const LEDGER_ENV = "MINSKY_DISPATCH_LEDGER";
export const LEDGER_FILE_NAME = "dispatch-ledger.sqlite";

export interface OpenedLedger {
  readonly ledger: DispatchLedger;
  close(): void;
}

export interface OpenOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly stateDir?: string;
  readonly now?: () => number;
  /** Test seams: private-path preparation and database opening. */
  readonly prepare?: (dir: string, path: string) => Promise<void>;
  readonly open?: (path: string) => Database;
}

/** Returns null unless opted in. The file lives in an owner-only directory at mode 0600. */
export async function openDispatchLedger(options: OpenOptions = {}): Promise<OpenedLedger | null> {
  if ((options.env ?? process.env)[LEDGER_ENV] !== "1") return null;
  const dir = options.stateDir ?? defaultCapacityStateDir();
  const path = join(dir, LEDGER_FILE_NAME);
  await (
    options.prepare ??
    (async (d, p) => {
      await ensurePrivateDir(d);
      await ensurePrivateFile(p);
    })
  )(dir, path);
  const db = (options.open ?? ((p) => new Database(p)))(path);
  return {
    ledger: new DispatchLedger(new SqliteLedgerStore(db), options.now ?? Date.now),
    close: () => db.close(),
  };
}

export type LedgerCommand =
  | { command: "decide"; decision: DecisionInput }
  | { command: "acknowledge"; decisionId: string; ackId: string; applied: boolean }
  | { command: "launch"; decisionId: string; launchId: string }
  | { command: "complete"; decisionId: string; completion: CompletionInput }
  | { command: "report" };

/** Applies one command. Throws the ledger's refusal verbatim; never swallows it. */
export function applyLedgerCommand(ledger: DispatchLedger, cmd: LedgerCommand): unknown {
  switch (cmd.command) {
    case "decide":
      return { recorded: ledger.recordDecision(cmd.decision) };
    case "acknowledge":
      return { recorded: ledger.acknowledge(cmd.decisionId, cmd.ackId, cmd.applied) };
    case "launch":
      return { recorded: ledger.recordLaunch(cmd.decisionId, cmd.launchId) };
    case "complete":
      return { recorded: ledger.recordCompletion(cmd.decisionId, cmd.completion) };
    case "report": {
      const records = ledger.records();
      return { baseline: baselineMetrics(records), records };
    }
  }
}
