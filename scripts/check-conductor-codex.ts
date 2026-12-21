#!/usr/bin/env bun
/** Verify the production read path without printing account, limits or connection data. */
import { liveCodexReading } from "../src/cockpit/conductor-codex-reading";
import { parseAssessment, readingIssue } from "../src/cockpit/web/lib/conductor";

const result = await liveCodexReading();
if (result.status !== "ok") {
  console.error("Codex reading unavailable", result.reason);
  process.exitCode = 1;
} else {
  const { source, rows } = parseAssessment(JSON.stringify(result.reading), Date.now());
  if (source !== "Codex" || !rows.length) throw new Error("Unexpected Codex projection");
  console.log(
    JSON.stringify({
      source,
      windows: rows.length,
      current: rows.filter((row) => !readingIssue(row, Date.now())).length,
    })
  );
}
