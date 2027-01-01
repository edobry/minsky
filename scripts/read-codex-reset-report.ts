#!/usr/bin/env bun
/**
 * Local owner-only aggregate. No provider query or transcript access. Identifiers
 * from the private book are checked, then omitted from the returned summary.
 */
import { defaultCapacityStateDir } from "@minsky/domain/capacity/live";
import { codexOwner, parseWorkDeadline, readCodexPaceReport } from "./notice-pace";
import { readSavedReset } from "@minsky/domain/capacity/reset-summary";
import { parseReportBook } from "@minsky/domain/capacity/reset-receipts";
import { localAccount } from "../src/commands/ops/codex-identity";
import { readPrivateReset, resetBinding } from "../src/commands/ops/reset-store";

async function latest() {
  return readSavedReset({
    now: Date.now,
    binding: async () => {
      const account = await localAccount();
      return account ? resetBinding(account) : null;
    },
    book: () => readPrivateReset("reports", parseReportBook),
  });
}

async function run(args: readonly string[]) {
  if (!args.length) {
    const report = await latest();
    console.log(
      JSON.stringify(report ? { status: "reported", report } : { status: "unavailable" })
    );
    return 0;
  }
  const goal = args[0] === "--pace-until" ? parseWorkDeadline(args.slice(1)) : null;
  if (!goal && !(args.length === 1 && args[0] === "--pace")) return 2;
  const report = await readCodexPaceReport(
    { stateDir: defaultCapacityStateDir(), owner: codexOwner, now: Date.now },
    goal ?? undefined
  );
  console.log(
    JSON.stringify(report ? { status: "comparison", report } : { status: "unavailable" })
  );
  return 0;
}

if (import.meta.main) {
  try {
    process.exitCode = await run(Bun.argv.slice(2));
  } catch {
    // intentional-swallow: a private record failure must not reveal an identity or a path.
    console.error("The local Codex reset report could not be read.");
    process.exitCode = 1;
  }
}
