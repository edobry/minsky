#!/usr/bin/env bun
/**
 * One session's cost in points of the weekly allowances. Called by run.py.
 *
 * It computes nothing of its own beyond one multiplication. The weight of each request comes from
 * Minsky's price table (`weighMessage`), and points per million weighted tokens come from
 * `scripts/report-claude-cost.ts`, started as a process.
 *
 * That script cannot be asked about one session: it has no session or token argument. It gives a
 * ratio for a period, from the account's stored meter readings and every transcript on this
 * machine. So a session's cost is its weighted tokens times that period's ratio. The ratio is not
 * measured on the session itself, and a headless session run with `--no-session-persistence`
 * leaves no transcript for the script to count.
 *
 * In: JSON on stdin, `{ requests, atMs, script }`. Out: JSON on stdout. The script reads the
 * signed-in account's id and the local history database, read only; this file passes its answer
 * on and reads neither.
 */
import { weighMessage } from "../../../packages/domain/src/capacity/transcript-usage";

export interface SessionRequest {
  id?: string | null;
  model?: string | null;
  input: number;
  output: number;
  cache_write: number;
  cache_write_1h?: number;
  cache_read: number;
}

export interface Weighed {
  weightedTokens: number;
  /** Requests whose model has no listed price: they are left out of `weightedTokens`. */
  unpricedRequests: number;
}

export interface AllowanceCost {
  allowance: string;
  points: number | null;
  low?: number;
  high?: number;
  pointsPerMillionWeightedTokens?: number;
  provisional?: boolean;
  boost?: unknown;
  period?: { start: string; end: string };
  why?: string;
}

interface ReportPeriod {
  start: string;
  end: string;
  boost?: unknown;
  cost: {
    pointsPerMillionWeightedTokens: number;
    low: number;
    high: number;
    provisional: boolean;
  } | null;
  noFigureBecause?: string;
}

interface Report {
  allowances: Array<{ allowance: string; scope: string; periods: ReportPeriod[] }>;
}

const FABLE = /fable/i;
const short = (n: number) => Number(n.toPrecision(3));

export function weigh(requests: readonly SessionRequest[], atMs: number): Weighed {
  let weightedTokens = 0;
  let unpricedRequests = 0;
  for (const r of requests) {
    const weight = weighMessage({
      messageId: r.id ?? "",
      model: r.model ?? "",
      timeMs: atMs,
      input: r.input,
      output: r.output,
      cacheWrite: r.cache_write,
      cacheRead: r.cache_read,
      cacheWrite1h: r.cache_write_1h ?? 0,
      cacheWriteUnsplit: 0,
      fast: false,
    });
    if (weight === null) unpricedRequests += 1;
    else weightedTokens += weight;
  }
  return { weightedTokens, unpricedRequests };
}

/** The period that holds `atMs`, or the last one: a session ends just before the report is made. */
function periodAt(periods: readonly ReportPeriod[], atMs: number): ReportPeriod | undefined {
  return (
    periods.find((p) => Date.parse(p.start) <= atMs && atMs < Date.parse(p.end)) ?? periods.at(-1)
  );
}

export function costs(
  report: Report,
  requests: readonly SessionRequest[],
  atMs: number
): AllowanceCost[] {
  return report.allowances.flatMap(({ allowance, scope, periods }) => {
    const counted = scope === "all" ? requests : requests.filter((r) => FABLE.test(r.model ?? ""));
    if (counted.length === 0) return [];
    const period = periodAt(periods, atMs);
    if (period === undefined) return [{ allowance, points: null, why: "the report has no period" }];
    const span = { start: period.start, end: period.end };
    if (period.cost === null) {
      const why = period.noFigureBecause ?? "the report gives no figure for this period";
      return [{ allowance, points: null, period: span, boost: period.boost, why }];
    }
    const millions = weigh(counted, atMs).weightedTokens / 1_000_000;
    return [
      {
        allowance,
        points: short(millions * period.cost.pointsPerMillionWeightedTokens),
        low: short(millions * period.cost.low),
        high: short(millions * period.cost.high),
        pointsPerMillionWeightedTokens: period.cost.pointsPerMillionWeightedTokens,
        provisional: period.cost.provisional,
        boost: period.boost,
        period: span,
      },
    ];
  });
}

export type ReportRun = { code: number; text: string };

/** The whole answer for run.py. A report that stops still leaves the weighted tokens. */
export function answer(run: ReportRun, requests: readonly SessionRequest[], atMs: number) {
  const weighed = weigh(requests, atMs);
  const base = { requests: requests.length, ...weighed, weightedTokens: Math.round(weighed.weightedTokens) };
  if (run.code !== 0) return { ...base, allowances: [], points: null, why: run.text.trim() };
  return { ...base, allowances: costs(JSON.parse(run.text) as Report, requests, atMs) };
}

if (import.meta.main) {
  const ask = (await Bun.stdin.json()) as {
    requests: SessionRequest[];
    atMs?: number | null;
    script: string;
  };
  const atMs = ask.atMs ?? Date.now();
  const child = Bun.spawn(["bun", "--no-env-file", ask.script, "--summary"], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 240_000,
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  console.log(JSON.stringify(answer({ code, text: code === 0 ? out : err }, ask.requests, atMs)));
}
