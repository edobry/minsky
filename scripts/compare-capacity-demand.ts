#!/usr/bin/env bun
/** Compare past worker choices using supplied anonymous aggregates or one invented example. */
import { demandReport } from "../packages/domain/src/capacity/demand-report";
import { exampleDemandReplay } from "../packages/domain/src/capacity/demand-report-fixtures";

const [mode, ...rest] = Bun.argv.slice(2);
if (rest.length || (mode !== "--synthetic" && mode !== "--stdin")) {
  console.error("Use --synthetic for the example, or --stdin with an anonymous decision record.");
  process.exit(2);
}

let data: unknown;
if (mode === "--synthetic") {
  data = exampleDemandReplay();
} else {
  try {
    data = JSON.parse(await Bun.stdin.text());
  } catch {
    // A parser exception can include the supplied record.
    console.error("Could not read an aggregate JSON document.");
    process.exit(2);
  }
}

const report = demandReport(data);
if (report.kind === "rejected") {
  console.error("Invalid aggregate document. Check the fields in docs/conductor-demand.md.");
  process.exit(2);
}
console.log(
  JSON.stringify(
    {
      source: mode === "--synthetic" ? "synthetic" : "supplied",
      ...report,
      interpretation:
        "Forecast errors describe observed choices only. Changed rankings do not establish gains on other models.",
    },
    null,
    2
  )
);
