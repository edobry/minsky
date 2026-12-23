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
 *   bun scripts/smoke-claude-cli-review.ts --execute [--model <id>] [--file-tools]
 *
 * With `--file-tools` the diff calls a helper defined outside the diff, and the review is
 * given read_file/list_directory backed by a canned two-file repository. The call is only
 * wrong if you read the helper, so a finding on it shows the model used the tool.
 *
 * Output: a JSON summary on stdout. Exit 0 on pass, 1 on fail.
 */
import { runClaudeCliReview } from "../src/claude-cli-provider";
import { DEFAULT_PROVIDER_MODELS } from "../src/config";
import { buildCriticConstitution } from "../src/prompt";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";

const args = process.argv.slice(2);
const execute = args.includes("--execute");
const modelFlag = args.indexOf("--model");
const model = modelFlag >= 0 ? (args[modelFlag + 1] ?? "") : DEFAULT_PROVIDER_MODELS.anthropic;
const withFileTools = args.includes("--file-tools");

const CANNED_REPO: Record<string, string> = {
  "src/math.ts": `/** Clamp a value into a range. Note the argument order: bounds first. */
export function clamp(min: number, max: number, value: number): number {
  return Math.min(max, Math.max(min, value));
}
`,
  "src/pagination.ts": "// (see the diff)\n",
};

const FILE_TOOLS_DIFF = `diff --git a/src/pagination.ts b/src/pagination.ts
--- a/src/pagination.ts
+++ b/src/pagination.ts
@@ -1,5 +1,10 @@
+import { clamp } from "./math";
+
 export function pageCount(total: number, pageSize: number): number {
   return Math.ceil(total / pageSize);
 }
+
+export function safePage(page: number, total: number, pageSize: number): number {
+  return clamp(page, 1, pageCount(total, pageSize));
+}
`;
const toolLog: string[] = [];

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

${withFileTools ? FILE_TOOLS_DIFF : DIFF}`;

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
    systemPrompt: buildCriticConstitution(withFileTools, "normal", false),
    userPrompt: USER_PROMPT,
    timeoutMs: 10 * 60 * 1000,
    ...(withFileTools
      ? {
          fileTools: async (name: string, toolArgs: Record<string, unknown>) => {
            const path = String(toolArgs["path"] ?? "");
            toolLog.push(`${name}(${path})`);
            if (name === "list_directory") {
              // Immediate children only, as the real tool returns: a directory entry for a
              // deeper path, a file entry for a direct child.
              const prefix = path === "" ? "" : `${path}/`;
              const children = new Map<string, string>();
              for (const file of Object.keys(CANNED_REPO)) {
                if (!file.startsWith(prefix)) continue;
                const [first, ...rest] = file.slice(prefix.length).split("/");
                if (first) children.set(first, rest.length > 0 ? "dir" : "file");
              }
              const entries = [...children].map(([name, type]) => ({ name, type }));
              return JSON.stringify({ ok: true, entries });
            }
            const content = CANNED_REPO[path];
            return JSON.stringify(
              content === undefined
                ? { ok: false, error: "not_found" }
                : { ok: true, content, truncated: false }
            );
          },
        }
      : {}),
  });
  const conclude = result.toolCalls.find((call) => call.name === "conclude_review");
  const findings = result.toolCalls.filter((call) => call.name === "submit_finding");
  const readHelper = toolLog.includes("read_file(src/math.ts)");
  const pass =
    conclude !== undefined && result.toolCalls.length >= 2 && (!withFileTools || readHelper);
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
        fileToolCalls: toolLog,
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
  console.log(JSON.stringify({ pass: false, model, error: getLoggableErrorSummary(err) }));
  process.exit(1);
}
