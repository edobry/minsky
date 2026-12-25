#!/usr/bin/env bun
import { appendFileSync, readFileSync } from "node:fs";

const QUALITY = "Prevent Placeholder Tests";
const COLD = "cold-start-migrate";
const BUILD = "build";
const REQUIRED = [BUILD, QUALITY, COLD];
const LEGACY_COLD = "cold-start-migrate.yml";
const WORKFLOWS = ["ci.yml", "test-quality.yml", "bundle-boot-smoke.yml"];
const API = "https://api.github.com";
const REPO = "/repos/edobry/minsky";
const BATCH = 8;
const QUERY = `query($ids:[ID!]!){ nodes(ids:$ids){ ... on WorkflowRun { checkSuite { checkRuns(first:12){ pageInfo{hasNextPage} nodes { name startedAt completedAt conclusion steps(first:45){ pageInfo{hasNextPage} nodes{name startedAt completedAt} } } } } } } rateLimit{cost remaining} }`;
export interface Run {
  id: number;
  node_id: string;
  head_sha: string;
  head_branch?: string;
  head_repository?: { id: number } | null;
  pull_requests?: { number: number }[];
  created_at: string;
  conclusion: string | null;
  run_attempt: number;
}
interface Span {
  name: string;
  startedAt: string;
  completedAt: string;
}
interface Page<T> {
  pageInfo: { hasNextPage: boolean };
  nodes: T[];
}
interface Job extends Span {
  conclusion: string;
  steps: Page<Span>;
}
interface NodeResult {
  checkSuite: { checkRuns: Page<Job> };
}
type Observation = Run & { jobs: Job[] };

export function unpack(nodes: (NodeResult | null)[], count: number): Job[][] {
  if (nodes.length !== count) throw Error("Missing workflow run");
  return nodes.map((node) => {
    const page = node?.checkSuite?.checkRuns;
    if (!page || page.pageInfo.hasNextPage || !page.nodes.length)
      throw Error("Missing or truncated jobs");
    for (const job of page.nodes) {
      if (job.steps.pageInfo.hasNextPage || job.steps.nodes.some((s) => !s))
        throw Error("Missing or truncated steps");
    }
    return page.nodes;
  });
}

export function client(
  token: string,
  request: (url: string, options: RequestInit) => Promise<Response> = fetch
) {
  const usage = { rest: 0, graphql: 0, points: 0 };
  async function read<T>(
    path: string,
    body?: string,
    inspect?: (headers: Headers) => void
  ): Promise<T> {
    if (body) usage.graphql++;
    else usage.rest++;
    const response = await request(`${API}${path}`, {
      method: body ? "POST" : "GET",
      body,
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(60000),
    });
    if (!response.ok) throw Error(`GitHub API HTTP ${response.status}`);
    const limit = Number(response.headers.get("x-ratelimit-limit"));
    if (!limit || Number(response.headers.get("x-ratelimit-remaining")) < limit / 5)
      throw Error("GitHub quota below reserve or missing");
    inspect?.(response.headers);
    return (await response.json()) as T;
  }
  async function required() {
    type Check = { context: string };
    type Rule = { type: string; parameters: { required_status_checks: Check[] } };
    const main = await read<{ protection: { required_status_checks: { checks: Check[] } } }>(
      `${REPO}/branches/main`
    );
    const rules: Rule[] = [];
    for (let page = 1; ; page++) {
      let next = false;
      const batch = await read<Rule[]>(
        `${REPO}/rules/branches/main?per_page=100&page=${page}`,
        undefined,
        (h) => {
          next = Boolean(h.get("link")?.includes('rel="next"'));
        }
      );
      rules.push(...batch);
      if (!next && batch.length < 100) break;
    }
    const checks = rules
      .filter((r) => r.type === "required_status_checks")
      .flatMap((r) => r.parameters.required_status_checks);
    const all = [...main.protection.required_status_checks.checks, ...checks];
    return [
      ...new Set(all.filter((c) => c.context !== "minsky-reviewer/approval").map((c) => c.context)),
    ];
  }
  async function jobs(runs: Run[]): Promise<Observation[]> {
    const result: Observation[] = [];
    for (let offset = 0; offset < runs.length; offset += BATCH) {
      const batch = runs.slice(offset, offset + BATCH);
      const ids = batch.map((r) => r.node_id);
      const answer = await read<{
        errors?: unknown[];
        data: { nodes: NodeResult[]; rateLimit: { cost: number } };
      }>("/graphql", JSON.stringify({ query: QUERY, variables: { ids } }));
      if (answer.errors?.length) throw Error("Incomplete GitHub GraphQL response");
      usage.points += answer.data.rateLimit.cost;
      const pages = unpack(answer.data.nodes, batch.length);
      batch.forEach((run, i) => result.push({ ...run, jobs: pages[i] ?? [] }));
    }
    return result;
  }
  // A large matrix makes the nested GraphQL step query time out. Fetch
  // CI jobs individually and batch the two small workflows together.
  async function ciJobs(run: Run): Promise<Observation> {
    type RawSpan = { name: string; started_at: string; completed_at: string };
    type RawJob = RawSpan & { conclusion: string; steps: RawSpan[] };
    const page = await read<{ total_count: number; jobs: RawJob[] }>(
      `${REPO}/actions/runs/${run.id}/jobs?per_page=100`
    );
    if (!page.jobs.length || page.jobs.length !== page.total_count)
      throw Error("Missing or truncated jobs");
    function span(s: RawSpan): Span {
      return { name: s.name, startedAt: s.started_at, completedAt: s.completed_at };
    }
    return {
      ...run,
      jobs: page.jobs.map((job) => ({
        ...span(job),
        conclusion: job.conclusion.toUpperCase(),
        steps: { nodes: job.steps.map(span), pageInfo: { hasNextPage: false } },
      })),
    };
  }
  async function collect(day: string, workflows: string[]) {
    const ci: Observation[] = [];
    const runs: Run[] = [];
    for (const workflow of workflows) {
      const seen = new Set<string>();
      let count = 0;
      for (let page = 1; ; page++) {
        const path = `${REPO}/actions/workflows/${workflow}/runs?event=pull_request&created=${day}&per_page=100&page=${page}`;
        const response = await read<{ total_count: number; workflow_runs: Run[] }>(path);
        if (page === 1) count = response.total_count;
        if (count > 1000 || count !== response.total_count)
          throw Error("Unstable or capped workflow listing");
        for (const run of response.workflow_runs) {
          if (seen.has(run.node_id)) throw Error("Repeated workflow listing");
          seen.add(run.node_id);
          if (run.run_attempt === 1 && run.conclusion == null)
            throw Error(`${workflow} run ${run.id} still outstanding`);
          if (!eligible(run)) continue;
          if (workflow === "ci.yml") ci.push(await ciJobs(run));
          else runs.push(run);
        }
        if (seen.size === count) break;
        if (response.workflow_runs.length < 100 || seen.size > count)
          throw Error("Truncated workflow listing");
      }
    }
    return [...ci, ...(await jobs(runs))];
  }
  async function daily(day: string) {
    // 1f2a91cb9 moved the migration gate to the bundle workflow.
    const workflows = day <= "2026-12-22" ? [...WORKFLOWS, LEGACY_COLD] : WORKFLOWS;
    return collect(day, workflows);
  }
  async function scratch(id: string) {
    if (!/^\d+$/.test(id)) throw Error("Expected a numeric run ID");
    const run = await read<Run & { event: string }>(`${REPO}/actions/runs/${id}`);
    if (run.event !== "workflow_dispatch" || !eligible(run))
      throw Error("Expected completed first dispatch");
    return [await ciJobs(run)];
  }
  return { daily, scratch, usage, required };
}

function eligible(run: Run) {
  return run.run_attempt === 1 && (run.conclusion === "success" || run.conclusion === "failure");
}

const PHASES = ["waiting", "setup", "running"] as const;
const METRICS = [...PHASES, "total"] as const;
type Metric = (typeof METRICS)[number];
type Split = Record<Metric, number>;
type Rows = Record<string, Split[]>;
type Limits = Record<string, Split>;
const SETUP =
  /^(?:post )?(?:set up job|(?:run )?actions\/(?:checkout|setup-)|checkout|setup bun|restore |install |cache |save |ripgrep cache|compute eslint cache|pin mtimes|drop node_modules)/i;

function split(job: Job, ready: number): Split {
  const start = Date.parse(job.startedAt);
  const end = Date.parse(job.completedAt);
  const total = (end - ready) / 1000;
  if (!Number.isFinite(total) || !Number.isFinite(start) || total < 0 || end < start)
    throw Error("Invalid job times");
  // Runner clocks occasionally disagree with the control plane. Count only
  // the union of setup intervals inside the measured job.
  let cursor = Math.max(ready, start);
  let setup = 0;
  for (const step of job.steps.nodes) {
    if (!SETUP.test(step.name) || !step.startedAt || !step.completedAt) continue;
    const until = Math.min(end, Date.parse(step.completedAt));
    setup += Math.max(0, until - Math.max(cursor, Date.parse(step.startedAt))) / 1000;
    cursor = Math.max(cursor, until);
  }
  const waiting = Math.max(0, start - ready) / 1000;
  return { waiting, setup, running: total - waiting - setup, total };
}

type JobDefinition = { name?: string; needs?: string | string[] };
type Graph = Record<string, string[]>;
const EXPECTED: Graph = {
  [BUILD]: ["static-checks", "lint", "test-unit-part", "test-suites"],
  [COLD]: ["bundle-boot-smoke"],
  [QUALITY]: [],
};

export function gateGraph(workflows: Record<string, JobDefinition>[]) {
  const needs: Graph = {};
  const changes: string[] = [];
  for (const jobs of workflows) {
    for (const [id, job] of Object.entries(jobs)) {
      const name = job.name ?? id;
      if (!REQUIRED.includes(name)) continue;
      const legs = [job.needs ?? []].flat().map((key) => jobs[key]?.name ?? key);
      needs[name] = legs;
      for (const leg of legs) {
        if (!EXPECTED[name]?.includes(leg)) changes.push(`new prerequisite of ${name}: ${leg}`);
      }
    }
  }
  for (const name of REQUIRED) {
    if (!needs[name]) changes.push(`missing gate: ${name}`);
    for (const leg of EXPECTED[name] ?? []) {
      if (!needs[name]?.includes(leg)) changes.push(`missing prerequisite of ${name}: ${leg}`);
    }
  }
  return { needs, changes };
}

// GitHub lists separate workflow runs, not an event id. The largest creation
// skew across the 14-day calibration was three seconds. Fail closed if two
// candidates for a gate cannot be distinguished within that window.
function events(runs: Observation[], required: string[]) {
  const groups: Observation[][] = [];
  const latest = new Map<string, Observation[]>();
  for (const run of runs
    .filter(eligible)
    .sort((a, b) => a.created_at.localeCompare(b.created_at))) {
    const prs = run.pull_requests ?? [];
    if (prs.length > 1) throw Error(`Ambiguous PR association on run ${run.id}`);
    const key = JSON.stringify([
      run.head_sha,
      prs[0]?.number,
      run.head_repository?.id,
      run.head_branch,
    ]);
    let group = latest.get(key);
    const first = group?.[0];
    if (!group || !first || Date.parse(run.created_at) - Date.parse(first.created_at) > 3000) {
      group = [];
      latest.set(key, group);
      groups.push(group);
    }
    for (const gate of required) {
      if (
        run.jobs.some((j) => j.name === gate) &&
        group.some((other) => other.jobs.some((j) => j.name === gate))
      ) {
        throw Error(`Ambiguous ${gate} runs near ${run.id}`);
      }
    }
    group.push(run);
  }
  return groups;
}

export function analyze(runs: Observation[], required: string[], needs: Graph = EXPECTED): Rows {
  const rows: Rows = {};
  const add = (key: string, value: Split) => {
    (rows[key] ??= []).push(value);
  };
  for (const group of events(runs, required)) {
    const push = Math.min(...group.map((r) => Date.parse(r.created_at)));
    const paths: Split[] = [];
    let green = true;
    for (const gate of required) {
      const workflow = group.find((r) => r.jobs.some((j) => j.name === gate));
      const job = workflow?.jobs.find((j) => j.name === gate);
      if (!workflow || !job || !finished(job)) continue;
      if (job.conclusion !== "SUCCESS") green = false;
      const hasMatrix = workflow.jobs.some((j) => j.name.startsWith("test-unit-part"));
      const names = new Set(needs[gate]);
      if (gate === BUILD && !hasMatrix && workflow.created_at < "2026-12-23")
        names.add("test-unit");
      const dependencies = workflow.jobs.filter(
        (j) => finished(j) && names.has(j.name.split(" (")[0] ?? j.name)
      );
      const legs = new Map<string, Job>();
      for (const leg of dependencies) {
        const name = leg.name.split(" (")[0] ?? leg.name;
        if ((legs.get(name)?.completedAt ?? "") < leg.completedAt) legs.set(name, leg);
      }
      for (const [name, leg] of legs) add(name, split(leg, push));
      const last = dependencies.sort((a, b) => b.completedAt.localeCompare(a.completedAt))[0];
      const own = split(job, last ? Date.parse(last.completedAt) : push);
      add(!last && (gate === BUILD || gate === COLD) ? `${gate} (legacy)` : gate, own);
      const path = { ...own };
      if (last) {
        const upstream = split(last, push);
        for (const metric of METRICS) path[metric] += upstream[metric];
      }
      paths.push(path);
    }
    const slowest = paths.sort((a, b) => b.total - a.total)[0];
    if (slowest && paths.length === required.length) {
      add("push (all outcomes)", slowest);
      if (green) add("push", slowest);
    }
  }
  return rows;
}

function finished(job: Job) {
  return job.conclusion === "SUCCESS" || job.conclusion === "FAILURE";
}

export function percentile(values: number[], p: number) {
  const result = [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1];
  if (result === undefined) throw Error("Missing samples");
  return result;
}

function metrics(value: (key: Metric) => number): Split {
  return {
    waiting: value("waiting"),
    setup: value("setup"),
    running: value("running"),
    total: value("total"),
  };
}
export function limitsFor(days: Rows[]): Limits {
  const limits: Limits = {};
  for (const name of new Set(days.flatMap((d) => Object.keys(d)))) {
    limits[name] = metrics((key) => {
      const daily = days.flatMap((d) =>
        d[name]
          ? [
              percentile(
                d[name].map((r) => r[key]),
                0.95
              ),
            ]
          : []
      );
      return percentile(daily, 0.95) + percentile(daily, 0.75) - percentile(daily, 0.25);
    });
  }
  return limits;
}

export function breaches(rows: Rows, limits: Limits) {
  const errors: string[] = [];
  for (const [name, samples] of Object.entries(rows)) {
    const limit = limits[name];
    if (!limit) {
      errors.push(`no baseline: ${name}`);
      continue;
    }
    for (const key of METRICS) {
      const actual = percentile(
        samples.map((s) => s[key]),
        0.95
      );
      if (actual > limit[key]) errors.push(`${name} ${key} ${actual}s > ${limit[key]}s`);
    }
  }
  return errors;
}

export function requiredChanges(actual: string[], expected: string[]) {
  return [
    ...actual.filter((c) => !expected.includes(c)).map((c) => `new required job: ${c}`),
    ...expected.filter((c) => !actual.includes(c)).map((c) => `removed required job: ${c}`),
  ];
}

// Daily p95 + interquartile range from docs/ci-latency.md. Regenerate with the documented range.
const LIMITS: Limits = {
  "build (legacy)": { waiting: 2521, setup: 101, running: 579, total: 2866 },
  "Prevent Placeholder Tests": { waiting: 1306, setup: 53, running: 8, total: 1336 },
  "cold-start-migrate (legacy)": { waiting: 791, setup: 52, running: 43, total: 844 },
  push: { waiting: 2687, setup: 80, running: 628, total: 2831 },
  "push (all outcomes)": { waiting: 2617, setup: 77, running: 880, total: 2884 },
  "test-unit": { waiting: 606, setup: 61, running: 206, total: 721 },
  "test-suites": { waiting: 1219, setup: 64, running: 106, total: 1274 },
  "static-checks": { waiting: 1202, setup: 49, running: 203, total: 1278 },
  lint: { waiting: 1168, setup: 35, running: 86, total: 1221 },
  build: { waiting: 571, setup: 1, running: 9, total: 578 },
  "test-unit-part": { waiting: 2147, setup: 40, running: 253, total: 2219 },
  "bundle-boot-smoke": { waiting: 1165, setup: 48, running: 168, total: 1166 },
  "cold-start-migrate": { waiting: 960, setup: 1, running: 7, total: 967 },
};
const DAY = 86400000;
const dateOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function report(day: string, rows: Rows) {
  const lines = [`### ${day} UTC`, ""];
  const ordered = Object.entries(rows)
    .map(([name, samples]) => {
      const at = (p: number) =>
        metrics((k) =>
          percentile(
            samples.map((r) => r[k]),
            p
          )
        );
      return { name, count: samples.length, median: at(0.5), high: at(0.95) };
    })
    .sort((a, b) => b.high.total - a.high.total);
  if (!ordered.length) return lines.concat("No eligible runs.").join("\n");
  const slow = ordered.find((row) => !row.name.startsWith("push"));
  if (slow) {
    const phase = [...PHASES].sort((a, b) => slow.high[b] - slow.high[a])[0];
    lines.push(
      `Slowest job by p95: ${slow.name} (${slow.high.total}s), largest phase: ${phase}.`,
      ""
    );
  }
  lines.push("| Job | n | Waiting | Setup | Running | Total |", "|---|---:|---:|---:|---:|---:|");
  for (const { name, count, median, high } of ordered) {
    const columns = METRICS.map((k) => `${median[k]}/${high[k]}`);
    lines.push(`| ${name} | ${count} | ${columns.join(" | ")} |`);
  }
  return lines.join("\n");
}

export function dates(from: string, to: string) {
  const days: string[] = [];
  const start = Date.parse(from),
    end = Date.parse(to);
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    dateOf(start) !== from ||
    dateOf(end) !== to ||
    start > end
  ) {
    throw Error("Expected inclusive dates YYYY-MM-DD in order");
  }
  for (let t = start; t <= end; t += DAY) days.push(dateOf(t));
  return days;
}

function print(message: string) {
  console.log(message);
  const summary = process.env["GITHUB_STEP_SUMMARY"];
  if (summary) appendFileSync(summary, `${message}\n\n`);
}

export async function main(args: string[], token: string, nowMs = Date.now()) {
  const api = client(token);
  const check = args.includes("--check");
  const [first, second, ...extra] = args.filter((a) => a !== "--check");
  const id = first === "--run-id" ? second : undefined;
  if (extra.length || Boolean(first) !== Boolean(second))
    throw Error("Use [FROM TO | --run-id ID] [--check]");
  const yesterday = dateOf(nowMs - DAY);
  const range = id ? [`Dispatch ${id}`] : dates(first ?? yesterday, second ?? yesterday);
  const records: Rows[] = [];
  const errors: string[] = [];
  try {
    // The runner pins Bun 1.5.0. The repository's older Bun types omit YAML.
    const yaml = "YAML" in Bun ? Bun.YAML : null;
    if (!yaml || typeof yaml !== "object" || !("parse" in yaml) || typeof yaml.parse !== "function")
      throw Error("CI latency requires Bun's native YAML parser");
    const parse = yaml.parse;
    const graph = gateGraph(
      WORKFLOWS.map((file) => {
        const source = readFileSync(
          new URL(`../.github/workflows/${file}`, import.meta.url),
          "utf8"
        );
        return (parse(source) as { jobs: Record<string, JobDefinition> }).jobs;
      })
    );
    if (check) errors.push(...graph.changes, ...requiredChanges(await api.required(), REQUIRED));
    print(
      "Seconds, p50/p95. Push requires every required check to pass. Job rows exclude time spent in prerequisites."
    );
    for (const day of range) {
      const runs = id ? await api.scratch(id) : await api.daily(day);
      const rows = analyze(runs, id ? [BUILD] : REQUIRED, graph.needs);
      records.push(rows);
      print(report(day, rows));
      if (check) {
        if (id && !rows[BUILD]) errors.push("Dispatch has no completed build gate");
        if (!id && runs.length && !rows["push (all outcomes)"])
          errors.push(`${day} has no complete required path`);
        errors.push(...breaches(rows, LIMITS).map((e) => `${day} ${e}`));
      }
    }
    if (!check) print(`Derived limits: ${JSON.stringify(limitsFor(records))}`);
  } finally {
    const { rest, graphql, points } = api.usage;
    print(`API usage: ${rest} REST calls, ${graphql} GraphQL calls (${points} reported points).`);
    for (const error of errors)
      print(
        `::error::${error.replaceAll("%", "%25").replaceAll("\n", "%0A").replaceAll("\r", "%0D")}`
      );
  }
  return errors.length ? 1 : 0;
}

if (import.meta.main) {
  const token = process.env["GITHUB_TOKEN"] ?? process.env["GH_TOKEN"];
  if (!token) throw Error("Set GITHUB_TOKEN or GH_TOKEN with read access");
  process.exitCode = await main(Bun.argv.slice(2), token);
}
