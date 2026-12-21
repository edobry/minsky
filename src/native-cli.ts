#!/usr/bin/env bun
/**
 * Standalone native entry. The ordinary JS launcher handles the shim before
 * bringing up CLI configuration and DI. The native entry preserves that split.
 */
import process from "node:process";
import { activateNativeRuntime } from "@minsky/shared/native-distribution";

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
  await import("./cli");
}
