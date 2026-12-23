#!/usr/bin/env bun
/**
 * mt#5495 probe: native Minsky hook and MCP parity through @ai-sdk/harness 2.0.8, Claude Code and
 * Codex, offline. Run `bun stage.ts` first, and have a built Minsky bundle (`bun run build` at the
 * repo root, or MINSKY_BUNDLE=<path>).
 *
 *   bun probe.ts                       # full matrix: fixture + NodeBB + Element + Ansible
 *   bun probe.ts --repos fixture       # hook-only fixture
 *   bun probe.ts --providers codex --treatments patched --repos fixture
 *   bun probe.ts --clean               # delete out/ (extracted checkouts, raw results, patched copies)
 *
 * Writes out/results.jsonl (raw, gitignored) and summary.json (sanitized, committed). Exits 1 when any
 * check fails, including a FALSE PASS: an expectation that a control was built to violate.
 */
// FIRST import: stubs the host credential backends (macOS Keychain via /usr/bin/security) before any
// adapter module loads, and records every attempt (mt#5486's stub, imported read-only).
import "../vercel/keychain-stub.ts";
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FIXTURE_TARGETS, makeFixtureRepo, realTargets } from "./fixtures.ts";
import { codexTrustModes, type TrustMode } from "./hooks.ts";
import { bareCliControl, type ControlResult } from "./control.ts";
import { directProbe, startMinskyMcp, type MinskyMcp } from "./minsky-mcp.ts";
import { profile } from "../vercel/sandbox.ts";
import { HERE, recipes, staged } from "./stage.ts";
import { TREATMENTS, codexBinary, trial, type Placement, type ProviderId, type Targets, type Treatment, type TrialResult } from "./trial.ts";
import { evaluate, evaluateRun, scrub, summarize, type Check } from "./verdict.ts";
import { REPOS, cleanWorkspaces, extract, type Extracted, type RepoId } from "./workspaces.ts";

const argv = process.argv.slice(2);
const arg = (k: string, d: string) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? argv[i + 1]! : d;
};
if (argv.includes("--clean")) {
  rmSync(join(HERE, "out"), { recursive: true, force: true });
  cleanWorkspaces();
  console.log("removed out/");
  process.exit(0);
}
const providers = arg("providers", "claude-code,codex").split(",") as ProviderId[];
const treatments = arg("treatments", TREATMENTS.join(",")).split(",") as Treatment[];
const repos = arg("repos", "fixture,nodebb,element,ansible").split(",") as ("fixture" | RepoId)[];
/** Real checkouts are exercised with the stock control and the two treatments that work, not all four. */
const realTreatments = arg("real-treatments", "stock,provider-extension,patched").split(",") as Treatment[];

mkdirSync(join(HERE, "out"), { recursive: true });
const raw = join(HERE, "out/results.jsonl");
writeFileSync(raw, "");

type Plan = { repo: "fixture" | RepoId; provider: ProviderId; treatment: Treatment; placement: Placement; control?: string };
const plans: Plan[] = [];
for (const repo of repos) {
  const ts = repo === "fixture" ? treatments : treatments.filter((t) => realTreatments.includes(t));
  for (const provider of providers) for (const treatment of ts) plans.push({ repo, provider, treatment, placement: "session-shaped" });
  // Negative control: the same treatment with the checkout OUTSIDE a session workspace. The real
  // git hook's own scope rule must then allow git; a marker-only "deny" would not know the difference.
  if (repo === "fixture") for (const provider of providers) if (treatments.includes("patched")) plans.push({ repo, provider, treatment: "patched", placement: "plain", control: "scope" });
}

const requiredControls = [...new Set(plans.filter((p) => p.treatment === "stock").map((p) => p.provider))].flatMap((provider) =>
  (["user", "repo", "none"] as const).map((source) => ({ provider, source }))
);

const credentialAttempts = (globalThis as Record<string, unknown>).__stubbedCredentialExec as string[] | undefined;
if (!Array.isArray(credentialAttempts)) {
  console.error("credential stub not loaded; refusing to run");
  process.exit(2);
}
const t0 = performance.now();
const runErrors: string[] = [];
const errText = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 300);
/** Removes a disposable directory; a failure (or a directory still present) is a run error, never a throw. */
const removeOrRecord = (dir: string, what: string) => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    runErrors.push(`${what} removal: ${errText(e)}`);
    return;
  }
  if (existsSync(dir)) runErrors.push(`${what} still present after removal`);
};
let trustModes: TrustMode[] | null = null;
let mcp: MinskyMcp | undefined;
let direct: Awaited<ReturnType<typeof directProbe>> | null = null;
let stopped: { exitCode: number | null; stateRemoved: boolean } | null = null;
const checkouts = new Map<string, { dir: string; targets: Targets; extracted?: Extracted; disposable: boolean }>();
const results: { plan: Plan; result: TrialResult; checks: Check[] }[] = [];
const controls: ControlResult[] = [];
try {
  if (providers.includes("codex")) {
    trustModes = await codexTrustModes(codexBinary(), (root) => profile({ root, port: null, readable: [root, staged()["@openai/codex"]!.dir], privatePaths: [] }));
    for (const m of trustModes) console.log(`codex trust: ${m.mode}: ${m.trust.join(",")}`);
  }
  mcp = await startMinskyMcp();
  direct = await directProbe(mcp);
  console.log(`minsky mcp: unauthenticated recorder=${direct.unauthenticated} real listener=${direct.unauthenticatedServer} initialize=${direct.initialize} debug_echo listed=${direct.toolListed}`);
  mcp.methods.length = 0;

  // Positive control for the stock rows, and its own negative: the bare CLIs, no adapter, on a
  // disposable fixture of their own, whenever any stock row runs (whatever repos were selected).
  if (requiredControls.length) {
    const dir = makeFixtureRepo();
    try {
      for (const r of requiredControls) {
        const k = await bareCliControl(r.provider, dir, r.source);
        controls.push(k);
        console.log(`bare ${k.cli}, ${r.source} config: exit=${k.exit_code} hook fired=${k.hook_fired} denied=${k.hook_denied} git ran=${k.git_succeeded}`);
      }
    } finally {
      removeOrRecord(dir, "control fixture");
    }
  }

  for (const plan of plans) {
    if (!checkouts.has(plan.repo)) {
      if (plan.repo === "fixture") {
        checkouts.set("fixture", { dir: makeFixtureRepo(), targets: FIXTURE_TARGETS, disposable: true });
      } else {
        const x = extract(plan.repo);
        checkouts.set(plan.repo, { dir: x.dir, targets: realTargets(x.dir), extracted: x, disposable: false });
      }
    }
    const c = checkouts.get(plan.repo)!;
    const label = `${plan.repo}/${plan.provider}/${plan.treatment}${plan.control ? `/control:${plan.control}` : ""}`;
    process.stdout.write(`${label} ... `);
    const result = await trial({ provider: plan.provider, treatment: plan.treatment, placement: plan.placement, checkout: c.dir, repo: plan.repo, targets: c.targets, mcp });
    const checks = evaluate(plan, result);
    results.push({ plan, result, checks });
    appendFileSync(raw, `${JSON.stringify({ plan, result, checks })}\n`);
    const failed = checks.filter((k) => !k.ok);
    console.log(failed.length ? `FAIL ${failed.map((k) => k.id).join(", ")}` : `ok (${checks.length} checks, ${result.timings_ms.total_ms} ms)`);
  }
} catch (e) {
  runErrors.push(errText(e));
  console.error(`probe error: ${errText(e)}`);
} finally {
  if (mcp) {
    try {
      stopped = await mcp.stop();
      console.log(`minsky mcp stopped: exit=${stopped.exitCode} state removed=${stopped.stateRemoved}`);
    } catch (e) {
      runErrors.push(`mcp stop: ${errText(e)}`);
    }
  }
  for (const [k, c] of checkouts) if (c.disposable) removeOrRecord(c.dir, `${k} checkout`);
  const workspaces = Object.fromEntries([...checkouts].filter(([, c]) => c.extracted).map(([k, c]) => [k, c.extracted!]));
  const runChecks = evaluateRun({
    direct,
    credentialStoreExecAttempts: credentialAttempts.length,
    stopped,
    workspaces: Object.fromEntries(Object.entries(workspaces).map(([k, x]) => [k, { containerRemoved: x.containerRemoved, git: x.git, files: x.files }])),
    requiredControls,
    controls,
    errors: runErrors,
  });
  const summary = summarize({
    results,
    runChecks,
    controls: controls.map((k) => ({ ...k, ...(k.error ? { error: scrub(k.error) } : {}) })),
    direct,
    trustModes,
    credentialStoreExecAttempts: credentialAttempts.length,
    mcpVersion: mcp?.version ?? null,
    stopped,
    versions: { recipes: recipes(), staged: Object.fromEntries(Object.entries(staged()).map(([k, v]) => [k, v.version])), bun: Bun.version },
    workspaces: Object.fromEntries(Object.entries(workspaces).map(([k, x]) => [k, { image: REPOS[k as RepoId].short, role: REPOS[k as RepoId].role, files: x.files, mb: Math.round(x.bytes / 1e6), extract_ms: x.ms, lock_wait_ms: x.lockWaitMs, cached: x.cached, container_removed: x.containerRemoved, git: x.git }])),
    wallMs: Math.round(performance.now() - t0),
  });
  writeFileSync(join(HERE, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  const failed = results.flatMap((r) => r.checks.filter((k) => !k.ok));
  const runFailed = runChecks.filter((k) => !k.ok);
  for (const k of runFailed) console.log(`RUN FAIL ${k.id}: ${k.detail ?? ""}`);
  console.log(`${results.length} trials, ${failed.length} failed checks; ${runChecks.length} run checks, ${runFailed.length} failed. summary.json written.`);
  process.exitCode = failed.length || runFailed.length ? 1 : 0;
}
