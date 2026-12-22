import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { startPrivatePostgres } from "../../scripts/ops-test-postgres";

const START_MS = 30_000;
const EXIT_MS = 5_000;
const STARTED = "ops_service.started";
const ATTEMPTS = 5;
let fixture: Awaited<ReturnType<typeof startPrivatePostgres>> | undefined;

// Bounds the hooks; each check below passes its own timeout.
setDefaultTimeout(90_000);
// Resolves only once the database accepts connections, before any check starts its clock.
beforeAll(async () => {
  fixture = await startPrivatePostgres();
});
afterAll(() => fixture?.stop());

async function exercise(probe?: (output: string) => Promise<void>) {
  if (!fixture) throw new Error("Private Postgres failed to start");
  const proc = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "src/cli.ts",
      "ops",
      "start",
      "--host",
      "127.0.0.1",
      "--port",
      "0",
    ],
    { env: fixture.env, stdout: "pipe", stderr: "pipe" }
  );
  // An interrupted run skips the `finally` below. Stop the service before the fixture's own
  // signal handler removes its home directory, which the service would otherwise recreate.
  const killNow = () => proc.kill("SIGKILL");
  const INTERRUPTS = ["SIGHUP", "SIGINT", "SIGTERM"] as const;
  for (const signal of INTERRUPTS) process.prependListener(signal, killNow);
  let output = "";
  const ready = Promise.withResolvers<void>();
  async function read(stream: ReadableStream<Uint8Array>) {
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      output += decoder.decode(chunk, { stream: true });
      if (output.includes(STARTED)) ready.resolve();
    }
  }
  const drained = Promise.all([read(proc.stdout), read(proc.stderr)]);
  const closed = Promise.all([proc.exited, drained]);
  const timer = setTimeout(() => ready.reject(new Error("Ops readiness timed out")), START_MS);
  try {
    await Promise.race([
      ready.promise,
      closed.then(() => {
        throw new Error(`Ops exited before readiness: ${output}`);
      }),
    ]);
    clearTimeout(timer);
    if (probe) await probe(output);
    const deadline = performance.now() + EXIT_MS;
    proc.kill("SIGTERM");
    const kill = setTimeout(() => proc.kill("SIGKILL"), EXIT_MS);
    try {
      const [code] = await closed;
      expect(proc.signalCode).toBeNull();
      expect(code).toBe(0);
      expect(performance.now()).toBeLessThanOrEqual(deadline);
      const started = output.indexOf(STARTED);
      const shutdown = output.indexOf('"ops_service.shutdown"');
      expect(shutdown).toBeGreaterThan(started);
      expect(output.indexOf("ops_service.shutdown_complete")).toBeGreaterThan(shutdown);
    } finally {
      clearTimeout(kill);
    }
  } finally {
    clearTimeout(timer);
    if (proc.exitCode === null && !proc.signalCode) proc.kill("SIGKILL");
    await closed;
    for (const signal of INTERRUPTS) process.off(signal, killNow);
  }
}

describe("ops start command", () => {
  test(
    "GET /health returns 200 with loop status",
    async () => {
      await exercise(async (output) => {
        // Extract the port from the log output (Bun assigns a random port for port 0).
        // Log line example: "port":12345
        const portMatch = output.match(/"port"\s*:\s*(\d+)/);
        expect(portMatch).not.toBeNull();
        const portStr = portMatch?.[1] ?? "";
        expect(portStr).not.toBe("");
        const assignedPort = parseInt(portStr, 10);

        // Probe the health endpoint.
        const resp = await fetch(`http://127.0.0.1:${assignedPort}/health`, {
          signal: AbortSignal.timeout(EXIT_MS),
        });
        expect(resp.status).toBe(200);

        const body = (await resp.json()) as {
          service: string;
          status: string;
          loops: Array<{ name: string; enabled: boolean }>;
        };
        expect(body.service).toBe("minsky-ops");
        expect(body.status).toBe("ok");
        expect(Array.isArray(body.loops)).toBe(true);

        // Verify adoption-sweeper loop is registered (disabled by default).
        const sweeper = body.loops.find((l) => l.name === "adoption-sweeper");
        expect(sweeper).toBeDefined();
        expect(sweeper?.enabled).toBe(false);

        expect(body.loops.every((loop) => !loop.enabled)).toBe(true);
      });
    },
    START_MS + EXIT_MS * 3
  );

  test(
    "SIGTERM shuts down cleanly within 5s",
    async () => {
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) await exercise();
    },
    (START_MS + EXIT_MS * 2) * ATTEMPTS
  );
});
