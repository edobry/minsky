// <id> <full|claim>: one blind check of one reported fault from findings-sample.json (mt#6069). Opus 5.6
// reads the code at the merge commit and says whether the fault is real. It is not told who reviewed
// the change first. "full" gives it the reporter's reasoning, "claim" only the one-sentence claim.
// Uses the frozen reviewer's own way of calling Claude (subscription, no API key). Posts nothing.
// FROZEN (environment variable, required): the root of the frozen checkout whose reviewer source is used.
import { execFileSync } from "node:child_process"; import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
const MAIN = `${import.meta.dirname}/../../../../../..`; const src = `${process.env.FROZEN}/services/reviewer/src`;
const [, , id, variant] = process.argv; const out = `${import.meta.dirname}/../checks/${id}-${variant}.json`; if (existsSync(out)) process.exit(0);
const f = JSON.parse(readFileSync(`${import.meta.dirname}/../findings-sample.json`, "utf8")).findings.find((x) => x.id === +id);
const { runClaudeCliReview } = await import(`${src}/claude-cli-provider.ts`); const { executeFileTool } = await import(`${src}/providers.ts`);
const git = (...a) => execFileSync("git", a, { cwd: MAIN, encoding: "utf8", maxBuffer: 2e8, stdio: ["ignore", "pipe", "ignore"] });
const tools = {
  async readFile(p) { try { return { kind: "text", content: git("show", `${f.merge}:${p}`), truncated: false }; } catch { return null; } },
  async listDirectory(p) { try { const q = p.replace(/^\.?\/?/, "").replace(/\/$/, ""); return git("ls-tree", f.merge, q ? `${q}/` : ".").trim().split("\n").filter(Boolean).map((l) => { const [m, n] = l.split("\t"); return { name: n.split("/").pop(), path: n, type: m.split(" ")[1] === "tree" ? "dir" : "file" }; }); } catch { return null; } },
};
let fileDiff = ""; try { fileDiff = git("diff", `${f.merge}^1`, f.merge, "--", f.file); } catch {}
const changed = git("diff", "--stat=200", `${f.merge}^1`, f.merge).slice(0, 20000);
const KINDS = "logic, error-handling, data-loss, security, concurrency, test-does-not-test, docs-or-comment-wrong, config-or-deploy, performance, other";
const system = `You check one claim about a code change that is already merged. A reviewer reported the fault below. Reviewers are often wrong: they misread code, miss a guard in another file, or report something the change did not bring in. Find out whether the claim is true. Do not review anything else and report no other faults.

## Method
- Read the named file and lines with the file tools. They read the repository at the merge commit.
- Read every other fact the claim rests on: callers, callees, settings, tests. A fact you did not read does not count.
- Try to refute the claim first. Look for the guard, the caller, the default or the test that makes it harmless or untrue.
- The diff of the named file shows what this change added or removed there. Use it to decide whether the change brought the fault in.

## Verdict: exactly one
- REAL-SERIOUS: the fault is in the merged code as claimed, came in or got worse with this change, and in a case that can really happen it causes wrong behaviour, lost data, a security or operations problem, or a test or check that cannot fail.
- REAL-MINOR: the fault is there and came with this change, but its effect is small: cosmetic, a very unlikely case, or a comment or document that is wrong without changing behaviour.
- PRE-EXISTING: the fault is there, but it was there before this change and the change did not make it worse.
- FALSE: the code does not do what the claim says, or something the claim missed makes it harmless.
- UNDECIDED: what you could read does not settle it.

## How to answer in the structured output
- conclude.summary starts with exactly: VERDICT: <verdict> | KIND: <one of: ${KINDS}> | and then at most four sentences naming the files and lines that settle it.
- conclude.event: REQUEST_CHANGES for REAL-SERIOUS, APPROVE for FALSE, COMMENT for the other three.
- findings: for REAL-SERIOUS one BLOCKING entry at the true place; for REAL-MINOR one NON-BLOCKING entry; for PRE-EXISTING one PRE-EXISTING entry; else empty.
- spec_verifications is empty. documentation_impact: say none is needed.
`;
const user = `## The claim to check

File: ${f.file}
Lines: ${f.line ?? "?"}${f.lineEnd ? `-${f.lineEnd}` : ""}
Claim: ${f.summary}
${variant === "full" ? `\nThe reporter's reasoning (unchecked, may be wrong):\n${f.details}\n` : ""}
## Files this change touched

${changed}

## What this change did to ${f.file}

\`\`\`diff
${fileDiff.slice(0, 60000) || "(no diff for this file in the change)"}
\`\`\`
`;
const env = { ...process.env }; delete env.CLAUDECODE; delete env.ANTHROPIC_API_KEY; const t0 = Date.now();
const r = await runClaudeCliReview({ model: "claude-opus-5-6", systemPrompt: system, userPrompt: user, timeoutMs: 600000, env, fileTools: (n, a) => executeFileTool(tools, n, a, 30000) });
const e = r.toolCalls.find((c) => c.name === "conclude_review")?.args; const m = /VERDICT:\s*([A-Z-]+)\s*\|\s*KIND:\s*([a-z-]+)/.exec(e?.summary ?? "");
writeFileSync(`${out}.part`, JSON.stringify({ id: +id, variant, pr: f.pr, at: new Date().toISOString(), seconds: Math.round((Date.now() - t0) / 1000), verdict: m?.[1] ?? null, kind: m?.[2] ?? null, event: e?.event, summary: e?.summary, findings: r.toolCalls.filter((c) => c.name === "submit_finding").map((c) => c.args), fileToolCalls: r.fileToolCalls, usage: r.usage }, null, 1)); renameSync(`${out}.part`, out);
console.log(id, variant, m?.[1], m?.[2]);
