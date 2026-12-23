#!/usr/bin/env bun
/**
 * Read-only demand-estimation report (mt#5586). Writes nothing, makes no network
 * calls, reads no credentials. Egress channels: stdout only.
 *
 *   bun scripts/estimate-capacity-demand.ts                       real: no outcomes supplied
 *   bun scripts/estimate-capacity-demand.ts --outcomes <file>     real: a local JSON file
 *   bun scripts/estimate-capacity-demand.ts --synthetic           invented fixtures, labelled
 *
 * The outcomes file is `{ "measured": [...], "manual": [...] }`, row shapes in
 * packages/domain/src/capacity/demand-estimate.ts. Nothing in the repository
 * produces such rows yet, so the real eligible count is 0 unless you supply a file.
 */
import { readFileSync } from "node:fs";
import { evaluateHoldout, screenOutcomes } from "../packages/domain/src/capacity/demand-estimate";
import { syntheticCorpus, SYNTHETIC_NOW } from "../packages/domain/src/capacity/demand-fixtures";

const args = process.argv.slice(2);
const synthetic = args.includes("--synthetic");
const fileIdx = args.indexOf("--outcomes");
const file = fileIdx >= 0 ? args[fileIdx + 1] : undefined;
if (fileIdx >= 0 && (file === undefined || file.startsWith("--"))) {
  console.error("--outcomes requires a file path");
  process.exit(2);
}
if (synthetic && file !== undefined) {
  console.error(
    "--synthetic and --outcomes are mutually exclusive: never mix invented and real rows"
  );
  process.exit(2);
}

let measured: unknown[] = [];
let manual: unknown[] = [];
if (synthetic) measured = syntheticCorpus();
else if (file !== undefined) {
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  const obj = (parsed ?? {}) as { measured?: unknown; manual?: unknown };
  measured = Array.isArray(obj.measured) ? obj.measured : [];
  manual = Array.isArray(obj.manual) ? obj.manual : [];
}

const now = synthetic ? SYNTHETIC_NOW + 30 * 24 * 3_600_000 : Date.now();
const screened = screenOutcomes(measured, { now, manual });
console.log(
  JSON.stringify(
    {
      data: synthetic
        ? "SYNTHETIC (invented, not measured)"
        : file
          ? `real: ${file}`
          : "real: none supplied",
      supplied: measured.length,
      eligible: screened.eligible.length,
      manualEstimates: screened.manual.length,
      rejected: screened.rejected,
      holdout: evaluateHoldout(screened.eligible),
    },
    null,
    2
  )
);
