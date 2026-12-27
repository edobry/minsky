#!/usr/bin/env bun
/**
 * Prints the manifest of one service with a given image, and changes nothing:
 * `bun service.ts --service reviewer --image ghcr.io/edobry/minsky-reviewer:main-...`
 *
 * With `--trial` it prints what must succeed first instead: the Job of `trial.ts` and its
 * network rules. With `--migrate` it prints what must succeed after that: the Job of
 * `migration-job.ts`. A tool that applies manifests from Git applies the three in that order.
 * The database is not in them, so nothing that applies them can touch the database's objects.
 */
import { parseArgs } from "node:util";
import { migration } from "./migration";
import { migrationStep } from "./migration-job";
import { trial } from "./trial";

export type ServiceName = "reviewer" | "ops";
export const NAMESPACE = "local-minsky";

export interface EnvVar {
  name: string;
  value?: string;
  valueFrom?: unknown;
}
export interface Container {
  name: string;
  image: string;
  imagePullPolicy?: string;
  command: string[];
  env: EnvVar[];
  volumeMounts?: { name: string; mountPath: string }[];
  [key: string]: unknown;
}
export interface PodSpec {
  initContainers?: Container[];
  containers: Container[];
  volumes?: { name: string; [key: string]: unknown }[];
  terminationGracePeriodSeconds?: number;
  [key: string]: unknown;
}
export interface Deployment {
  kind: string;
  metadata: {
    name: string;
    generation?: number;
    annotations?: Record<string, string>;
    [key: string]: unknown;
  };
  status?: { observedGeneration?: number; updatedReplicas?: number; readyReplicas?: number };
  spec: {
    replicas?: number;
    selector: { matchLabels: Record<string, string> };
    template: { spec: PodSpec; [key: string]: unknown };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export function serviceName(value: string | undefined): ServiceName {
  if (value === "reviewer" || value === "ops") return value;
  throw new Error("--service must be reviewer or ops");
}

export function renderService(service: ServiceName, image: string): Deployment {
  const images = { db: "unused-db:0", reviewer: "unused-reviewer:0", ops: "unused-ops:0" };
  const options = Object.entries({ ...images, [service]: image });
  const { items } = migration([
    ...["--profile", NAMESPACE, "--namespace", NAMESPACE, "--mode", "prepare"],
    ...options.flatMap(([role, name]) => [`--${role}-image`, name]),
  ]);
  const found = (items as Deployment[]).find(
    ({ kind, metadata }) => kind === "Deployment" && metadata.name === service
  );
  if (!found) throw new Error(`The chart has no Deployment ${service}`);
  // The chart prepares every service switched off and with images that are already there.
  // Without a number a new service starts once, and one that was switched off by hand stays off.
  delete found.spec.replicas;
  const { initContainers = [], containers } = found.spec.template.spec;
  for (const container of [...initContainers, ...containers])
    container.imagePullPolicy = "IfNotPresent";
  return found;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      ...{ service: { type: "string" }, image: { type: "string", default: "" } },
      trial: { type: "boolean", default: false },
      migrate: { type: "boolean", default: false },
    },
  });
  const service = serviceName(values.service);
  const manifest = renderService(service, values.image);
  if (values.trial && values.migrate) throw new Error("--trial and --migrate are two steps");
  const step = values.trial ? trial : values.migrate ? migrationStep : undefined;
  const printed = step ? step(service, manifest) : manifest;
  await Bun.write(Bun.stdout, `${JSON.stringify(printed, null, 2)}\n`);
}
