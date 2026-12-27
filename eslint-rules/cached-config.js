// Only the local full-workspace commands select this config. Normal ESLint config
// discovery (including CI and --fix) never loads the cache.
import fs from "node:fs";
import { randomUUID } from "node:crypto";
// eslint-disable-next-line no-restricted-imports -- ESLint's ESM loader requires the extension.
import { loadLintConfig, workspaceSnapshot } from "./lint-cache.js";
// eslint-disable-next-line no-restricted-imports -- ESLint's ESM loader requires the extension.
import { directoryKey, sharedKey } from "./lint-inputs.js";

const root = process.cwd();

function inputs() {
  if (process.env.CI || process.env.NODE_OPTIONS || process.env.NODE_PATH) return undefined;
  return sharedKey(root, fs, {
    cli: process.argv[1],
    executable: process.execPath,
    versions: process.versions,
    platform: process.platform,
    arch: process.arch,
    flags: process.execArgv,
  });
}

export default await loadLintConfig({
  root,
  sharedKey: inputs,
  directoryKey: (path) => directoryKey(path, fs),
  // The input snapshot must precede rule initialization, including the registry read.
  loadConfig: async () => (await import("../eslint.config.js")).default,
  ...workspaceSnapshot(root, fs, randomUUID),
  onExit: (finish) => process.once("exit", finish),
});
