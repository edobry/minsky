#!/usr/bin/env bun
/** Verify the production read path without printing account, limits or connection data. */
import { liveCodexReading } from "../src/cockpit/conductor-codex-reading";
import { isAged, parseAssessment, readingIssue } from "../src/cockpit/web/lib/conductor";

const result = await liveCodexReading();
if (result.status !== "ok") {
  console.error("Codex reading unavailable", result.reason);
  process.exitCode = 1;
} else {
  const { source, rows } = parseAssessment(JSON.stringify(result.reading), Date.now());
  if (source !== "Codex" || !rows.length) throw new Error("Unexpected Codex projection");
  const at = Date.now();
  const comparable = rows.filter((row) => !readingIssue(row, at));
  console.log(
    JSON.stringify({
      source,
      windows: rows.length,
      comparable: comparable.length,
      current: comparable.filter((row) => !isAged(row, at)).length,
    })
  );
}
