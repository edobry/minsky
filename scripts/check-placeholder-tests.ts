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
  { stdout: "inherit", stderr: "pipe" }
);

// Git can return 1 for both a clean scan and an unreadable file. Only
// accept "no matches" when Git also finished without diagnostics.
if (scan.stderr.length > 0 || (scan.exitCode !== 0 && scan.exitCode !== 1)) {
  process.stderr.write(scan.stderr);
  console.error("Could not scan for placeholder tests.");
  process.exit(2);
}
if (scan.exitCode === 0) {
  console.error("Replace the flagged placeholders with meaningful tests.");
  process.exit(1);
}
