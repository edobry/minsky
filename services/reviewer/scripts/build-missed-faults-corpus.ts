#!/usr/bin/env bun
/**
 * Builds `eval/corpus/missed-faults-v1.jsonl` from the data of the analysis that
 * drew and checked the findings. Runs no model and draws no sample.
 *
 *   bun services/reviewer/scripts/build-missed-faults-corpus.ts <analysis-folder> [--out <file>]
 *
 * The folder holds `findings-sample.json` and `checks/<case>-full.json`, plus
 * `checks/<case>-claim.json` for the cases checked twice. It is only read.
 * The code around each finding is read with git from this repository at the
 * finding's merge commit.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  MISSED_FAULT_VERDICTS,
  validateMissedFaultRow,
  type MissedFaultRow,
} from "../src/missed-faults-corpus";
import { extractContextWindow } from "./mine-ground-truth-corpus";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUT = join(SCRIPT_DIR, "..", "eval", "corpus", "missed-faults-v1.jsonl");
const GIT_TIMEOUT_MS = 60_000;

const findingSchema = z.object({
  id: z.number().int().positive(),
  pr: z.number().int().positive(),
  merge: z.string().regex(/^[0-9a-f]{40}$/),
  model: z.string(),
  file: z.string(),
  line: z.number().int().positive(),
  lineEnd: z.number().int().positive().nullable(),
  summary: z.string(),
  details: z.string(),
});

const sampleSchema = z.object({ findings: z.array(findingSchema) });

export type SampledFinding = z.infer<typeof findingSchema>;

export interface CorpusInputs {
  findings: readonly SampledFinding[];
  /** The parsed check record of a case, or undefined when there is none. */
  readCheck: (caseId: number, variant: "full" | "claim") => unknown;
  /** The file's text at the commit, or undefined when it does not exist there. */
  readFileAt: (commit: string, path: string) => string | undefined;
}

const checkSchema = z.object({
  id: z.number(),
  pr: z.number(),
  verdict: z.string().nullable(),
  kind: z.string().nullable(),
  at: z.string(),
});

function readVerdict(record: unknown, finding: SampledFinding, variant: "full" | "claim") {
  const where = `case ${finding.id} (pull request ${finding.pr}), ${variant} check`;
  const parsed = checkSchema.safeParse(record);
  if (!parsed.success) throw new Error(`${where}: unreadable check record`);
  const check = parsed.data;
  if (check.id !== finding.id || check.pr !== finding.pr) {
    throw new Error(`${where}: the record belongs to case ${check.id}, pull request ${check.pr}`);
  }
  if (!MISSED_FAULT_VERDICTS.some((v) => v === check.verdict)) {
    throw new Error(`${where}: unknown verdict ${JSON.stringify(check.verdict)}`);
  }
  return check;
}

function buildRow(finding: SampledFinding, inputs: CorpusInputs): MissedFaultRow {
  const where = `case ${finding.id} (pull request ${finding.pr})`;

  const fullRecord = inputs.readCheck(finding.id, "full");
  if (fullRecord === undefined) throw new Error(`${where}: no check`);
  const full = readVerdict(fullRecord, finding, "full");

  const claimRecord = inputs.readCheck(finding.id, "claim");
  const claim = claimRecord === undefined ? undefined : readVerdict(claimRecord, finding, "claim");

  const source = inputs.readFileAt(finding.merge, finding.file);
  if (source === undefined) {
    throw new Error(`${where}: ${finding.file} does not exist at ${finding.merge}`);
  }
  if (finding.line > source.split("\n").length) {
    throw new Error(`${where}: ${finding.file} has no line ${finding.line} at ${finding.merge}`);
  }

  const validation = validateMissedFaultRow({
    id: `pr-${finding.pr}-mf${String(finding.id).padStart(3, "0")}`,
    corpusVersion: "v1",
    source: "fresh-review-checked",
    prNumber: finding.pr,
    mergeCommit: finding.merge,
    firstReviewModel: finding.model,
    finding: {
      file: finding.file,
      line: finding.line,
      lineEnd: finding.lineEnd,
      summary: finding.summary,
      details: finding.details,
    },
    check: {
      verdict: full.verdict,
      kind: full.kind,
      checkedAt: full.at,
      claimOnlyVerdict: claim?.verdict ?? null,
    },
    codeContextWindow: extractContextWindow(source, finding.line),
  });
  if (!validation.ok) throw new Error(`${where}: ${validation.error}`);
  return validation.row;
}

/** Build the rows, ordered by case number so the output does not depend on input order. */
export function buildMissedFaultRows(inputs: CorpusInputs): MissedFaultRow[] {
  return [...inputs.findings]
    .sort((a, b) => a.id - b.id)
    .map((finding) => buildRow(finding, inputs));
}

export function serializeMissedFaults(rows: readonly MissedFaultRow[]): string {
  return rows.map((row) => `${JSON.stringify(row)}\n`).join("");
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function gitReadFileAt(commit: string, path: string): string | undefined {
  const result = Bun.spawnSync(["git", "cat-file", "blob", `${commit}:${path}`], {
    cwd: SCRIPT_DIR,
    timeout: GIT_TIMEOUT_MS,
  });
  if (result.success) return result.stdout.toString("utf8");
  // git exits 128 when the path or commit is absent; anything else is a real failure.
  if (result.exitCode === 128) return undefined;
  throw new Error(`git cat-file failed for ${commit}:${path}: ${String(result.stderr)}`);
}

function main(argv: readonly string[]): void {
  const outFlag = argv.indexOf("--out");
  const outPath = outFlag === -1 ? DEFAULT_OUT : argv[outFlag + 1];
  const folder = argv.find(
    (arg, i) => !arg.startsWith("--") && (outFlag === -1 || i !== outFlag + 1)
  );
  if (folder === undefined || outPath === undefined) {
    throw new Error("usage: build-missed-faults-corpus.ts <analysis-folder> [--out <file>]");
  }

  const sample = sampleSchema.parse(readJson(join(folder, "findings-sample.json")));
  const rows = buildMissedFaultRows({
    findings: sample.findings,
    readCheck: (caseId, variant) => {
      const path = join(folder, "checks", `${caseId}-${variant}.json`);
      return existsSync(path) ? readJson(path) : undefined;
    },
    readFileAt: gitReadFileAt,
  });
  writeFileSync(outPath, serializeMissedFaults(rows));

  const counts = MISSED_FAULT_VERDICTS.map(
    (verdict) => `${verdict} ${rows.filter((r) => r.check.verdict === verdict).length}`
  );
  process.stdout.write(`wrote ${rows.length} rows: ${counts.join(", ")}\n`);
}

if (import.meta.main) {
  main(process.argv.slice(2));
}
