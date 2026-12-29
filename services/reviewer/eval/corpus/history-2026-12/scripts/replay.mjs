// <pull request> <merge commit> <run>: one fresh review of a merged change by Opus 5.6, with the frozen
// reviewer of the mt#6069 workspace (FROZEN). Posts nothing. Same method as ../replay-merged.mjs.
// FROZEN (environment variable, required): the root of the frozen checkout whose reviewer source is used.
import { execFileSync } from "node:child_process"; import { existsSync, renameSync, writeFileSync } from "node:fs";
const MAIN = `${import.meta.dirname}/../../../../../..`; const src = `${process.env.FROZEN}/services/reviewer/src`;
const [, , pr, merge, run] = process.argv; const out = `${import.meta.dirname}/../results/${pr}-${run}.json`; if (existsSync(out)) process.exit(0);
const { buildCriticConstitution, buildReviewPrompt } = await import(`${src}/prompt.ts`); const { runClaudeCliReview } = await import(`${src}/claude-cli-provider.ts`); const { executeFileTool } = await import(`${src}/providers.ts`);
const git = (...a) => execFileSync("git", a, { cwd: MAIN, encoding: "utf8", maxBuffer: 2e8, stdio: ["ignore", "pipe", "ignore"] });
const diff = git("diff", `${merge}^1`, merge, "--", ".", ":(exclude)*_snapshot.json", ":(exclude)*.lock");
const meta = JSON.parse(execFileSync("gh", ["api", `repos/edobry/minsky/pulls/${pr}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
const tools = {
  async readFile(p) { try { return { kind: "text", content: git("show", `${merge}:${p}`), truncated: false }; } catch { return null; } },
  async listDirectory(p) { try { const q = p.replace(/^\.?\/?/, "").replace(/\/$/, ""); return git("ls-tree", merge, q ? `${q}/` : ".").trim().split("\n").filter(Boolean).map((l) => { const [m, n] = l.split("\t"); return { name: n.split("/").pop(), path: n, type: m.split(" ")[1] === "tree" ? "dir" : "file" }; }); } catch { return null; } },
};
const system = buildCriticConstitution(true, "normal", true, false);
const user = buildReviewPrompt({ prNumber: +pr, prTitle: meta.title, prBody: meta.body ?? "", taskSpec: null, diff, authorshipTier: 2, branchName: meta.head.ref, baseBranch: "main" });
const env = { ...process.env }; delete env.CLAUDECODE; delete env.ANTHROPIC_API_KEY; const t0 = Date.now();
const r = await runClaudeCliReview({ model: "claude-opus-5-6", systemPrompt: system, userPrompt: user, timeoutMs: 900000, env, fileTools: (n, a) => executeFileTool(tools, n, a, 30000) });
const findings = r.toolCalls.filter((c) => c.name === "submit_finding").map((c) => c.args); const e = r.toolCalls.find((c) => c.name === "conclude_review")?.args;
writeFileSync(`${out}.part`, JSON.stringify({ pr: +pr, merge, run: +run, at: new Date().toISOString(), seconds: Math.round((Date.now() - t0) / 1000), files: meta.changed_files, additions: meta.additions, deletions: meta.deletions, diffChars: diff.length, event: e?.event, summary: e?.summary, findings, fileToolCalls: r.fileToolCalls, usage: r.usage }, null, 1)); renameSync(`${out}.part`, out);
console.log(pr, run, e?.event, findings.filter((f) => f.severity === "BLOCKING").length, "blocking");
