#!/usr/bin/env bun
/**
 * Verify the minsky-ops loops that the cockpit daemon hosts on this machine.
 *
 * Three modes:
 *
 *   bun scripts/verify-ops-loops-local.ts
 *     Reads the health URL `services/minsky-ops/deploy.config.ts` declares and
 *     checks that the body carries `service: "minsky-ops"`, lists every loop in
 *     the loop table, shows the locally enabled loops as enabled and scheduled,
 *     and shows each enabled loop's last finished attempt inside its interval
 *     (plus a minute of scheduler slack). A loop that has not finished an
 *     attempt yet fails the check: run it again once the daemon has been up for
 *     a minute.
 *
 *   bun scripts/verify-ops-loops-local.ts --tick-once <loop>
 *     Runs one tick of <loop> in THIS process, through the same host code and
 *     the same container the daemon uses, without the daemon. Nothing is
 *     written to the daemon's state file. Refuses to run when the loop's
 *     `<PREFIX>_EXECUTE` variable is set, so it can only ever run a loop in
 *     shadow mode.
 *
 *   bun scripts/verify-ops-loops-local.ts --isolated
 *     Starts, in THIS process and on a free loopback port, the same pieces the
 *     daemon runs: the loop host on the real interval sweeper, and the real
 *     `/api/ops/health` route. Waits for every locally enabled loop to finish a
 *     shadow tick, then runs the health checks above against that port, and
 *     reads the deployment status through the local deployment adapter pointed
 *     at it. This is how the route and the adapter are exercised before the
 *     daemon itself runs this code. Nothing is written to the daemon's state
 *     file. Refuses to run when any loop's `<PREFIX>_EXECUTE` variable is set.
 *
 * Exit: 0 = pass, 1 = a check failed, 2 = the check could not run.
 * `SKIP` (exit 0) when the health URL is unreachable and `--allow-unreachable`
 * is passed, for machines that do not run the cockpit daemon.
 */
import "reflect-metadata";
import express from "express";
import { assertServiceIdentity } from "../packages/domain/src/deployment/health-identity";
import { LocalDeploymentAdapter } from "../packages/domain/src/deployment/local/adapter";
import {
  buildCockpitOpsContainer,
  createOpsLoopHost,
  DUE_CHECK_INTERVAL_MS,
  LOCAL_DEFAULT_ENABLED_PREFIXES,
  OPS_SERVICE_NAME,
  startOpsLoopHost,
  type OpsLoopHealth,
  type PersistedState,
} from "../src/cockpit/ops-loop-host";
import { mountOpsRoutes } from "../src/cockpit/routes/ops";
import { createIntervalSweeper } from "../src/cockpit/sweepers";
import { OPS_LOOP_DEFINITIONS } from "../src/commands/ops/start-command";
import opsDeployment from "../services/minsky-ops/deploy.config";

const FETCH_TIMEOUT_MS = 10_000;
/** How long `--isolated` waits for the enabled loops' first ticks. */
const ISOLATED_FIRST_TICK_TIMEOUT_MS = 180_000;

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

function report(mode: string, checks: Check[]): never {
  for (const check of checks) {
    console.log(`${check.ok ? "PASS" : "FAIL"}  ${check.name}: ${check.detail}`);
  }
  const failed = checks.filter((check) => !check.ok);
  console.log(JSON.stringify({ mode, passed: failed.length === 0, checks }, null, 2));
  process.exit(failed.length === 0 ? 0 : 1);
}

function refuseIfExecuteSet(envPrefixes: readonly string[]): void {
  for (const envPrefix of envPrefixes) {
    const executeVar = `${envPrefix}_EXECUTE`;
    if (process.env[executeVar] !== undefined && process.env[executeVar] !== "") {
      console.error(`${executeVar} is set; this script only runs a loop in shadow mode.`);
      process.exit(2);
    }
  }
}

/** The daemon's CLI entry point does this at boot; a bare script has to. */
async function initializeConfigurationLikeTheDaemon(): Promise<void> {
  const { initializeConfiguration, CustomConfigFactory } = await import(
    "@minsky/domain/configuration"
  );
  await initializeConfiguration(new CustomConfigFactory(), { workingDirectory: process.cwd() });
}

async function tickOnce(loopName: string): Promise<never> {
  const definition = OPS_LOOP_DEFINITIONS.find((candidate) => candidate.name === loopName);
  if (!definition) {
    console.error(
      `No loop named "${loopName}". Loops: ${OPS_LOOP_DEFINITIONS.map((d) => d.name).join(", ")}`
    );
    process.exit(2);
  }
  refuseIfExecuteSet([definition.envPrefix]);
  await initializeConfigurationLikeTheDaemon();

  const host = createOpsLoopHost({
    definitions: [definition],
    buildContainer: buildCockpitOpsContainer,
    // No timer: the one attempt below is the whole run.
    schedule: () => () => {},
    env: { [`${definition.envPrefix}_ENABLED`]: "true" },
    // Kept in memory so the daemon's record of its own ticks is untouched.
    stateStore: { load: () => ({}), save: () => {} },
  });
  const startedMs = Date.now();
  const result = await host.attempt(loopName);
  const health = host.health()[0];
  report("tick-once", [
    {
      name: `${loopName} tick`,
      ok: result.ok && health?.lastRunAt != null,
      detail: result.ok
        ? `finished in ${Date.now() - startedMs}ms, lastRunAt ${health?.lastRunAt}`
        : `failed (errorCount ${health?.errorCount}); the cause is in this process's log output`,
    },
  ]);
}

function checkLoop(loop: OpsLoopHealth | undefined, name: string, nowMs: number): Check[] {
  if (!loop) return [{ name, ok: false, detail: "not listed in the health body" }];
  const definition = OPS_LOOP_DEFINITIONS.find((candidate) => candidate.name === name);
  const expectedOn =
    definition !== undefined && LOCAL_DEFAULT_ENABLED_PREFIXES.includes(definition.envPrefix);
  const checks: Check[] = [
    {
      name: `${name} enabled`,
      ok: loop.enabled === expectedOn,
      detail: `enabled=${loop.enabled}, expected ${expectedOn} from the local defaults`,
    },
  ];
  if (!loop.enabled) return checks;
  checks.push({
    name: `${name} scheduled`,
    ok: loop.scheduled,
    detail: `scheduled=${loop.scheduled}`,
  });
  const attempts = [loop.lastRunAt, loop.lastErrorAt]
    .filter((iso): iso is string => iso !== null)
    .map((iso) => Date.parse(iso));
  const lastAttemptMs = attempts.length > 0 ? Math.max(...attempts) : null;
  const ageMs = lastAttemptMs === null ? null : nowMs - lastAttemptMs;
  checks.push({
    name: `${name} ticked within its interval`,
    ok: ageMs !== null && ageMs <= loop.intervalMs + DUE_CHECK_INTERVAL_MS,
    detail:
      ageMs === null
        ? "no finished attempt recorded yet"
        : `last attempt ${Math.round(ageMs / 1000)}s ago (interval ${loop.intervalMs / 1000}s), ` +
          `lastRunAt ${loop.lastRunAt}, lastErrorAt ${loop.lastErrorAt}`,
  });
  checks.push({
    name: `${name} last attempt succeeded`,
    ok: loop.lastRunAt !== null && (loop.lastErrorAt === null || loop.lastRunAt > loop.lastErrorAt),
    detail: `lastRunAt ${loop.lastRunAt}, lastErrorAt ${loop.lastErrorAt}, errorCount ${loop.errorCount}`,
  });
  return checks;
}

async function healthChecks(url: string): Promise<{ checks: Check[] } | { unreachable: string }> {
  let status: number;
  let body: unknown;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    status = res.status;
    body = await res.json();
  } catch (err) {
    return { unreachable: err instanceof Error ? err.message : String(err) };
  }

  const identity = assertServiceIdentity(body, OPS_SERVICE_NAME);
  const loops =
    typeof body === "object" && body !== null && Array.isArray((body as { loops?: unknown }).loops)
      ? ((body as { loops: OpsLoopHealth[] }).loops ?? [])
      : [];
  const nowMs = Date.now();
  return {
    checks: [
      { name: "HTTP status", ok: status === 200, detail: `${status} from ${url}` },
      {
        name: "service identity",
        ok: identity.ok,
        detail: identity.ok ? `service: "${OPS_SERVICE_NAME}"` : JSON.stringify(identity),
      },
      ...OPS_LOOP_DEFINITIONS.flatMap((definition) =>
        checkLoop(
          loops.find((loop) => loop.name === definition.name),
          definition.name,
          nowMs
        )
      ),
    ],
  };
}

async function probeHealth(allowUnreachable: boolean): Promise<never> {
  const url = opsDeployment.platform === "not-deployed" ? undefined : opsDeployment.healthUrl;
  if (!url) {
    console.error("services/minsky-ops/deploy.config.ts declares no health URL.");
    process.exit(2);
  }
  const result = await healthChecks(url);
  if ("unreachable" in result) {
    if (allowUnreachable) {
      console.log(`SKIP: ${url} is unreachable (${result.unreachable}).`);
      process.exit(0);
    }
    console.error(`Could not read ${url}: ${result.unreachable}`);
    process.exit(2);
  }
  report("health", result.checks);
}

async function isolated(): Promise<never> {
  if (opsDeployment.platform !== "local") {
    console.error("services/minsky-ops/deploy.config.ts does not declare a local deployment.");
    process.exit(2);
  }
  refuseIfExecuteSet(OPS_LOOP_DEFINITIONS.map((definition) => definition.envPrefix));
  await initializeConfigurationLikeTheDaemon();

  let saved: PersistedState = {};
  const stop = startOpsLoopHost({
    definitions: OPS_LOOP_DEFINITIONS,
    buildContainer: buildCockpitOpsContainer,
    schedule: createIntervalSweeper,
    // Kept in memory: the daemon's record of its own ticks is untouched, and
    // every enabled loop is due at once.
    stateStore: {
      load: () => structuredClone(saved),
      save: (next) => {
        saved = structuredClone(next);
      },
    },
  });
  const app = express();
  mountOpsRoutes(app);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const address = server.address();
  if (address === null || typeof address === "string") {
    console.error("Could not read the port the isolated server bound.");
    process.exit(2);
  }
  const url = `http://127.0.0.1:${address.port}/api/ops/health`;
  console.log(`isolated host listening at ${url}`);

  const enabledNames = OPS_LOOP_DEFINITIONS.filter((definition) =>
    LOCAL_DEFAULT_ENABLED_PREFIXES.includes(definition.envPrefix)
  ).map((definition) => definition.name);
  const deadlineMs = Date.now() + ISOLATED_FIRST_TICK_TIMEOUT_MS;
  let firstTicksDone = false;
  while (!firstTicksDone && Date.now() < deadlineMs) {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const body = (await (await fetch(url)).json()) as { loops: OpsLoopHealth[] };
    firstTicksDone = enabledNames.every((name) => {
      const loop = body.loops.find((candidate) => candidate.name === name);
      return loop !== undefined && (loop.lastRunAt !== null || loop.lastErrorAt !== null);
    });
  }

  const health = await healthChecks(url);
  const checks: Check[] =
    "unreachable" in health
      ? [{ name: "health route", ok: false, detail: health.unreachable }]
      : health.checks;

  try {
    const adapter = new LocalDeploymentAdapter({ ...opsDeployment, healthUrl: url });
    const record = await adapter.getLatestDeploymentStatus();
    console.log(`deployment status: ${JSON.stringify(record, null, 2)}`);
    checks.push({
      name: "deployment status through the local adapter",
      ok: record.status === "SUCCESS",
      detail: `status ${record.status}, commit ${record.commitHash ?? "none reported"}`,
    });
  } catch (err) {
    checks.push({
      name: "deployment status through the local adapter",
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  stop();
  server.close();
  report("isolated", checks);
}

const args = process.argv.slice(2);
const tickIndex = args.indexOf("--tick-once");
if (tickIndex !== -1) {
  const loopName = args[tickIndex + 1];
  if (!loopName) {
    console.error("--tick-once needs a loop name.");
    process.exit(2);
  }
  await tickOnce(loopName);
} else if (args.includes("--isolated")) {
  await isolated();
} else {
  await probeHealth(args.includes("--allow-unreachable"));
}
