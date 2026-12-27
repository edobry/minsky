/**
 * Guards the port choice behind the service image probe (mt#5767).
 *
 * The probe connects to the port before the service listens on it. If the port
 * is one the kernel also hands to outgoing connections, an attempt can connect
 * to itself and read its own request back as a malformed response.
 */

import { describe, expect, it } from "bun:test";
import { join } from "node:path";

/** Lowest port Linux uses for outgoing connections by default. */
const LINUX_OUTGOING_LOW = 32768;

const PROBE = join(import.meta.dir, "probe-service-image.ts");
const script = await Bun.file(join(import.meta.dir, "smoke-service-images.sh")).text();

/**
 * Run the real probe with a 40000-40099 outgoing range and a peer that answers
 * as the wrong service. The stubs replace the container's `/proc` file and the
 * network, so a PORT that gets past the range guard stops at the identity check.
 */
async function runProbe(port: number): Promise<{ exitCode: number; stderr: string }> {
  const child = `
    const file = Bun.file;
    Bun.file = (path, options) => path === "/proc/sys/net/ipv4/ip_local_port_range"
      ? { text: async () => "40000\\t40099\\n" }
      : file(path, options);
    globalThis.fetch = async () => Response.json({ service: "minsky-other" });
    await import(${JSON.stringify(PROBE)});
  `;
  const proc = Bun.spawn([process.execPath, "-e", child], {
    env: { PORT: String(port) },
    stdout: "ignore",
    stderr: "pipe",
    timeout: 10_000,
  });
  const stderr = await new Response(proc.stderr).text();
  return { exitCode: await proc.exited, stderr };
}

describe("smoke-service-images.sh", () => {
  it("picks a port below Linux's default outgoing range", () => {
    const match = /^export PORT=\$\(\((\d+) \+ RANDOM % (\d+)\)\)$/m.exec(script);
    expect(match).not.toBeNull();

    const lowest = Number(match?.[1]);
    const highest = lowest + Number(match?.[2]) - 1;

    expect(lowest).toBeGreaterThanOrEqual(1024);
    expect(highest).toBeLessThan(LINUX_OUTGOING_LOW);
  });
});

describe("probe-service-image.ts port guard", () => {
  it.each([40000, 40099])("refuses PORT %i inside the outgoing range", async (port) => {
    const { exitCode, stderr } = await runProbe(port);

    expect(exitCode).not.toBe(0);
    expect(stderr).toContain(`PORT ${port} is inside this container's outgoing port range`);
  });

  it.each([39999, 40100])("lets PORT %i outside the range reach the service", async (port) => {
    const { exitCode, stderr } = await runProbe(port);

    expect(exitCode).not.toBe(0);
    expect(stderr).not.toContain("outgoing port range");
    expect(stderr).toContain("minsky-other");
  });
});

const PUBLISHED = join(import.meta.dir, "smoke-published-image.sh");
const COMMIT = "abc123";
const OPS = { service: "minsky-ops", commit: COMMIT };
const OFF = {
  name: "transcript-check",
  enabled: false,
  mode: "off",
  scheduled: false,
  isRunning: false,
  lastStartedAt: null,
  lastRunAt: null,
  lastErrorAt: null,
  errorCount: 0,
};

// Source the real script with only builtins and jq available. Even a changed
// invocation that bypasses the docker function cannot find Docker on PATH.
function smoke(health: unknown, service = "ops") {
  const jq = Bun.which("jq");
  if (!jq) throw new Error("The published image smoke requires jq");
  const shell = `
    PATH=/nonexistent
    seq() { echo 1; }
    jq() { "$JQ" "$@"; }
    docker() {
      case "$1:$3" in
        run:*) echo "$@" >&2 ;;
        exec:bun) echo "$HEALTH" ;;
      esac
    }
    source "$0"
  `;
  const result = Bun.spawnSync(["bash", "-c", shell, PUBLISHED, service, "image", COMMIT], {
    env: { JQ: jq, HEALTH: JSON.stringify(health) },
    stderr: "pipe",
    timeout: 10_000,
  });
  if (!result.stderr || result.signalCode) throw new Error("Smoke harness did not finish");
  return { status: result.exitCode, runs: result.stderr.toString() };
}

describe("published image smoke", () => {
  it("disables transcript checks and isolates Ops state when starting the image", () => {
    const { status, runs } = smoke({ ...OPS, loops: [OFF] });

    expect(status).toBe(0);
    expect(runs).toContain("--env TRANSCRIPT_CHECK_ENABLED=false");
    expect(runs).toContain("--state-file /tmp/ops/loops.json");
  });

  const at = "2026-01-01T00:00:00Z";
  it.each([
    { enabled: true },
    { mode: "dry-run" },
    { scheduled: true },
    { isRunning: true },
    { lastStartedAt: at },
    { lastRunAt: at },
    { lastErrorAt: at },
    { errorCount: 1 },
  ])("rejects an additional job reporting %j", (change) => {
    const extra = { ...OFF, name: "new-job", ...change };

    expect(smoke({ ...OPS, loops: [OFF, extra] }).status).not.toBe(0);
  });

  it.each(Object.keys(OFF))("rejects a job missing %s", (field) => {
    const incomplete = { ...OFF, [field]: undefined };

    expect(smoke({ ...OPS, loops: [incomplete] }).status).not.toBe(0);
  });

  it.each([undefined, null, [], { job: OFF }, [{}]].map((loops) => ({ loops })))(
    "rejects missing or malformed Ops data %j",
    ({ loops }) => {
      expect(smoke({ ...OPS, loops }).status).not.toBe(0);
    }
  );

  it("accepts Reviewer without jobs", () => {
    expect(smoke({ service: "minsky-reviewer", commit: COMMIT }, "reviewer").status).toBe(0);
  });

  it.each(["ops", "reviewer"])("checks the service and commit for %s", (service) => {
    const health = { service: `minsky-${service}`, commit: COMMIT, loops: [OFF] };

    expect(smoke({ ...health, service: "other" }, service).status).not.toBe(0);
    expect(smoke({ ...health, commit: "wrong" }, service).status).not.toBe(0);
  });
});
