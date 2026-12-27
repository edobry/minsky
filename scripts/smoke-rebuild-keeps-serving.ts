#!/usr/bin/env bun
/**
 * A rebuild must not interrupt what is served or read from the built folders (mt#5975).
 *
 * Runs the real `bun run build` in this checkout while it asks for the Cockpit page every
 * 100 ms and reads the other built files. Then it kills builds part-way, and runs two at
 * once. Exits with 1 if anything was missing or incomplete at any moment.
 *
 *   bun run build && bun scripts/smoke-rebuild-keeps-serving.ts
 */
import "reflect-metadata";
import { spawn } from "child_process";
import { readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createCockpitServer } from "../src/cockpit/server";

const ROOT = join(import.meta.dir, "..");
const PROBE_EVERY_MS = 100;
const BUILD_LIMIT_MS = 5 * 60_000;
/** Parts of an undisturbed build's duration after which one is killed. */
const KILL_AT = [0.2, 0.6, 0.95];

/** The page can come from either, depending on how the Cockpit was started. */
const PAGE_FOLDERS = ["dist/cockpit-web", "src/cockpit/web/dist"];
const PROGRAMS = ["dist/minsky.js", "dist/mcp-shim.js"];
const MIGRATIONS = join(ROOT, "dist/storage/migrations/pg");

const problems = new Map<string, number>();
const report = (problem: string) => problems.set(problem, (problems.get(problem) ?? 0) + 1);

const servers = PAGE_FOLDERS.map((folder) => {
  const app = createCockpitServer({
    overrideToken: "smoke",
    overrideWebDistDir: join(ROOT, folder),
  });
  const server = createServer(app).listen(0, "127.0.0.1");
  return {
    folder,
    server,
    url: () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  };
});

const scriptsOf = (html: string) => [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)];

async function expectOk(url: string, what: string): Promise<string> {
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (response.status !== 200) report(`${what}: ${response.status}`);
  return response.text();
}

/** What a tab that was opened before the first build asks for. */
const oldTabs = new Map<string, string[]>();
const sizes = new Map<string, Set<number>>(PROGRAMS.map((file) => [file, new Set()]));

async function probe(): Promise<void> {
  for (const { folder, url } of servers) {
    const html = await expectOk(`${url()}/`, `${folder}, page`);
    const assets = scriptsOf(html).map((match) => match[1] ?? "");
    if (!oldTabs.has(folder)) oldTabs.set(folder, assets);
    for (const asset of assets) await expectOk(url() + asset, `${folder}, script of the page`);
    for (const asset of oldTabs.get(folder) ?? []) {
      await expectOk(url() + asset, `${folder}, script of a tab from before the build`);
    }
  }
  for (const file of PROGRAMS) {
    try {
      sizes.get(file)?.add(statSync(join(ROOT, file)).size);
    } catch {
      // intentional-swallow: recorded as the finding
      report(`${file}: missing`);
    }
  }
  try {
    const journal = JSON.parse(
      String(readFileSync(join(MIGRATIONS, "meta/_journal.json"), "utf8"))
    );
    for (const { tag } of journal.entries) readFileSync(join(MIGRATIONS, `${tag}.sql`));
  } catch (error) {
    report(`migrations: ${String(error).replaceAll(ROOT, "")}`);
  }
}

function startBuild(): { exited: Promise<number | null>; kill: () => void } {
  const child = spawn("bun", ["run", "build"], {
    cwd: ROOT,
    // A process group of its own, so that all of it can be killed.
    detached: true,
    stdio: "ignore",
    timeout: BUILD_LIMIT_MS,
  });
  let running = true;
  const exited = new Promise<number | null>((resolve) => {
    child.once("exit", (code) => {
      running = false;
      resolve(code);
    });
  });
  return { exited, kill: () => void (running && child.pid && process.kill(-child.pid, "SIGKILL")) };
}

async function probeWhile(running: Promise<unknown>): Promise<number> {
  let done = false;
  void running.finally(() => (done = true));
  let probes = 0;
  while (!done) {
    await probe();
    probes++;
    await Bun.sleep(PROBE_EVERY_MS);
  }
  await probe();
  return probes + 1;
}

/** Sizes other than those before and after belong to a file that was only partly written. */
function checkSizes(allowed: Map<string, number[]>): void {
  for (const [file, seen] of sizes) {
    for (const size of seen) {
      if (!allowed.get(file)?.includes(size)) report(`${file}: incomplete, ${size} bytes`);
    }
  }
}
const currentSizes = () =>
  new Map(PROGRAMS.map((file) => [file, statSync(join(ROOT, file)).size] as const));

await probe();
if (problems.size > 0) {
  console.error("There is no complete build to start from. Run `bun run build` first.");
  console.error([...problems.keys()].join("\n"));
  process.exit(2);
}
const before = currentSizes();

const startedAt = performance.now();
const undisturbed = startBuild().exited;
const probes = await probeWhile(undisturbed);
const duration = performance.now() - startedAt;
if ((await undisturbed) !== 0) report(`the build failed with ${await undisturbed}`);
console.log(`One build: ${probes} probes in ${(duration / 1000).toFixed(1)} s`);

for (const part of KILL_AT) {
  const build = startBuild();
  const killed = Bun.sleep(duration * part).then(() => {
    build.kill();
    return build.exited;
  });
  const count = await probeWhile(killed);
  console.log(`Killed after ${Math.round(part * 100)}% of that time: ${count} probes`);
}

const both = Promise.all([startBuild().exited, startBuild().exited]);
const count = await probeWhile(both);
if ((await both).some((code) => code !== 0)) report("one of two simultaneous builds failed");
console.log(`Two at once: ${count} probes`);

const after = currentSizes();
checkSizes(new Map(PROGRAMS.map((file) => [file, [before.get(file) ?? 0, after.get(file) ?? 0]])));

for (const { server } of servers) server.close();
if (problems.size > 0) {
  console.error("FAILED");
  for (const [problem, times] of problems) console.error(`  ${times}x ${problem}`);
  process.exit(1);
}
console.log("PASSED: the page, the programs and the migrations were complete at every probe.");
process.exit(0);
