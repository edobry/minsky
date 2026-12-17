#!/usr/bin/env bun
// Include new tests before staging them locally. Git skips ignored dependencies
// and build outputs and reports each finding with its file and line number.
const scan = Bun.spawnSync(
  [
    "git",
    "grep",
    "--untracked",
    "-nE",
    "-e",
    String.raw`expect\(true\)\.toBe\(true\)`,
    "-e",
    "// [Pp]laceholder|// (TODO|FIXME).*test",
    "--",
    "*.test.ts",
    "*.test.tsx",
    "*.test.js",
  ],
  { stdout: "inherit", stderr: "inherit" }
);

// Only grep's "no matches" status is a pass. A failed scan must fail CI.
if (scan.exitCode === 0) {
  console.error("Replace the flagged placeholders with meaningful tests.");
  process.exit(1);
}
if (scan.exitCode !== 1) {
  console.error("Could not scan for placeholder tests.");
  process.exit(2);
}
