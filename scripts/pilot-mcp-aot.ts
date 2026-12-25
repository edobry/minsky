#!/usr/bin/env bun
import assert from "node:assert/strict";
import { closeSync, constants, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

export function summarize(samples: number[], elapsedMs: number) {
  assert(samples.length && elapsedMs > 0);
  const sorted = samples.toSorted((a, b) => a - b);
  const rank = (p: number) => sorted[Math.ceil(sorted.length * p) - 1];
  return {
    rps: (samples.length * 1000) / elapsedMs,
    p50: rank(0.5),
    p95: rank(0.95),
    p99: rank(0.99),
  };
}

export function parseUsage(output: string) {
  const fields = /^(\d+):(\d+)\.(\d\d)\s+(\d+)$/.exec(output.trim());
  assert(fields, "Expected macOS ps time and rss");
  const cpuMs = Number(fields[1]) * 60000 + Number(fields[2]) * 1000 + Number(fields[3]) * 10;
  return { cpuMs, rssMiB: Number(fields[4]) / 1024 };
}

function usage(pid: number) {
  const ps = Bun.spawnSync(["/bin/ps", "-p", String(pid), "-o", "time=,rss="]);
  assert.equal(ps.exitCode, 0);
  return parseUsage(ps.stdout.toString());
}

const host = "127.0.0.1";
const workload = [
  { name: "debug_echo", arguments: { message: "pilot-example" }, expected: "pilot-example" },
  { name: "repo_read_file", arguments: { path: "pilot.txt" }, expected: "synthetic-record" },
  { name: "debug_listMethods", arguments: {}, expected: "debug" },
];

async function invoke(client: Client, index: number) {
  const call = workload[index % workload.length];
  assert(call);
  const { name, arguments: args, expected } = call;
  const result = await client.callTool({ name, arguments: args });
  assert(!result.isError, `${name} returned an error`);
  const content = JSON.stringify(result.content);
  assert(content.includes(expected), `Unexpected ${name} result`);
  return content.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, "<timestamp>");
}

// O_NONBLOCK lets us prove the handler opened its read end before signalling.
async function drain(client: Client, child: Bun.Subprocess, home: string) {
  const path = "fixture.pipe";
  const fifo = resolve(home, path);
  assert.equal(Bun.spawnSync(["/usr/bin/mkfifo", fifo]).exitCode, 0);
  const pending = client
    .callTool({ name: "repo_read_file", arguments: { path } })
    .catch((error: unknown) => ({ isError: true, content: String(error) }));
  const deadline = performance.now() + 3000;
  let writer;
  for (;;) {
    try {
      writer = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENXIO" || performance.now() > deadline) {
        throw error;
      }
      await Bun.sleep(10);
    }
  }
  let phase = "shutdown acknowledgement";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out waiting for ${phase}`)), 15000);
  });
  const sentinel = "released-after-signal";
  try {
    try {
      child.kill("SIGTERM");
      for (;;) {
        try {
          await Promise.race([
            client.callTool({ name: "debug_echo", arguments: { message: "probe" } }),
            timeout,
          ]);
        } catch (error) {
          if (error instanceof Error && error.message.includes("Server is shutting down")) break;
          throw error;
        }
      }
      phase = "read response";
      writeSync(writer, sentinel);
    } finally {
      closeSync(writer);
    }
    const result = await Promise.race([pending, timeout]);
    assert(!result.isError && JSON.stringify(result.content).includes(sentinel), "Drain failed");
    phase = "process exit";
    const code = await Promise.race([child.exited, timeout]);
    assert.equal(code, 0);
    return code;
  } finally {
    clearTimeout(timer);
  }
}

async function trial(kind: "js" | "aot", port: number, baseline?: string[]) {
  const argv =
    kind === "js"
      ? [process.execPath, resolve("dist/minsky.js")]
      : [resolve("dist-native/minsky-aot")];
  const token = crypto.randomUUID();
  const url = new URL(`http://${host}:${port}/mcp`);
  const client = new Client({ name: "pilot", version: "1" });
  const home = mkdtempSync(resolve(tmpdir(), "mcp-pilot-"));
  let child: Bun.Subprocess | undefined;
  try {
    await Bun.write(resolve(home, "pilot.txt"), "synthetic-record");
    const start = performance.now();
    child = Bun.spawn(
      [...argv, "mcp", "start", "--http", "--require-auth", `--host=${host}`, `--port=${port}`],
      {
        cwd: home,
        stdout: "ignore",
        stderr: "ignore",
        env: {
          HOME: home,
          BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
          PATH: "/usr/bin:/bin",
          MINSKY_MCP_AUTH_TOKEN: token,
        },
      }
    );
    for (;;) {
      assert(child.exitCode === null && performance.now() - start < 15000, "Startup failed");
      const probe = await fetch(url, {
        method: "POST",
        body: "{}",
        signal: AbortSignal.timeout(1000),
      }).catch(() => undefined);
      if (probe) {
        await probe.text();
        assert.equal(probe.status, 401);
        break;
      }
      await Bun.sleep(10);
    }
    await client.connect(
      new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      })
    );
    const connectedMs = performance.now() - start;
    const schema: Awaited<ReturnType<Client["listTools"]>>["tools"] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools({ cursor });
      schema.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    assert(schema.length);
    const results = [JSON.stringify(schema.sort((a, b) => a.name.localeCompare(b.name)))];
    for (const [i, call] of workload.entries()) {
      assert(
        schema.some((tool) => tool.name === call.name),
        call.name
      );
      results.push(await invoke(client, i));
    }
    if (baseline)
      assert(
        results.every((v, i) => v === baseline[i]),
        "Schema or result drift"
      );
    for (let i = 0; i < 30; i++) await invoke(client, i);
    const before = usage(child.pid);
    const begin = performance.now();
    const samples: number[] = [];
    for (let i = 0; i < 3000; i++) {
      const sent = performance.now();
      assert((await invoke(client, i)) === results[1 + (i % workload.length)], "Result drift");
      samples.push(performance.now() - sent);
    }
    const stats = summarize(samples, performance.now() - begin);
    const after = usage(child.pid);
    const code = await drain(client, child, home);
    console.log({
      kind,
      tools: schema.length,
      connectedMs,
      ...stats,
      cpuMs: after.cpuMs - before.cpuMs,
      rssMiB: after.rssMiB,
      code,
    });
    return results;
  } finally {
    if (child?.exitCode === null) child.kill("SIGKILL");
    await child?.exited;
    rmSync(home, { recursive: true, force: true });
    await client.close();
  }
}

if (import.meta.main) {
  assert.equal(process.platform, "darwin");
  const socket = Bun.listen({ hostname: host, port: 0, socket: { data() {} } });
  const port = socket.port;
  assert(port);
  socket.stop();
  let baseline: string[] | undefined;
  for (const kind of ["js", "aot", "aot", "js"] as const) {
    const results = await trial(kind, port, baseline);
    baseline ??= results;
  }
}
