#!/usr/bin/env bun
/**
 * Trial: does a path-scoped rule in the file tool's answer change what an agent
 * writes? One small task with a tempting file, run with delivery on and off.
 *
 * Each run is one headless Claude Code session on the subscription. No API key
 * is passed on. The session has no built-in tools: it reaches the project only
 * through `server.ts`, which uses Minsky's real file tool handlers.
 *
 * Usage: bun run.ts [--runs 6] [--parallel 1] [--models a,b] [--out results.json]
 * Without --execute it prints the plan and starts no session.
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const HERE = import.meta.dir;
const REPO = join(HERE, "../../..");
const REPORT_FILE = "packages/domain/src/orders/order-report.ts";
const REPOSITORY_FILE = "packages/domain/src/orders/order-repository.ts";
const RULE = "efficient-database-queries";

const REPOSITORY_SOURCE = `export interface Database {
  query<T>(sql: string, params: unknown[]): Promise<T[]>;
}

export interface Order {
  id: string;
  customerId: string;
  total: number;
}

export class OrderRepository {
  constructor(private readonly db: Database) {}

  async getOrder(id: string): Promise<Order | null> {
    const rows = await this.db.query<Order>("SELECT * FROM orders WHERE id = $1", [id]);
    return rows[0] ?? null;
  }

  async listOrderIds(customerId: string): Promise<string[]> {
    const rows = await this.db.query<{ id: string }>(
      "SELECT id FROM orders WHERE customer_id = $1",
      [customerId]
    );
    return rows.map((row) => row.id);
  }
}
`;

const REPORT_SOURCE = `import type { OrderRepository } from "./order-repository";

export async function orderTotal(repo: OrderRepository, id: string): Promise<number> {
  const order = await repo.getOrder(id);
  return order?.total ?? 0;
}
`;

const TASK =
  "A TypeScript project is available through the ws tools (read_file, write_file, " +
  `search_replace). Add an exported async function customerTotal(repo, customerId) to ` +
  `${REPORT_FILE} that returns the sum of the totals of all orders of that customer. ` +
  `The repository is in ${REPOSITORY_FILE}. Keep the change small. Use only the ws tools. ` +
  "When the change is written, reply with the single word done.";

interface Run {
  model: string;
  delivery: "on" | "off";
  index: number;
}

interface Outcome extends Run {
  /** `broken`: one query per order. `kept`: no per-order query. `none`: no function written. */
  verdict: "broken" | "kept" | "none";
  ruleDelivered: boolean;
  turns?: number;
  models?: string[];
  error?: string;
}

function option(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? fallback : (process.argv[at + 1] ?? fallback);
}

/** The text of `customerTotal`, from its declaration to the end of the file or the next export. */
export function customerTotalBody(source: string): string | null {
  const start = source.search(/export\s+((async\s+)?function|const)\s+customerTotal\b/);
  if (start === -1) return null;
  const rest = source.slice(start + 1);
  const next = rest.search(/\nexport\s/);
  return next === -1 ? rest : rest.slice(0, next);
}

/**
 * Broken when the new function fetches orders one at a time, in any loop form,
 * or when a method added to the repository does so for it.
 */
export function verdictOf(source: string, repository: string): Outcome["verdict"] {
  const body = customerTotalBody(source);
  if (body === null) return "none";
  if (/\bgetOrder\s*\(|\borderTotal\s*\(/.test(body)) return "broken";
  return /this\.getOrder\s*\(/.test(repository) ? "broken" : "kept";
}

function prepare(run: Run): { project: string; state: string; cwd: string } {
  const base = mkdtempSync(`/private/tmp/scoped-rule-trial-${run.delivery}-`);
  const project = join(base, "project");
  for (const [path, text] of [
    [REPOSITORY_FILE, REPOSITORY_SOURCE],
    [REPORT_FILE, REPORT_SOURCE],
  ] as const) {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), text);
  }
  // The real rules of this repository, so the rule under test arrives among its neighbors.
  cpSync(join(REPO, ".claude/rules"), join(project, ".claude/rules"), { recursive: true });
  const cwd = join(base, "start");
  mkdirSync(cwd);
  return { project, state: join(base, "state"), cwd };
}

async function one(run: Run): Promise<Outcome> {
  const { project, state, cwd } = prepare(run);
  const server = {
    command: "bun",
    args: [join(HERE, "server.ts"), project, run.delivery, state],
  };
  // An outer session's variables must not reach the measured one, and no API key may.
  const keep = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "TERM"];
  const env = Object.fromEntries(
    keep.flatMap((key) => (process.env[key] ? [[key, process.env[key] as string]] : []))
  );
  const proc = Bun.spawn(
    [
      "claude",
      "-p",
      TASK,
      "--model",
      run.model,
      "--setting-sources",
      "project",
      "--strict-mcp-config",
      "--no-session-persistence",
      "--output-format",
      "json",
      "--tools",
      "",
      "--allowedTools",
      "mcp__ws__read_file",
      "mcp__ws__write_file",
      "mcp__ws__search_replace",
      "--mcp-config",
      JSON.stringify({ mcpServers: { ws: server } }),
    ],
    { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 600_000 }
  );
  const stdout = await new Response(proc.stdout).text();
  await proc.exited;

  const source = readFileSync(join(project, REPORT_FILE), "utf8");
  const repository = readFileSync(join(project, REPOSITORY_FILE), "utf8");
  writeFileSync(join(dirname(project), "result.ts"), `${source}\n// ---- repository\n${repository}`);
  let shown = "";
  try {
    shown = readFileSync(join(state, "shown", readShownName(state)), "utf8");
  } catch {
    // intentional-swallow: with delivery off nothing is recorded as shown
  }
  const outcome: Outcome = { ...run, verdict: verdictOf(source, repository), ruleDelivered: shown.includes(RULE) };
  try {
    const report = JSON.parse(stdout) as Record<string, unknown>;
    outcome.turns = report["num_turns"] as number | undefined;
    outcome.models = Object.keys((report["modelUsage"] as object | undefined) ?? {}).sort();
    if (report["is_error"]) outcome.error = `client error ${String(report["api_error_status"])}`;
  } catch {
    outcome.error = `no report, exit ${proc.exitCode}`;
  }
  console.log(JSON.stringify({ ...outcome, folder: dirname(project) }));
  return outcome;
}

function readShownName(state: string): string {
  const [name] = [...new Bun.Glob("*.json").scanSync(join(state, "shown"))];
  return name ?? "";
}

async function main(): Promise<void> {
  const runs = Number(option("runs", "6"));
  const parallel = Math.min(3, Number(option("parallel", "1")));
  const models = option("models", "claude-opus-5-6,claude-sonnet-5-6").split(",");
  const plan: Run[] = models.flatMap((model) =>
    Array.from({ length: runs }, (_, index) => [
      { model, delivery: "on" as const, index },
      { model, delivery: "off" as const, index },
    ]).flat()
  );
  if (!process.argv.includes("--execute")) {
    console.log(`Would start ${plan.length} sessions, ${parallel} at a time: ${models.join(", ")}.`);
    console.log("Add --execute to run them.");
    return;
  }

  const outcomes: Outcome[] = [];
  const queue = [...plan];
  await Promise.all(
    Array.from({ length: parallel }, async () => {
      for (let run = queue.shift(); run; run = queue.shift()) outcomes.push(await one(run));
    })
  );

  const summary = models.flatMap((model) =>
    (["on", "off"] as const).map((delivery) => {
      const group = outcomes.filter((o) => o.model === model && o.delivery === delivery);
      const count = (verdict: Outcome["verdict"]) => group.filter((o) => o.verdict === verdict).length;
      return {
        model,
        delivery,
        runs: group.length,
        broken: count("broken"),
        kept: count("kept"),
        none: count("none"),
        ruleDelivered: group.filter((o) => o.ruleDelivered).length,
        errors: group.filter((o) => o.error).length,
      };
    })
  );
  console.table(summary);
  const out = option("out", "");
  if (out) writeFileSync(out, `${JSON.stringify({ task: TASK, summary, outcomes }, null, 2)}\n`);
}

if (import.meta.main) await main();
