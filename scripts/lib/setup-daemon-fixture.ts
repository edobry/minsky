/**
 * What `verify-setup-daemon-ensure.ts` and `verify-setup-local-http.ts` need to run Minsky's setup
 * for real: setup starts a daemon and accepts it only when it can serve a database. This gives that
 * daemon a throwaway Postgres in Docker and nothing of this machine's configuration (mt#5971).
 */
import { spawn } from "child_process";
import { readDiscoveryRecord } from "../../src/mcp/daemon/local-daemon";
import type { DaemonProcessDeps } from "../../src/mcp/setup/local-http-apply";
import { createIsolatedServices } from "../../src/utils/test-utils/isolated-services";
import {
  docker,
  IMAGE,
  newHandle,
  removeThrowawayPostgres,
  startThrowawayPostgres,
  type Docker,
} from "./throwaway-postgres";

/** Minsky accepts no database without pgvector. Same limits, labels and clean-up as the plain image. */
const pgvectorDocker: Docker = (args) =>
  docker(args.map((arg) => (arg === IMAGE ? "pgvector/pgvector:pg17" : arg)));

export async function startDetachedOnThrowawayDatabase(purpose: string) {
  const handle = newHandle(purpose);
  const services = createIsolatedServices();
  const remove = (): void => {
    services.removeFolder();
    removeThrowawayPostgres(handle);
  };
  try {
    const { id, port } = await startThrowawayPostgres(handle, purpose, "postgres", pgvectorDocker);
    const createExtension = ["psql", "--username=postgres", "--command=CREATE EXTENSION vector"];
    const created = docker(["exec", id, ...createExtension]);
    if (!created.ok) throw new Error(`Could not add pgvector: ${created.stderr}`);
    const database = {
      MINSKY_PERSISTENCE_BACKEND: "postgres",
      MINSKY_PERSISTENCE_POSTGRES_URL: `postgresql://postgres@127.0.0.1:${port}/postgres`,
    };
    const { cwd, env } = services.place(database);
    /** Setup's own way to start and find its daemon, moved into the private folder. */
    const deps: DaemonProcessDeps = {
      spawnDetached: ([command, ...args]) => {
        if (command === undefined) throw new Error("empty daemon spawn command");
        spawn(command, args, { cwd, env, detached: true, stdio: "ignore" }).unref();
      },
      readRecord: () => readDiscoveryRecord({ env }),
    };
    return { services, database, env, deps, remove };
  } catch (error) {
    remove();
    throw error;
  }
}
