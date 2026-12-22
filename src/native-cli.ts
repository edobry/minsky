#!/usr/bin/env bun
/**
 * Standalone native entry. The ordinary JS launcher handles the shim before
 * bringing up CLI configuration and DI. The native entry preserves that split.
 */
import process from "node:process";
import { activateNativeRuntime, resolveNativeAssetDir } from "@minsky/shared/native-distribution";
import { migrationAssetDigest } from "@minsky/shared/native-asset-digest";

declare const MINSKY_NATIVE_BUILD_COMMIT: string;

if (typeof MINSKY_NATIVE_BUILD_COMMIT === "undefined") {
  throw new Error("Build the native entry with bun run build:aot.");
}

const args = process.argv.slice(2);
if (args[0] === "mcp" && args[1] === "shim") {
  await import("./mcp/shim/entry");
} else {
  activateNativeRuntime(process.execPath);
  // Do not inherit source-checkout provenance from the process launching the binary.
  process.env.MINSKY_RUN_MODE = "native";
  process.env.MINSKY_LOADED_COMMIT = MINSKY_NATIVE_BUILD_COMMIT;
  delete process.env.MINSKY_PACKAGE_ROOT;
  if (args[0] === "__native-asset-digest" && args.length === 1) {
    // Build verification only: digest of the embedded migration payload, read
    // through the native path before any CLI, config or database code loads.
    const dir = resolveNativeAssetDir("storage/migrations/pg", "meta/_journal.json");
    if (!dir) throw new Error("Native asset digest needs the native runtime");
    process.stdout.write(`${migrationAssetDigest(dir)}\n`);
    process.exit(0);
  }
  await import("./cli");
}
