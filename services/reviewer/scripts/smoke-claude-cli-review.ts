#!/usr/bin/env bun
/**
 * Live smoke test for the Claude CLI review path.
 *
 * Runs ONE real review through `claude -p` on the signed-in subscription, against a small
 * fixed diff with a planted defect, and checks that the structured result maps to tool
 * calls. Nothing is posted anywhere.
 *
 * Without `--execute` it prints what it would do and exits 0: a real run spends plan usage.
 *
 *   bun scripts/smoke-claude-cli-review.ts --execute [--model <id>]
 *
 * Output: a JSON summary on stdout. Exit 0 on pass, 1 on fail.
 */
import { runClaudeCliReview } from "../src/claude-cli-provider";
import { buildCriticConstitution } from "../src/prompt";

const args = process.argv.slice(2);
const execute = args.includes("--execute");
const modelFlag = args.indexOf("--model");
const model = modelFlag >= 0 ? (args[modelFlag + 1] ?? "") : "claude-sonnet-4-6";

const DIFF = `diff --git a/src/pagination.ts b/src/pagination.ts
--- a/src/pagination.ts
+++ b/src/pagination.ts
@@ -1,6 +1,10 @@
 export function pageCount(total: number, pageSize: number): number {
-  return Math.ceil(total / pageSize);
+  // Number of pages needed to show every item.
+  return Math.floor(total / pageSize);
 }
+
+export function lastPageSize(total: number, pageSize: number): number {
+  return total % pageSize;
+}
`;

const USER_PROMPT = `## Pull request

Title: Simplify pagination helpers
Author: someone

## Description

Tidies pageCount and adds lastPageSize.

## Diff

${DIFF}`;

if (!execute) {
  console.log(
    `DRY RUN: would run one review on model "${model}" through the claude CLI ` +
      `(spends subscription usage). Re-run with --execute.`
  );
  process.exit(0);
}

try {
  const result = await runClaudeCliReview({
    model,
    systemPrompt: buildCriticConstitution(false, "normal", true),
    userPrompt: USER_PROMPT,
    timeoutMs: 10 * 60 * 1000,
  });
  const conclude = result.toolCalls.find((call) => call.name === "conclude_review");
  const findings = result.toolCalls.filter((call) => call.name === "submit_finding");
  const pass = conclude !== undefined && result.toolCalls.length >= 2;
  console.log(
    JSON.stringify(
      {
        pass,
        model,
        toolCalls: result.toolCalls.map((call) => call.name),
        event: conclude?.name === "conclude_review" ? conclude.args.event : null,
        findings: findings.map((call) =>
          call.name === "submit_finding"
            ? { severity: call.args.severity, file: call.args.file, line: call.args.line }
            : null
        ),
        guard: result.concludeReviewGuard,
        usage: result.usage,
        runLatenciesMs: result.runLatenciesMs,
      },
      null,
      2
    )
  );
  process.exit(pass ? 0 : 1);
} catch (err) {
  console.log(
    JSON.stringify({ pass: false, model, error: err instanceof Error ? err.message : String(err) })
  );
  process.exit(1);
}
