#!/usr/bin/env bun
/**
 * A disposable Postgres server in Docker for local test and smoke scripts (mt#5819).
 *
 * The container is capped, labelled, keeps its data in memory, trusts its own
 * clients only, and publishes to a 127.0.0.1 port that Docker chooses. It is
 * removed by id, and only when it carries this label.
 *
 * Shell scripts use `throwaway-postgres.sh`, which calls this file:
 *   bun scripts/lib/throwaway-postgres.ts start <handle-file> <purpose> <user>  (prints the port)
 *   bun scripts/lib/throwaway-postgres.ts stop <handle-file>
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";

export const IMAGE = "postgres:17";
export const LABEL = "minsky.throwaway-postgres";
/** The live Minsky database. Nothing here may touch it. */
export const LIVE_CONTAINER = "minsky-audit-pg";
export const LIVE_PORT = 55432;
const NAME_PREFIX = "minsky-throwaway-pg-";
const DOCKER_TIMEOUT_MS = 30_000;
const READY_TIMEOUT_MS = 60_000;

export interface DockerResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}
export type Docker = (args: string[]) => DockerResult;

export const docker: Docker = (args) => {
  try {
    const result = Bun.spawnSync(["docker", ...args], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: DOCKER_TIMEOUT_MS,
    });
    return {
      ok: result.success,
      stdout: result.stdout.toString().trim(),
      stderr: result.stderr.toString().trim(),
    };
  } catch (error) {
    return {
      ok: false,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
    };
  }
};

export function throwawayName(purpose: string): string {
  return `${NAME_PREFIX}${purpose}-${randomBytes(4).toString("hex")}`;
}

function must(run: Docker, args: string[], failure: string): string {
  const result = run(args);
  if (!result.ok) throw new Error(`${failure} (${result.stderr || "no error output"})`);
  return result.stdout;
}

/** Fail with the reason before anything is created. There is no native fallback. */
export function preflight(run: Docker = docker): void {
  must(
    run,
    ["version", "--format", "{{.Server.Version}}"],
    "Docker is required and is missing or not running. Start Docker Desktop and retry."
  );
  must(
    run,
    ["image", "inspect", "--format", "{{.Id}}", IMAGE],
    `The image ${IMAGE} is not on this machine. Run \`docker pull ${IMAGE}\` and retry.`
  );
}

export function createArgs(name: string, purpose: string, user: string): string[] {
  return [
    "create",
    "--pull",
    "never",
    "--name",
    name,
    "--label",
    `${LABEL}=${purpose}`,
    "--memory",
    "1g",
    "--cpus",
    "2",
    "--tmpfs",
    "/var/lib/postgresql/data",
    "--env",
    `POSTGRES_USER=${user}`,
    "--env",
    "POSTGRES_HOST_AUTH_METHOD=trust",
    "--publish",
    "127.0.0.1::5432",
    IMAGE,
  ];
}

export function publishedPort(output: string): number {
  const match = output.match(/^127\.0\.0\.1:(\d+)$/m);
  const port = Number(match?.[1]);
  if (!port) throw new Error(`Docker reported no 127.0.0.1 port: ${output}`);
  if (port === LIVE_PORT) throw new Error(`Refusing port ${LIVE_PORT}: the live database uses it`);
  return port;
}

/** True when a Postgres server, not only Docker's port proxy, answers on the published port. */
export async function answersPostgres(port: number): Promise<boolean> {
  const reply = Promise.withResolvers<boolean>();
  const timer = setTimeout(() => reply.resolve(false), 1_000);
  try {
    const socket = await Bun.connect({
      hostname: "127.0.0.1",
      port,
      socket: {
        // SSLRequest: a ready server answers with one byte, "N" or "S".
        open: (s) => void s.write(new Uint8Array([0, 0, 0, 8, 4, 210, 22, 47])),
        data: (_s, bytes) => reply.resolve(bytes[0] === 0x4e || bytes[0] === 0x53),
        close: () => reply.resolve(false),
        error: () => reply.resolve(false),
      },
    });
    const answered = await reply.promise;
    socket.end();
    return answered;
  } catch {
    // intentional-swallow: a refused connection means "not ready yet"; the caller times out loudly
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Remove the named container by its id, if it exists and is one of ours. */
export function removeThrowawayPostgres(name: string, run: Docker = docker): void {
  if (name === LIVE_CONTAINER || !name.startsWith(NAME_PREFIX)) {
    throw new Error(`Refusing to remove ${name}: not a throwaway container name`);
  }
  const found = run([
    "inspect",
    "--type",
    "container",
    "--format",
    `{{.Id}} {{index .Config.Labels "${LABEL}"}}`,
    name,
  ]);
  if (!found.ok) {
    if (/no such (object|container)/i.test(found.stderr)) return;
    throw new Error(`Could not inspect ${name}; remove it by hand (${found.stderr})`);
  }
  const [id, purpose] = found.stdout.split(" ");
  if (!id || !purpose) throw new Error(`Refusing to remove ${name}: it has no ${LABEL} label`);
  must(run, ["rm", "--force", "--volumes", id], `Could not remove container ${id}`);
}

/**
 * Create and start the server, and resolve once it accepts TCP connections.
 *
 * The image first runs a temporary set-up server that listens on its Unix socket
 * only, so both probes below go over TCP.
 */
export async function startThrowawayPostgres(
  name: string,
  purpose: string,
  user: string,
  run: Docker = docker
): Promise<{ id: string; port: number }> {
  preflight(run);
  try {
    const id = must(run, createArgs(name, purpose, user), "Could not create the container");
    must(run, ["start", id], "Could not start the container");
    const port = publishedPort(
      must(run, ["port", id, "5432/tcp"], "Could not read the published port")
    );
    const deadline = performance.now() + READY_TIMEOUT_MS;
    while (performance.now() < deadline) {
      if (
        run(["exec", id, "pg_isready", "--host", "127.0.0.1", "--username", user]).ok &&
        (await answersPostgres(port))
      ) {
        return { id, port };
      }
      await Bun.sleep(200);
    }
    const logs = run(["logs", "--tail", "20", id]);
    throw new Error(`Postgres did not accept TCP connections in time:\n${logs.stderr}`);
  } catch (error) {
    removeThrowawayPostgres(name, run);
    throw error;
  }
}

if (import.meta.main) {
  const [command, handle, purpose, user] = process.argv.slice(2);
  try {
    if (command === "start" && handle && purpose && user) {
      // Fails here, with nothing recorded, so the caller's cleanup has nothing to report.
      preflight();
      const name = throwawayName(purpose);
      // Recorded before Docker is asked for anything, so an interrupt can still find it.
      writeFileSync(handle, name);
      console.log((await startThrowawayPostgres(name, purpose, user)).port);
    } else if (command === "stop" && handle) {
      if (existsSync(handle)) removeThrowawayPostgres(String(readFileSync(handle, "utf8")).trim());
    } else {
      throw new Error("usage: start <handle-file> <purpose> <user> | stop <handle-file>");
    }
  } catch (error) {
    console.error(`throwaway-postgres: ${getLoggableErrorSummary(error)}`);
    process.exit(1);
  }
}
