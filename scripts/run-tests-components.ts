#!/usr/bin/env bun
/**
 * Runs the Cockpit component tests, those of `src/cockpit/web`, in several `bun test` processes
 * (`bun run test:components`). Usage and code: scripts/run-tests-hooks.ts.
 */
import { enableSynchronousStdout } from "@minsky/shared/stdout-sync";
import { runFolderSuite, type FolderSuite } from "./run-tests-hooks";

export const COMPONENTS_DIR = "src/cockpit/web";

export const COMPONENT_SUITE: FolderSuite = {
  name: "components",
  script: "run-tests-components.ts",
  dir: COMPONENTS_DIR,
  // The DOM comes first: @testing-library/react looks for it when it is imported.
  preloads: ["./tests/dom-setup.ts", "./tests/setup.ts"],
  // Also takes the place of the list in bunfig.toml, which leaves out this whole folder.
  ignore: [`${COMPONENTS_DIR}/dist/**`],
  // Every file was traced: none writes outside its own temporary folder or opens a port.
  runTogether: [],
};

if (import.meta.main) {
  enableSynchronousStdout();
  process.exit(await runFolderSuite(COMPONENT_SUITE, process.argv.slice(2)));
}
