#!/usr/bin/env bun
/**
 * Local owner-only aggregate. No provider query or transcript access. Identifiers
 * from the private book are checked, then omitted from the returned summary.
 */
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

if (import.meta.main) {
  if (Bun.argv.length !== 2) {
    process.exitCode = 2;
  } else {
    try {
      const report = await latest();
      console.log(
        JSON.stringify(report ? { status: "reported", report } : { status: "unavailable" })
      );
    } catch {
      // intentional-swallow: a private record failure must not reveal an identity or a path.
      console.error("The local Codex reset report could not be read.");
      process.exitCode = 1;
    }
  }
}
