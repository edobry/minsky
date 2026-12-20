#!/usr/bin/env bun
/**
 * Verify the minsky-ops loops that the cockpit daemon hosts on this machine.
 *
 * Two modes:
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
 * Exit: 0 = pass, 1 = a check failed, 2 = the check could not run.
 * `SKIP` (exit 0) when the health URL is unreachable and `--allow-unreachable`
 * is passed, for machines that do not run the cockpit daemon.
 */
import "reflect-metadata";
import { assertServiceIdentity } from "../packages/domain/src/deployment/health-identity";
import {
  buildCockpitOpsContainer,
  createOpsLoopHost,
  DUE_CHECK_INTERVAL_MS,
  LOCAL_DEFAULT_ENABLED_PREFIXES,
  OPS_SERVICE_NAME,
  type OpsLoopHealth,
} from "../src/cockpit/ops-loop-host";
import { OPS_LOOP_DEFINITIONS } from "../src/commands/ops/start-command";
import opsDeployment from "../services/minsky-ops/deploy.config";

const FETCH_TIMEOUT_MS = 10_000;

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

async function tickOnce(loopName: string): Promise<never> {
  const definition = OPS_LOOP_DEFINITIONS.find((candidate) => candidate.name === loopName);
  if (!definition) {
    console.error(
      `No loop named "${loopName}". Loops: ${OPS_LOOP_DEFINITIONS.map((d) => d.name).join(", ")}`
    );
    process.exit(2);
  }
  const executeVar = `${definition.envPrefix}_EXECUTE`;
  if (process.env[executeVar] !== undefined && process.env[executeVar] !== "") {
    console.error(`${executeVar} is set; this script only runs a loop in shadow mode.`);
    process.exit(2);
  }

  // The daemon's CLI entry point does this at boot; a bare script has to.
  const { initializeConfiguration, CustomConfigFactory } = await import(
    "@minsky/domain/configuration"
  );
  await initializeConfiguration(new CustomConfigFactory(), { workingDirectory: process.cwd() });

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

async function probeHealth(allowUnreachable: boolean): Promise<never> {
  const url = opsDeployment.platform === "not-deployed" ? undefined : opsDeployment.healthUrl;
  if (!url) {
    console.error("services/minsky-ops/deploy.config.ts declares no health URL.");
    process.exit(2);
  }
  let status: number;
  let body: unknown;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    status = res.status;
    body = await res.json();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (allowUnreachable) {
      console.log(`SKIP: ${url} is unreachable (${message}).`);
      process.exit(0);
    }
    console.error(`Could not read ${url}: ${message}`);
    process.exit(2);
  }

  const identity = assertServiceIdentity(body, OPS_SERVICE_NAME);
  const loops =
    typeof body === "object" && body !== null && Array.isArray((body as { loops?: unknown }).loops)
      ? ((body as { loops: OpsLoopHealth[] }).loops ?? [])
      : [];
  const nowMs = Date.now();
  report("health", [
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
  ]);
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
} else {
  await probeHealth(args.includes("--allow-unreachable"));
}
