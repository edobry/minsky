#!/usr/bin/env bun
/**
 * Read one copy of existing structured JSON or diagnostic lines from stdin.
 * bun scripts/report-internal-ai-usage.ts 2026-01-01T00:00:00Z 2026-01-02T00:00:00Z < run.log
 * The range includes the first timestamp and excludes the second. Use timezone-qualified dates.
 * Use one copy of each log. Cockpit writes structured records to logs/cockpit-daemon.log
 * in its state directory. Long-running services with redirected stderr emit diagnostic lines.
 * One-shot CLI commands and terminals normally drop info events. Missing records are invisible.
 * The report reads stdin, writes aggregate JSON to stdout and makes no network requests.
 *
 * Structured callers include cognition, rule suggestions, authorship and relevance judgments,
 * detector confirmation, direction analysis, AI review and the field-compliance experiment.
 * Embedding callers include task, memory, knowledge, principal corpus and transcript indexing
 * and search, similarity search, tool indexing, detector nomination, config diagnostics,
 * calibration, capability replay and latency measurement.
 *
 * The installed generation SDK reports Anthropic cache reads and creation outside input.
 * OpenAI and Google include reads in input. Google's adapter omits the read count. Morph's
 * cache convention is unknown. The embedding paths expose no cache counts. A null sum means
 * there were no reported values. Use each field's reported count to spot partial sums.
 * Unknown model labels collapse to "other". Out-of-scope SDK calls include direct knowledge
 * conflict reconciliation. Local hashing is counted per invocation, including array inputs.
 */
import { InternalUsageReport } from "@minsky/domain/ai/internal-usage-report";

const [from, to, extra] = Bun.argv.slice(2);
if (!from || !to || extra !== undefined) {
  throw new Error("Usage: bun scripts/report-internal-ai-usage.ts <from-ISO> <to-ISO> < run.log");
}
const report = new InternalUsageReport(Date.parse(from), Date.parse(to));
for await (const line of console) report.addLine(line);
console.log(JSON.stringify(report.result(), null, 2));
