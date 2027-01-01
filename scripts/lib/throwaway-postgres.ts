#!/usr/bin/env bun
/**
 * A disposable Postgres server in Docker for local test and smoke scripts (mt#5819).
 *
 * The container is capped, labelled, keeps its data in memory, trusts its own
 * clients only, and publishes to a 127.0.0.1 port that Docker chooses. It is
 * removed by id, and only when it carries this label. Its server is marked as a
 * throwaway, so it accepts migrations that are not merged yet.
 *
 * Shell scripts use `throwaway-postgres.sh`, which calls this file:
 *   bun scripts/lib/throwaway-postgres.ts start <handle-file> <purpose> <user>  (prints the port)
 *   bun scripts/lib/throwaway-postgres.ts stop <handle-file>
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { THROWAWAY_SERVER_ARGS } from "@minsky/domain/persistence/live-database";

export const IMAGE = "postgres:17";
export const LABEL = "minsky.throwaway-postgres";
export const OWNER_LABEL = "minsky.throwaway-postgres.owner";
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
export type Docker = (args: string[], password?: string) => DockerResult;

export const docker: Docker = (args, password) => {
  try {
    const result = Bun.spawnSync(["docker", ...args], {
      // Docker resolves the name from its own environment. Keep values off the command line.
      ...(password !== undefined && args[0] === "create"
        ? { env: { ...process.env, POSTGRES_PASSWORD: password } }
        : {}),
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

/** What one run records about its container, so that it removes that one and no other. */
export interface Handle {
  name: string;
  /** Also written on the container. A same-named container from elsewhere lacks it. */
  owner: string;
}

export function newHandle(purpose: string): Handle {
  return {
    name: `${NAME_PREFIX}${purpose}-${randomBytes(4).toString("hex")}`,
    owner: randomBytes(16).toString("hex"),
  };
}

function must(run: Docker, args: string[], failure: string): string {
  const result = run(args);
  if (!result.ok) throw new Error(`${failure} (${result.stderr || "no error output"})`);
  return result.stdout;
}

export interface ServerOptions {
  /** One disposable credential. Omit for the original trusted test profile. */
  password?: string;
  /** Minsky's own migrations need an image that ships pgvector; the default does not. */
  image?: string;
  /** False leaves the throwaway mark off: a stand-in for a live database, to test that rule. */
  marked?: boolean;
}

/** Fail with the reason before anything is created. There is no native fallback. */
export function preflight(run: Docker = docker, image: string = IMAGE): void {
  must(
    run,
    ["version", "--format", "{{.Server.Version}}"],
    "Docker is required and is missing or not running. Start Docker Desktop and retry."
  );
  must(
    run,
    ["image", "inspect", "--format", "{{.Id}}", image],
    `The image ${image} is not on this machine. Run \`docker pull ${image}\` and retry.`
  );
}

export function createArgs(
  handle: Handle,
  purpose: string,
  user: string,
  { image = IMAGE, marked = true, password }: ServerOptions = {}
): string[] {
  if (password === "") throw new Error("Refusing an empty disposable database password");
  const authenticated = password !== undefined;
  return [
    "create",
    "--pull",
    "never",
    "--name",
    handle.name,
    "--label",
    `${LABEL}=${purpose}`,
    "--label",
    `${OWNER_LABEL}=${handle.owner}`,
    "--memory",
    "1g",
    "--cpus",
    "2",
    ...(authenticated ? ["--memory-swap", "1g", "--log-driver", "none"] : []),
    "--tmpfs",
    authenticated ? "/var/lib/postgresql/data:size=512m" : "/var/lib/postgresql/data",
    "--env",
    `POSTGRES_USER=${user}`,
    "--env",
    ...(authenticated
      ? ["POSTGRES_HOST_AUTH_METHOD=scram-sha-256", "--env", "POSTGRES_PASSWORD"]
      : ["POSTGRES_HOST_AUTH_METHOD=trust"]),
    "--publish",
    "127.0.0.1::5432",
    image,
    ...(marked ? THROWAWAY_SERVER_ARGS : []),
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

/** Remove this run's container by its id, if it exists. Any other container is refused. */
export function removeThrowawayPostgres(handle: Handle, run: Docker = docker): void {
  const { name, owner } = handle;
  if (name === LIVE_CONTAINER || !name.startsWith(NAME_PREFIX)) {
    throw new Error(`Refusing to remove ${name}: not a throwaway container name`);
  }
  const found = run([
    "inspect",
    "--type",
    "container",
    "--format",
    `{{.Id}} {{index .Config.Labels "${OWNER_LABEL}"}}`,
    name,
  ]);
  if (!found.ok) {
    if (/no such (object|container)/i.test(found.stderr)) return;
    throw new Error(`Could not inspect ${name}; remove it by hand (${found.stderr})`);
  }
  const [id, label] = found.stdout.split(" ");
  if (!id || !owner || label !== owner) {
    throw new Error(`Refusing to remove ${name}: this run did not create it`);
  }
  must(run, ["rm", "--force", "--volumes", id], `Could not remove container ${id}`);
}

/**
 * Create and start the server, and resolve once it accepts TCP connections.
 *
 * The image first runs a temporary set-up server that listens on its Unix socket
 * only, so both probes below go over TCP.
 */
export async function startThrowawayPostgres(
  handle: Handle,
  purpose: string,
  user: string,
  run: Docker = docker,
  options: ServerOptions = {}
): Promise<{ id: string; port: number }> {
  preflight(run, options.image);
  try {
    const id = must(
      (args) => run(args, options.password),
      createArgs(handle, purpose, user, options),
      "Could not create the container"
    );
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
    try {
      removeThrowawayPostgres(handle, run);
    } catch (cleanupError) {
      // The start-up failure is the one to report; the cleanup failure names the container.
      console.error(`throwaway-postgres: ${getLoggableErrorSummary(cleanupError)}`);
    }
    throw error;
  }
}

if (import.meta.main) {
  const [command, file, purpose, user] = process.argv.slice(2);
  try {
    if (command === "start" && file && purpose && user) {
      // Fails here, with nothing recorded, so the caller's cleanup has nothing to report.
      preflight();
      const created = newHandle(purpose);
      // Recorded before Docker is asked for anything, so an interrupt can still find it.
      writeFileSync(file, JSON.stringify(created));
      console.log((await startThrowawayPostgres(created, purpose, user)).port);
    } else if (command === "stop" && file) {
      if (existsSync(file)) removeThrowawayPostgres(JSON.parse(String(readFileSync(file, "utf8"))));
    } else {
      throw new Error("usage: start <handle-file> <purpose> <user> | stop <handle-file>");
    }
  } catch (error) {
    console.error(`throwaway-postgres: ${getLoggableErrorSummary(error)}`);
    process.exit(1);
  }
}
