#!/usr/bin/env bun
/**
 * bun run.ts <up to this many of the sample's new reviews>. Runs what is missing, five at a time, in
 * batches of 25: one review at a time. Before each batch it waits while the shared Claude week is above
 * 80% or five or more pull request reviews run. Stops at a usage limit. Safe to repeat.
 * FROZEN (environment variable, required): the root of the frozen checkout whose reviewer source is used.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { loadavg } from "node:os";
const HERE = `${import.meta.dir}/..`;
const ROOT = `${import.meta.dir}/../../../../../..`;
const FROZEN = process.env.FROZEN;
const upTo = Number(Bun.argv[2]);
let timeouts = 0;
const allowed = () => 1; // one review at a time
const todo = JSON.parse(readFileSync(`${HERE}/sample.json`, "utf8")).new.slice(0, upTo)
  .filter((r: any) => !existsSync(`${HERE}/results/${r.pr}-${r.run}.json`))
  // The small size: only sol and terra, once each.
  .filter((r: any) => r.run === 1 && (r.model === "gpt-6.2-sol" || r.model === "gpt-6.1-terra"));
const say = (line: string) => { const text = `${new Date().toLocaleTimeString("en-GB")} ${line}`; console.log(text); appendFileSync(`${HERE}/run.log`, `${text}\n`); };
async function shortOf(): Promise<string | undefined> {
  const load = loadavg()[0]!;
  const cap = Bun.spawnSync(["minsky", "observability", "capacity", "assess", "anthropic", "--model", "opus"], { cwd: ROOT, timeout: 60000 });
  const text = cap.stdout.toString();
  let read = Number(/"usedPercent": ([\d.]+)/.exec(text)?.[1] ?? NaN);
  let at = Number(/"observedAt": (\d+)/.exec(text)?.[1] ?? NaN);
  // reading.json {percent, at} is a value read by hand (get_usage). The newer of the two counts.
  const hand = JSON.parse(readFileSync(`${HERE}/reading.json`, "utf8"));
  if (!(at >= hand.at)) { read = hand.percent; at = hand.at; }
  const hours = (Date.now() - at) / 3600000;
  // The reading can be old. Then count with 20 points an hour.
  const used = Math.round(read + 20 * hours);
  say(`week read ${read}% ${Math.round(hours * 60)} min ago, counted as ${used}%, load ${load.toFixed(0)}`);
  if (!(used <= 80)) return `week at ${used}%`;
  const health: any = await fetch("http://127.0.0.1:51284/health", { signal: AbortSignal.timeout(8000) }).then((r) => r.json()).catch(() => ({}));
  if ((health.inflightCount ?? 0) >= 5) return `${health.inflightCount} pull request reviews running`;
  return undefined;
}
let failed = 0, done = 0, stop = "";
say(`${todo.length} to do of the first ${upTo}`);
for (let i = 0; i < todo.length && !stop; i += 25) {
  for (let why = await shortOf(), n = 0; why; why = await shortOf(), n++) { if (n % 10 === 0) say(`waiting: ${why}`); if (n > 180) { stop = `waited too long: ${why}`; break; } await Bun.sleep(60000); }
  const queue = todo.slice(i, i + 25);
  await Promise.all(Array.from({ length: 5 }, async (_, lane) => {
    while (queue.length && !stop) {
      if (lane >= allowed()) { await Bun.sleep(20000); continue; }
      const r = queue.shift(); if (!r) break;
      const p = Bun.spawn(["nice", "-n", "5", "bun", `${import.meta.dir}/replay.mjs`, String(r.pr), r.merge, String(r.run)], { env: { ...process.env, FROZEN }, stdout: "pipe", stderr: "pipe" });
      const [err, code] = [await new Response(p.stderr).text(), await p.exited];
      if (code === 0) done++; else {
        failed++; if (/timed? ?out|timeout/i.test(err)) timeouts++; const line = err.split("\n").find((l) => /error/i.test(l)) ?? err.slice(0, 200); say(`failed ${r.pr}-${r.run}: ${line.slice(0, 220)}`);
        if (/usage unavailable|usage limit|limit reached|http_429|overage/i.test(err)) stop = "usage limit"; else if (failed > 15 && failed > done / 4) stop = "too many failures";
      }
    }
  }));
  say(`${done} done, ${failed} failed`);
}
say(stop ? `STOPPED: ${stop}` : "finished");
