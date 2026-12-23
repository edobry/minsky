#!/usr/bin/env bun
import { ApiObject, App, Chart } from "cdk8s";
import { workload } from "./chart";
import { addHandoffPolicies, REVIEWER_HOSTS } from "./egress";
import { HANDOFF_TARGET, localName, validImage } from "./inputs";

const options = [
  "--mode",
  "--profile",
  "--namespace",
  "--egress",
  "--db-host",
  "--db-port",
  "--db-tls",
  "--ops-image",
  "--reviewer-image",
];
function invalid(): never {
  throw new Error("Invalid handoff configuration");
}

function validDatabase(host: string) {
  const labels = host.split(".");
  return (
    host.length <= 253 &&
    labels.length > 1 &&
    labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
    /^[a-z]{2,63}$/.test(labels.at(-1) ?? "") &&
    !/(?:^|\.)(?:local|localhost|internal|arpa)$/.test(host) &&
    !REVIEWER_HOSTS.some((name) => name === host)
  );
}

export function handoff(args: readonly string[]) {
  if (args.length !== options.length * 2) invalid();
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    if (!options.includes(key) || values.has(key) || !args[i + 1]) invalid();
    values.set(key, args[i + 1]);
  }
  const get = (key: string) => values.get(key) ?? invalid();
  const host = get("--db-host");
  const port = Number(get("--db-port"));
  const ops = get("--ops-image");
  const reviewer = get("--reviewer-image");
  if (
    get("--mode") !== "inactive" ||
    get("--egress") !== "cilium" ||
    get("--db-tls") !== "verify-full" ||
    get("--profile") !== HANDOFF_TARGET ||
    get("--namespace") !== HANDOFF_TARGET ||
    !validDatabase(host) ||
    !Number.isInteger(port) ||
    port < 1024 ||
    port > 65535 ||
    String(port) !== get("--db-port") ||
    !validImage(ops) ||
    !validImage(reviewer) ||
    localName(ops) === localName(reviewer)
  )
    invalid();
  const app = new App();
  const scope = new Chart(app, "scope");
  new ApiObject(scope, "namespace", {
    apiVersion: "v1",
    kind: "Namespace",
    metadata: { name: HANDOFF_TARGET, labels: { "minsky.dev/profile": HANDOFF_TARGET } },
  });
  const chart = new Chart(app, "handoff", { namespace: HANDOFF_TARGET });
  addHandoffPolicies(chart, host, port);
  new ApiObject(chart, "handoff", {
    apiVersion: "v1",
    kind: "ServiceAccount",
    metadata: { name: "handoff" },
    automountServiceAccountToken: false,
  });
  workload(chart, "reviewer", reviewer, { host, port });
  workload(chart, "ops", ops, { host, port });
  return { apiVersion: "v1", kind: "List", items: [...scope.toJson(), ...chart.toJson()] };
}

if (import.meta.main)
  await Bun.write(Bun.stdout, `${JSON.stringify(handoff(Bun.argv.slice(2)), null, 2)}\n`);
