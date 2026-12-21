/**
 * Thin opt-in recorder for the dispatch ledger (mt#5584). Takes one JSON
 * command (argv[2] or stdin) and applies it to the private local ledger.
 * Does nothing unless MINSKY_DISPATCH_LEDGER=1.
 *
 *   MINSKY_DISPATCH_LEDGER=1 bun scripts/record-dispatch-ledger.ts '{"command":"report"}'
 */
import {
  applyLedgerCommand,
  openDispatchLedger,
  type LedgerCommand,
} from "../packages/domain/src/capacity/dispatch-ledger-recorder";

const raw = process.argv[2] ?? (await Bun.stdin.text());
const opened = await openDispatchLedger();
if (!opened) {
  console.error("dispatch ledger is opt-in: set MINSKY_DISPATCH_LEDGER=1");
  process.exit(2);
}
try {
  console.log(JSON.stringify(applyLedgerCommand(opened.ledger, JSON.parse(raw) as LedgerCommand)));
} catch (error) {
  console.error(error instanceof Error ? error.message : "ledger-error");
  process.exitCode = 1;
} finally {
  opened.close();
}
