// A real Ops process reads its config from a real file in the fixture's home.
/* eslint-disable custom/no-real-fs-in-tests */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startPrivatePostgres } from "../../scripts/ops-test-postgres";

const START_MS = 30_000;
const EXIT_MS = 5_000;
const STARTED = "ops_service.started";
const ATTEMPTS = 5;
/** The one job the local setting switches on. */
const SWITCHED_ON = "remainder-expiry";
let fixture: Awaited<ReturnType<typeof startPrivatePostgres>> | undefined;

// Bounds the hooks; each check below passes its own timeout.
setDefaultTimeout(90_000);
// Resolves only once the database accepts connections, before any check starts its clock.
beforeAll(async () => {
  fixture = await startPrivatePostgres();
});
afterAll(() => fixture?.stop());

/** How the service is run: the hosted form unless a check says otherwise. */
const HOSTED = { args: ["--port", "0"], ready: STARTED, scope: "ops_service" };

async function exercise(
  probe?: (output: () => string) => Promise<void>,
  mode: typeof HOSTED = HOSTED
) {
  if (!fixture) throw new Error("Private Postgres failed to start");
  const proc = Bun.spawn(
    // eslint-disable-next-line custom/require-isolated-service-start -- the fixture builds the environment, with a throwaway Postgres
    [
      process.execPath,
      "--no-env-file",
      "src/cli.ts",
      "ops",
      "start",
      "--host",
      "127.0.0.1",
      ...mode.args,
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
      if (output.includes(mode.ready)) ready.resolve();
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
    if (probe) await probe(() => output);
    const deadline = performance.now() + EXIT_MS;
    proc.kill("SIGTERM");
    const kill = setTimeout(() => proc.kill("SIGKILL"), EXIT_MS);
    try {
      const [code] = await closed;
      expect(proc.signalCode).toBeNull();
      expect(code).toBe(0);
      expect(performance.now()).toBeLessThanOrEqual(deadline);
      const started = output.indexOf(mode.ready);
      const shutdown = output.indexOf(`"${mode.scope}.shutdown"`);
      expect(shutdown).toBeGreaterThan(started);
      expect(output.indexOf(`${mode.scope}.shutdown_complete`)).toBeGreaterThan(shutdown);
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
        const portMatch = output().match(/"port"\s*:\s*(\d+)/);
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

  test(
    "a local setting switches one job on in dry-run and leaves the others off",
    async () => {
      if (!fixture) throw new Error("Private Postgres failed to start");
      const home = fixture.env.HOME;
      const config = join(home, ".config", "minsky", "config.yaml");
      mkdirSync(join(home, ".config", "minsky"), { recursive: true });
      // The daemon's default-on jobs off, one default-off job in dry-run.
      writeFileSync(
        config,
        [
          "ops:",
          "  jobs:",
          "    adoption-sweeper: off",
          "    package-lifecycle: off",
          "    table-writes: off",
          "    transcript-check: off",
          `    ${SWITCHED_ON}: dry-run`,
          "    no-such-job: live",
          "",
        ].join("\n")
      );
      try {
        await exercise(
          async (output) => {
            const port = output().match(/"ops_daemon\.started".*?"port"\s*:\s*(\d+)/)?.[1];
            const body = (await (
              await fetch(`http://127.0.0.1:${port}/health`, {
                signal: AbortSignal.timeout(EXIT_MS),
              })
            ).json()) as {
              localSettings: { file: string; problems: string[] };
              database?: { reachable: boolean; reason: string; waitingJobs: string[] };
              loops: Array<{
                name: string;
                mode: string;
                source: string;
                scheduled: boolean;
                waitsForDatabase?: boolean;
              }>;
            };

            expect(body.loops.map((l) => [l.name, l.mode, l.source, l.scheduled])).toEqual([
              ["adoption-sweeper", "off", "local", false],
              ["toil-miner", "off", "default", false],
              [SWITCHED_ON, "dry-run", "local", true],
              ["package-lifecycle", "off", "local", false],
              ["table-writes", "off", "local", false],
              ["transcript-check", "off", "local", false],
            ]);
            expect(body.localSettings.file).toBe(config);
            expect(body.localSettings.problems).toEqual([
              expect.stringContaining("ops.jobs.no-such-job names no Ops job"),
            ]);

            const started = () =>
              output()
                .split("\n")
                .filter((line) => line.includes('"event":"ops_loop.tick_starting"'));
            // Updating test expectation (mt#6042): a job is no longer started while Ops
            // cannot use its database. This fixture's Postgres has no `vector` extension
            // (neither `postgres:17` on a Mac nor the CI runner's own server), so the one
            // job is named as waiting and nothing ticks. Before, the job was started and
            // failed at its first use of the database.
            expect(body.database).toEqual({
              reachable: false,
              reason: "not-set-up",
              waitingJobs: [SWITCHED_ON],
            });
            expect(body.loops.filter((l) => l.waitsForDatabase).map((l) => l.name)).toEqual([
              SWITCHED_ON,
            ]);
            // The first due check ran at the start. Nothing may have started since.
            await Bun.sleep(EXIT_MS);
            expect(started()).toEqual([]);
            expect(output()).toContain('"event":"ops_database.away"');
          },
          {
            args: ["--local-daemon", "--port", "0", "--state-file", join(home, "loops.json")],
            ready: "ops_daemon.started",
            scope: "ops_daemon",
          }
        );
      } finally {
        rmSync(config, { force: true });
      }
    },
    START_MS * 2 + EXIT_MS * 3
  );
});
