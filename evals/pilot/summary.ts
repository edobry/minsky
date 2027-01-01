#!/usr/bin/env bun
// Offline report. Only trials with a recorded model session, a valid Harbor
// reward and independently executed tests qualify for the scored table.
const results: Record<string, string | number>[] = [];
const excluded: string[] = [];
// mt#5428: every trial's usage, scored or not, including invalid and failed ones.
const accounting: Record<string, string | number>[] = [];
const UNVERIFIED = "unverified";
const usdOf = (meta: any) => meta?.usd == null ? "" : Number(meta.usd).toFixed(7);
// Older trials predate these fields: read them as unrecorded, never as verified.
const usdSource = (meta: any) => meta?.usd_source ?? (meta?.usd == null ? "unavailable"
  : meta.auth === "claude.ai" ? "client-reported" : "list-price-cited");
const observedModels = (meta: any): string => (meta?.models_observed ?? meta?.confirmed_models?.map((m: string[]) => m[0]) ?? []).join("+");
// Development prompt protocol. A development trial recorded without one ran the earlier guided prompt,
// which named the grading-modified test files; it never pools or pairs with an unguided trial.
const devProtocol = (meta: any) => meta?.dev_protocol ?? (Bun.env.HARBOR_DEV ? "guided-unrecorded" : "none");
// Pairing key: two arms are comparable only when everything but the arm matches.
const comparisonKey = (task: string, meta: any) => {
  const parts = meta.harness_fingerprint?.parts;
  const limits = parts?.limits ? Object.fromEntries(Object.entries(parts.limits)
    // What an arm may differ in. The stock Codex arm turns project instructions off, which it records as a limit of 0.
    .filter(([k]) => !["tools", "delegation", "instructions_max_bytes"].includes(k))) : "unrecorded";
  return JSON.stringify([task, meta.provider ?? (meta.auth === "claude.ai" ? "claude" : "codex"),
    observedModels(meta) || meta.model, meta.effort_requested ?? "high", meta.effort_observed ?? UNVERIFIED,
    meta.client_version ?? "unrecorded", parts?.minsky?.head ?? "unrecorded", parts?.runner ?? "unrecorded", limits,
    devProtocol(meta)]);
};
// Google's plan reports its own meter, read before and after each Gemini trial (agent/gemini.py). It moves in steps of
// about one point and counts any other use of the plan at the time. Readings of two different weeks say nothing about
// the trial, nor does a meter that went up, which Google's does now and then.
const planPoints = (meta: any): string => {
  const [before, after] = [meta.plan_before, meta.plan_after].map(m => m?.["gemini-weekly"]);
  const comparable = typeof before?.left === "number" && typeof after?.left === "number" && before.renews === after.renews;
  return comparable && after.left <= before.left ? (100 * (before.left - after.left)).toFixed(6) : "";
};
// Gemini trials count their tokens in two ways; "false" means the two disagree and tokens and cost are doubtful.
const usageAgrees = (meta: any) => meta?.usage_agrees == null ? "" : String(meta.usage_agrees);
class IncomparableArms extends Error {}
function compareArms(rows: Record<string, string | number>[]) {
  const keys = new Set(rows.map(r => r.comparison_key));
  if (keys.size !== 1) throw new IncomparableArms("Refusing to compare arms across " + keys.size + " comparison keys");
  const arm = (name: string) => rows.filter(r => r.arm === name);
  const rate = (rs: typeof rows) => rs.length ? (rs.reduce((n, r) => n + Number(r.solved), 0) / rs.length).toFixed(3) : "";
  const [stock, minsky] = [arm("stock"), arm("minsky")];
  return {key: [...keys][0], stock_trials: stock.length, minsky_trials: minsky.length,
    stock_solved_rate: rate(stock), minsky_solved_rate: rate(minsky),
    status: stock.length && minsky.length ? "paired" : "unpaired"};
}
const seen = new Set<string>();
for (const file of new Bun.Glob("jobs/*/*/result.json").scanSync(".")) {
  if (file.startsWith("jobs/dev-") !== Boolean(Bun.env.HARBOR_DEV)) continue;
  const t = await Bun.file(file).json();
  const dir = file.slice(0, file.lastIndexOf("/"));
  const { name } = t.agent_info;
  // offline_*: agent/offline.py's model-free verification trials (mt#5443); they are not results.
  if (name === "nop" || name === "oracle" || name === "replay" || name.startsWith("offline_")) continue;
  const meta = t.agent_result?.metadata;
  const usageRow = {trial: dir, agent: name, outcome: meta?.outcome ?? (t.exception_info ? "infra_error" : "completed"),
    scored: 0, tokens: meta?.tokens ?? "", input: meta?.input ?? "", cached: meta?.cache_read ?? "", output: meta?.output ?? "",
    usage_source: meta?.usage_source ?? (meta?.tokens == null ? "unavailable" : "legacy"), usage_agrees: usageAgrees(meta),
    api_equivalent_usd: usdOf(meta), usd_source: usdSource(meta),
    actual_spend_usd: meta?.actual_spend_usd ?? "", error: meta?.error ?? t.exception_info?.exception_type ?? ""};
  accounting.push(usageRow);
  if (t.exception_info || !t.reward_valid || !meta?.session) {
    excluded.push([dir, name, t.exception_info?.exception_type ?? "incomplete"].join("\t"));
    continue;
  }
  usageRow.scored = 1;
  const tests = (await Bun.file(dir + "/verifier/output.json").json()).tests;
  const log = await Bun.file(dir + "/verifier/test-stdout.txt").text();
  const required = Number(log.match(/^Required tests: (\d+)/m)?.[1]);
  const passed = Number(log.match(/^Required tests that passed: (\d+)/m)?.[1]);
  const outcome = log.match(/^RESULT: (PASSED|FAILED)/m)?.[1];
  if (!(required > 0 && passed >= 0 && passed <= required && outcome) ||
      Number(outcome === "PASSED") !== t.verifier_result.rewards.reward ||
      (outcome === "PASSED" && passed !== required)) {
    throw new Error("Inconsistent required tests in " + dir);
  }
  const patch = await Bun.file(dir + "/agent/model.patch").arrayBuffer();
  const digest = new Bun.CryptoHasher("sha256").update(patch).digest("hex");
  const full = meta.arm === "minsky";
  const a = meta.auth === "claude.ai";
  const g = meta.auth === "google";
  if (seen.has(meta.session) || !tests.length || digest !== meta.patch_sha256 ||
     !name.endsWith("-" + meta.arm) || meta.tokens !== meta.input + meta.output ||
     (full ? !(meta.hooks && meta.mcp_tools) : meta.hooks || meta.mcp_tools) ||
     !(a || g || meta.auth === "chatgpt") || ![0, 1].includes(t.verifier_result.rewards.reward)) {
    throw new Error("Invalid trial " + dir);
  }
  seen.add(meta.session);
  const weightedCredits = ((meta.input - meta.cache_read) * 2.5 + meta.cache_read * 0.25 + meta.output * 12.5) / 1e6;
  if (!a && meta.usd == null) throw new Error("Missing rate card for " + meta.model + " in " + dir);
  const interval = (phase: {started_at: string, finished_at: string}) =>
    ((Date.parse(phase.finished_at) - Date.parse(phase.started_at)) / 1000).toFixed(2);
  const phase = dir.startsWith("jobs/dev-") ? "development" : dir.startsWith("jobs/screen-") ? "screen"
    : full && !dir.startsWith("jobs/treatment-") && (dir.startsWith("jobs/live-20261218T174710Z") || dir.startsWith("jobs/haiku-20261218T174749Z")) ? "setup" : "pilot";
  const trace = (await Bun.file(dir + "/agent/session.jsonl").text()).trim().split("\n").map(line => JSON.parse(line));
  const calls = trace.filter(e => e.type==="item.completed" && e.item?.type==="mcp_tool_call" && e.item.server==="minsky");
  const claudeCalls = trace.filter(e => e.type==="assistant").flatMap(e=>e.message.content)
    .filter(block=>block?.type==="tool_use" && block.name.startsWith("mcp__minsky__"));
  const geminiCalls = trace.filter(e => e.event === "step_update").map(e => e.step_update)
    .filter(s => s.tool_name === "call_mcp_tool" && s.state !== "ACTIVE" && s.tool_info?.parameters?.ServerName === "minsky");
  const task = t.task_name.split("/").at(-1);
  results.push({phase,
    task, model: meta.model, arm: meta.arm,
    outcome: meta.outcome ?? "completed", provider: meta.provider ?? (a ? "claude" : "codex"),
    model_requested: meta.model_requested ?? meta.model, models_observed: observedModels(meta),
    model_fallback: meta.model_fallback == null ? "unrecorded" : String(meta.model_fallback),
    effort_requested: meta.effort_requested ?? "high", effort_observed: meta.effort_observed ?? UNVERIFIED,
    client_version: meta.client_version ?? "unrecorded", harness_sha256: meta.harness_fingerprint?.sha256 ?? "unrecorded",
    comparison_key: comparisonKey(task, meta), dev_protocol: devProtocol(meta),
    solved: t.verifier_result.rewards.reward,
    passed, tests: required, executed: tests.length, client_seconds: meta.seconds, verifier_seconds: interval(t.verifier),
    trial_seconds: interval(t), tokens: meta.tokens, input: meta.input, cached: meta.cache_read, output: meta.output,
    usage_agrees: usageAgrees(meta), unjudged_calls: meta.unjudged_calls ?? "",
    api_equivalent_usd: usdOf(meta), usd_source: usdSource(meta),
    // Weekly denominators are local estimates, not published limits.
    weekly_estimate_pct: g ? planPoints(meta) : (100 * (a ? meta.usd / 785 : weightedCredits / 28157.895)).toFixed(6),
    weekly_estimate_basis: g ? "plan-meter" : "assumed-denominator", actual_spend_usd: meta.actual_spend_usd ?? "unrecorded",
    mcp_calls: calls.length + claudeCalls.length + geminiCalls.length, codex_mcp_failed: calls.filter(e=>e.item.status==="failed").length, hooks: meta.hooks, mcp_tools: meta.mcp_tools, login: meta.auth,
    patch_bytes: patch.byteLength, base: meta.source_revision, session: meta.session, trial: dir,
  });
}
results.sort((a,b) => (a.task+"-"+a.model+"-"+a.arm).localeCompare(b.task+"-"+b.model+"-"+b.arm));
// mt#5432: the committed tables are the archive of every trial run so far, and jobs/
// is not committed. On a fresh checkout jobs/ holds only that machine's trials, so
// regenerating in place would replace the history with them. Each trial-bearing table
// is compared with the rows that would replace it: regenerate in place only when no
// table would lose a trial it records; otherwise write everything to the git-ignored
// local/ directory beside the archive and leave the archive untouched. comparisons.csv
// carries no trial column; it is derived from the scored rows all-attempts.csv covers.
const base = Bun.env.HARBOR_DEV ? "pilot/dev/" : "pilot/";
// Trials a committed table records: [] when absent or empty, null when a non-empty CSV
// has no `trial` column, which this run cannot vouch for.
async function tableTrials(path: string): Promise<string[] | null> {
  const file = Bun.file(path);
  if (!(await file.exists())) return [];
  const lines = (await file.text()).split("\n").filter(line => line.trim());
  if (path.endsWith(".tsv")) return lines.map(line => line.split("\t")[0]);
  if (lines.length < 2) return [];
  const rows = lines.map(line => JSON.parse("[" + line + "]"));
  const column = rows[0].indexOf("trial");
  return column < 0 ? null : rows.slice(1).map(row => String(row[column]));
}
const replacements: [string, unknown[]][] = [
  ["excluded.tsv", excluded.map(line => line.split("\t")[0])],
  ["accounting.csv", accounting.map(r => r.trial)],
  // Checked even when nothing scored: an archive of scored trials that jobs/ no longer
  // holds means jobs/ is partial, so every report goes to local/ rather than beside it.
  ["all-attempts.csv", results.map(r => r.trial)],
  ["summary.csv", results.filter(r => r.phase !== "setup").map(r => r.trial)],
];
const dropped: string[] = [];
const unreadable: string[] = [];
for (const [name, next] of replacements) {
  const archived = await tableTrials(base + name);
  if (archived === null) { unreadable.push(name); continue; }
  const kept = new Set(next.map(String));
  for (const trial of archived) if (!kept.has(trial)) dropped.push(name + ": " + trial);
}
const out = dropped.length || unreadable.length ? base + "local/" : base;
if (out !== base) {
  console.warn(unreadable.length
    ? `${base}${unreadable.join(", ")} has no trial column; writing to ${out} instead of overwriting it`
    : `Regenerating would drop ${dropped.length} archived row(s) (first: ${dropped[0]}); writing to ${out} and leaving the archive unchanged`);
}
if (results.length) {
  const headers = Object.keys(results[0]);
  const csv = [headers, ...results.map(r=>headers.map(k=>r[k]))]
    .map(row=>row.map(value=>JSON.stringify(value)).join(",")).join("\n");
  await Bun.write(out+"all-attempts.csv",csv+"\n");
  await Bun.write(out+"summary.csv",csv.split("\n").filter(line=>!line.startsWith('"setup",')).join("\n")+"\n");
}
await Bun.write(out+"excluded.tsv", excluded.join("\n")+"\n");
const toCsv = (rows: Record<string, unknown>[]) => rows.length ? [Object.keys(rows[0]), ...rows.map(r => Object.values(r))]
  .map(row => row.map(v => JSON.stringify(v ?? "")).join(",")).join("\n") + "\n" : "";
await Bun.write(out+"accounting.csv", toCsv(accounting));
const groups = new Map<string, typeof results>();
for (const r of results.filter(r => r.phase !== "setup")) groups.set(String(r.comparison_key), [...(groups.get(String(r.comparison_key)) ?? []), r]);
await Bun.write(out+"comparisons.csv", toCsv([...groups.values()].map(compareArms)));
console.log(results.filter(r=>r.phase!=="setup").length,"scored,",results.filter(r=>r.phase==="setup").length,"setup,",excluded.length,"excluded,",
  accounting.length,"accounted,",[...groups.values()].filter(g=>compareArms(g).status==="paired").length,"paired comparison keys");
