import { expect, test } from "bun:test";
import { podProbes } from "./pod-probes";

const IP = "192.0.2.123";
const PORT = 48767;
const LIVE = "/minsky-ops/live";
const READY = "/minsky-ops/ready";
const HOST = "127.0.0.1";
const schedule = [
  { name: "package-lifecycle", mode: "dry-run", intervalMs: 900_000 },
  { name: "table-writes", mode: "live" },
] as const;
const env = {
  OPS_EXCLUSIVE_STATE: "true",
  OPS_PROBE_POD_IP: IP,
  OPS_PROBE_SCHEDULE: JSON.stringify(schedule),
  OPS_DISABLE_STALENESS_EXIT: "1",
  PACKAGE_LIFECYCLE_ENABLED: "true",
  PACKAGE_LIFECYCLE_EXECUTE: "false",
  TABLE_WRITES_ENABLED: "true",
  TABLE_WRITES_EXECUTE: "true",
};
const lifecycle = { ...schedule[0], enabled: true, scheduled: true };
const writes = { ...schedule[1], intervalMs: 86_400_000, enabled: true, scheduled: true };
const extra = { ...writes, name: "toil-miner" };
const request = (path: string, method = "GET") =>
  new Request(`http://${IP}:${PORT}${path}`, { method });

test("the pod endpoint checks the exact enabled schedule without making drift a restart", () => {
  // The previous chart exec tested these failures against the JSON in a separate Bun process.
  type Job = Omit<typeof writes, "name" | "mode"> & { name: string; mode: "dry-run" | "live" };
  let jobs: Job[] | undefined = [writes, lifecycle, { ...extra, enabled: false, scheduled: false }];
  const probes = podProbes(env, () => jobs);
  if (!probes) throw new Error("missing pod probes");
  expect(probes.hostname).toBe(IP);
  expect(probes.fetch(request(READY)).status).toBe(200);
  expect(probes.fetch(request(LIVE)).status).toBe(200);
  const bad: Job[][] = [
    [],
    [lifecycle],
    [writes],
    [lifecycle, lifecycle],
    [lifecycle, { ...writes, mode: "dry-run" }],
    [{ ...lifecycle, mode: "live" }, writes],
    [{ ...lifecycle, intervalMs: 60_000 }, writes],
    [lifecycle, { ...writes, scheduled: false }],
    [lifecycle, writes, extra],
  ];
  for (const broken of bad) {
    jobs = broken;
    expect(probes.fetch(request(READY)).status).toBe(503);
    expect(probes.fetch(request(LIVE)).status).toBe(200);
  }
  jobs = undefined;
  expect(probes.fetch(request(READY)).status).toBe(503);
  expect(probes.fetch(request(LIVE)).status).toBe(503);
});

test("pod probes require a dedicated address and a valid independent contract", () => {
  const read = () => [writes, lifecycle];
  expect(podProbes({}, read)).toBeUndefined();
  for (const bad of ["", "0.0.0.0", "::", HOST, "::1", "example.org"]) {
    expect(() => podProbes({ ...env, OPS_PROBE_POD_IP: bad }, read)).toThrow();
  }
  expect(() => podProbes({ ...env, OPS_EXCLUSIVE_STATE: "false" }, read)).toThrow();
  expect(() => podProbes({ ...env, OPS_PROBE_POD_IP: undefined }, read)).toThrow();
  for (const bad of [
    undefined,
    "false",
    "[]",
    "{}",
    "[",
    JSON.stringify([schedule[0], schedule[0]]),
  ]) {
    expect(() => podProbes({ ...env, OPS_PROBE_SCHEDULE: bad }, read)).toThrow();
  }
});
