/** Reads a Harbor-format task folder. Every suite-specific choice lives in suite-profile.ts. */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** The most one ConfigMap can hold, so a tests/ or solution/ folder above it cannot be shipped. */
export const CONFIG_MAP_LIMIT_BYTES = 1024 * 1024;

export type NetworkMode = "public" | "no-network" | "allowlist";

export type TaskImage = { kind: "named"; name: string } | { kind: "build"; dockerfile: string };

export interface TaskFile {
  /** Path relative to the folder it came from, with forward slashes. */
  path: string;
  bytes: Uint8Array;
}

export interface Task {
  cpus: number;
  memoryMiB: number;
  storageMiB?: number;
  agentTimeoutSec: number;
  verifierTimeoutSec: number;
  image: TaskImage;
  /** Resolved the way Harbor resolves it: verifier, then environment, then public. */
  graderNetwork: NetworkMode;
  tests: TaskFile[];
  solution: TaskFile[];
}

type Table = Record<string, unknown>;

function table(value: unknown): Table {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Table)
    : {};
}

function positive(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`task.toml: ${name} must be a positive number`);
  }
  return value;
}

/** Harbor's size strings: a number followed by G, M or K, in binary units. */
function sizeMiB(value: unknown, name: string): number {
  const match = typeof value === "string" ? /^\s*([0-9.]+)\s*([GMK])\s*$/i.exec(value) : null;
  if (!match) throw new Error(`task.toml: ${name} must look like '8G' or '512M'`);
  const factor = { G: 1024, M: 1, K: 1 / 1024 }[(match[2] ?? "").toUpperCase() as "G" | "M" | "K"];
  return positive(Math.floor(Number(match[1]) * factor), name);
}

/** `<field>_mb` is current; `<field>` is Harbor's deprecated spelling, which both suites still use. */
function megabytes(environment: Table, field: "memory" | "storage"): number | undefined {
  const current = environment[`${field}_mb`];
  if (current !== undefined) return positive(current, `environment.${field}_mb`);
  const legacy = environment[field];
  return legacy === undefined ? undefined : sizeMiB(legacy, `environment.${field}`);
}

function networkMode(value: unknown): NetworkMode | undefined {
  if (value === undefined) return undefined;
  if (value === "public" || value === "no-network" || value === "allowlist") return value;
  throw new Error(`task.toml: unknown network_mode ${String(value)}`);
}

/** `allow_internet` is Harbor's older switch; an explicit network_mode beside it wins. */
function environmentNetwork(environment: Table): NetworkMode | undefined {
  const explicit = networkMode(environment["network_mode"]);
  if (explicit) return explicit;
  if (environment["allow_internet"] === false) return "no-network";
  if (environment["allow_internet"] === true) return "public";
  return undefined;
}

export function readFolder(folder: string): TaskFile[] {
  if (!existsSync(folder)) return [];
  const files: TaskFile[] = [];
  let total = 0;
  const walk = (relative: string) => {
    for (const name of readdirSync(join(folder, relative)).sort()) {
      const path = relative ? `${relative}/${name}` : name;
      const stats = statSync(join(folder, path));
      if (stats.isDirectory()) {
        walk(path);
      } else {
        total += stats.size;
        // Stop reading once over: the sizes still add up, for the message below.
        if (total <= CONFIG_MAP_LIMIT_BYTES) {
          files.push({ path, bytes: readFileSync(join(folder, path)) });
        }
      }
    }
  };
  walk("");
  if (total > CONFIG_MAP_LIMIT_BYTES) {
    throw new Error(
      `${folder} is ${total} bytes, over the ConfigMap limit of ${CONFIG_MAP_LIMIT_BYTES}`
    );
  }
  return files;
}

export function readTask(dir: string): Task {
  const config = table(Bun.TOML.parse(readFileSync(join(dir, "task.toml"), "utf8")));
  const environment = table(config["environment"]);
  const agent = table(config["agent"]);
  const verifier = table(config["verifier"]);

  const memoryMiB = megabytes(environment, "memory");
  if (memoryMiB === undefined) throw new Error("task.toml: environment memory is not set");

  const named = environment["docker_image"];
  const dockerfile = join(dir, "environment", "Dockerfile");
  let image: TaskImage;
  if (typeof named === "string" && named !== "") {
    image = { kind: "named", name: named };
  } else if (existsSync(dockerfile)) {
    image = { kind: "build", dockerfile };
  } else {
    throw new Error(`${dir}: no docker_image and no environment/Dockerfile`);
  }

  const tests = readFolder(join(dir, "tests"));
  if (!tests.some((file) => file.path === "test.sh")) {
    throw new Error(`${dir}: tests/test.sh is missing`);
  }

  return {
    cpus: positive(environment["cpus"], "environment.cpus"),
    memoryMiB,
    storageMiB: megabytes(environment, "storage"),
    agentTimeoutSec: positive(agent["timeout_sec"], "agent.timeout_sec"),
    verifierTimeoutSec: positive(verifier["timeout_sec"], "verifier.timeout_sec"),
    image,
    graderNetwork:
      networkMode(verifier["network_mode"]) ??
      environmentNetwork(table(verifier["environment"])) ??
      environmentNetwork(environment) ??
      "public",
    tests,
    solution: readFolder(join(dir, "solution")),
  };
}
