/**
 * For each daemon the tray runs from the checkout: which changed files make it
 * restart. The status cards count a daemon "behind" only for these (mt#5532);
 * a card with a wider rule reports, and after the bound raises an anomaly for,
 * a restart that is never going to happen.
 *
 * The deploy-surface map answers a different question (which hosted service a
 * merge rebuilds) and is not the rule here.
 *
 * Root manifests: the MCP and cockpit daemons do not restart for them (see
 * `filesThatRestartTheMcpDaemon`; the cockpit's watcher covers source trees
 * only). The reviewer restarts for `package.json`, `bun.lock` and
 * `tsconfig.json`, and ops for `package.json` and `bun.lock`: both wait for an
 * idle moment first, so their own rules take the restart, and the cards follow.
 */

import { filesThatStaleTheReviewer } from "@minsky/domain/deployment/reviewer-restart-rule";
import { filesThatStaleTheOpsDaemon } from "../../commands/ops/staleness-exit";
import { filesThatRestartTheMcpDaemon } from "../../mcp/staleness-detector";

export type RestartRule = (changedFiles: readonly string[]) => string[];

// The cockpit daemon is restarted by the tray's source watcher, which is Rust
// (`cockpit-tray/src-tauri/src/watcher_backend.rs`) and cannot be imported.
// These lists copy `BACKEND_WALK_EXCLUDES`, the `EXTS` / `TEST_EXTS` of
// `is_backend_module_file` and `is_editor_temp_file` (`watcher_web.rs`);
// `restart-rules.test.ts` reads those files and fails when they differ. The
// watched roots, `cockpit_backend_roots`, are the MCP daemon's: `src/` and
// every `packages/<pkg>/src/`.
//
// One difference remains. The watcher takes its roots when the tray starts, so
// a package added later is not watched until the tray restarts. This rule
// still counts it: the daemon really is running the older code, and the card
// says so. The cockpit declares no restart bound, so no anomaly follows.
export const COCKPIT_EXCLUDED_DIRS: readonly string[] = [
  "web",
  "node_modules",
  ".git",
  "dist",
  "__fixtures__",
  "__tests__",
  "__mocks__",
  "fixtures",
];
export const COCKPIT_MODULE_EXTENSIONS: readonly string[] = [".ts", ".mts", ".cts", ".json"];
export const COCKPIT_TEST_EXTENSIONS: readonly string[] = [
  ".test.ts",
  ".test.mts",
  ".test.cts",
  ".test.json",
  ".spec.ts",
  ".spec.mts",
  ".spec.cts",
  ".spec.json",
];

export const EDITOR_TEMP_PREFIXES: readonly string[] = [".", "#"];
export const EDITOR_TEMP_SUFFIXES: readonly string[] = ["~", ".tmp", ".swp"];

/** The changed files the tray's backend watcher restarts the cockpit daemon for. */
export function filesThatRestartTheCockpitDaemon(
  changedFiles: readonly string[],
  sourceRoots: readonly string[]
): string[] {
  return changedFiles.filter((file) => {
    const root = sourceRoots.find((candidate) => file.startsWith(candidate));
    if (root === undefined) return false;
    const segments = file.slice(root.length).split("/");
    if (segments.some((segment) => COCKPIT_EXCLUDED_DIRS.includes(segment))) return false;
    const name = segments[segments.length - 1] ?? "";
    if (EDITOR_TEMP_PREFIXES.some((prefix) => name.startsWith(prefix))) return false;
    if (EDITOR_TEMP_SUFFIXES.some((suffix) => name.endsWith(suffix))) return false;
    return (
      COCKPIT_MODULE_EXTENSIONS.some((ext) => name.endsWith(ext)) &&
      !COCKPIT_TEST_EXTENSIONS.some((ext) => name.endsWith(ext))
    );
  });
}

/**
 * The restart rule of the locally run `service`, or undefined for a service
 * with no daemon of its own here. `sourceRoots` is read at each comparison, so
 * a workspace package added by a later commit is covered.
 */
export function localRestartRule(
  service: string,
  sourceRoots: () => string[]
): RestartRule | undefined {
  switch (service) {
    case "minsky-mcp":
      return (files) => filesThatRestartTheMcpDaemon(files, sourceRoots());
    case "cockpit":
      return (files) => filesThatRestartTheCockpitDaemon(files, sourceRoots());
    case "reviewer":
      return filesThatStaleTheReviewer;
    case "minsky-ops":
      return filesThatStaleTheOpsDaemon;
    default:
      return undefined;
  }
}
