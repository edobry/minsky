#!/usr/bin/env bun
/**
 * bun check-run.ts <full> <claim>: checks reported faults 1..<full> of findings-sample.json with the
 * reporter's reasoning, then 1..<claim> a second time with the claim alone (mt#6069). One at a time.
 * Before every ten it waits while the shared Claude week is above 80% or five or more pull request
 * reviews run, as run.ts does. Stops at a usage limit. Safe to repeat: finished checks are skipped.
 * FROZEN (environment variable, required): the root of the frozen checkout whose reviewer source is used.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
const HERE = `${import.meta.dir}/..`;
const ROOT = `${import.meta.dir}/../../../../../..`;
const FROZEN = process.env.FROZEN;
const [full, claim] = [Number(Bun.argv[2]), Number(Bun.argv[3] ?? 0)];
const say = (line: string) => { const text = `${new Date().toLocaleTimeString("en-GB")} ${line}`; console.log(text); appendFileSync(`${HERE}/check.log`, `${text}\n`); };
const todo = [...Array.from({ length: full }, (_, i) => [i + 1, "full"]), ...Array.from({ length: claim }, (_, i) => [i + 1, "claim"])]
  .filter(([id, v]) => !existsSync(`${HERE}/checks/${id}-${v}.json`));
async function shortOf(): Promise<string | undefined> {
  const cap = Bun.spawnSync(["minsky", "observability", "capacity", "assess", "anthropic", "--model", "opus"], { cwd: ROOT, timeout: 60000 });
  const text = cap.stdout.toString();
  let read = Number(/"usedPercent": ([\d.]+)/.exec(text)?.[1] ?? NaN);
  let at = Number(/"observedAt": (\d+)/.exec(text)?.[1] ?? NaN);
  const hand = JSON.parse(readFileSync(`${HERE}/reading.json`, "utf8"));
  if (!(at >= hand.at)) { read = hand.percent; at = hand.at; }
  const hours = (Date.now() - at) / 3600000; const used = Math.round(read + 20 * hours);
  say(`week read ${read}% ${Math.round(hours * 60)} min ago, counted as ${used}%`);
  if (!(used <= 80)) return `week at ${used}%`;
  const health: any = await fetch("http://127.0.0.1:51284/health", { signal: AbortSignal.timeout(8000) }).then((r) => r.json()).catch(() => ({}));
  if ((health.inflightCount ?? 0) >= 5) return `${health.inflightCount} pull request reviews running`;
  return undefined;
}
let failed = 0, done = 0, stop = "";
say(`${todo.length} checks to do`);
for (let i = 0; i < todo.length && !stop; i++) {
  if (i % 10 === 0) for (let why = await shortOf(), n = 0; why; why = await shortOf(), n++) { if (n % 10 === 0) say(`waiting: ${why}`); if (n > 180) { stop = `waited too long: ${why}`; break; } await Bun.sleep(60000); }
  if (stop) break;
  const [id, v] = todo[i]!;
  const p = Bun.spawn(["nice", "-n", "5", "bun", `${import.meta.dir}/check.mjs`, String(id), String(v)], { env: { ...process.env, FROZEN }, stdout: "pipe", stderr: "pipe" });
  const [outText, err, code] = [await new Response(p.stdout).text(), await new Response(p.stderr).text(), await p.exited];
  if (code === 0) { done++; say(outText.trim().split("\n").pop() ?? ""); } else {
    failed++; const line = err.split("\n").find((l) => /error/i.test(l) && !l.startsWith("{")) ?? err.slice(-200); say(`failed ${id}-${v}: ${line.slice(0, 220)}`);
    if (/usage unavailable|usage limit|limit reached|http_429|overage/i.test(err)) stop = "usage limit"; else if (failed > 8 && failed > done / 4) stop = "too many failures";
  }
}
say(stop ? `STOPPED: ${stop}` : `finished: ${done} done, ${failed} failed`);
