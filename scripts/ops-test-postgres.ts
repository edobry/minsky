/**
 * A private Postgres for `bun run test:ops`.
 *
 * macOS: a disposable Docker container. Linux CI runners: the installed server
 * tools. There is no fallback from one to the other, and no skip.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { startCiNativePostgres } from "./lib/ci-native-postgres";
import {
  IMAGE,
  preflight,
  removeThrowawayPostgres,
  newHandle,
  startThrowawayPostgres,
} from "./lib/throwaway-postgres";

const SIGNALS = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;

function fixtureEnv(home: string, url: string, host: string, port: string) {
  return {
    HOME: home,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    MINSKY_LOG_MODE: "STRUCTURED",
    MINSKY_LOG_LEVEL: "info",
    NODE_ENV: "test",
    PATH: process.env.PATH ?? "",
    LANG: "C",
    PGHOST: host,
    PGPORT: port,
    PGUSER: "postgres",
    MINSKY_PERSISTENCE_BACKEND: "postgres",
    MINSKY_POSTGRES_URL: url,
    DATABASE_URL: url,
    MINSKY_PERSISTENCE_POSTGRES_URL: url,
  };
}

/**
 * Stops on a signal and exits with the signal's code. A failed removal leaves a
 * running container, so it is printed before the exit.
 */
export function stopAndExit(
  stop: () => void,
  code: number,
  exit: (code: number) => void = process.exit,
  report: (message: string) => void = (message) => process.stderr.write(message)
): void {
  try {
    stop();
  } catch (error) {
    report(`[test:ops] Cleanup failed: ${getLoggableErrorSummary(error)}\n`);
  } finally {
    exit(code);
  }
}

/** Resolves once the server accepts connections. */
export async function startPrivatePostgres() {
  const platform = process.platform;
  if (platform === "darwin") preflight(); // before anything exists that would need removing
  const home = mkdtempSync("/tmp/minsky-ops-");
  const removeHome = () => rmSync(home, { recursive: true, force: true, maxRetries: 5 });

  if (platform !== "darwin") {
    process.stderr.write(`[test:ops] Postgres: installed server tools (${platform})\n`);
    const env = fixtureEnv(home, "postgresql:///postgres", home, "56439");
    try {
      const server = startCiNativePostgres(home, env, platform);
      return {
        env,
        stop: () => {
          server.stop();
          removeHome();
        },
      };
    } catch (error) {
      removeHome();
      throw error;
    }
  }

  process.stderr.write(`[test:ops] Postgres: disposable Docker container (${IMAGE})\n`);
  const handle = newHandle("test-ops");
  const listeners = new Map<string, () => void>();
  function stop() {
    removeThrowawayPostgres(handle);
    removeHome();
    for (const [signal, listener] of listeners) process.off(signal, listener);
  }
  // An interrupted `bun test` runs no afterAll.
  for (const [signal, code] of Object.entries(SIGNALS)) {
    const listener = () => stopAndExit(stop, code);
    listeners.set(signal, listener);
    process.on(signal, listener);
  }
  try {
    const { port } = await startThrowawayPostgres(handle, "test-ops", "postgres");
    const url = `postgresql://postgres@127.0.0.1:${port}/postgres`;
    return { env: fixtureEnv(home, url, "127.0.0.1", String(port)), stop };
  } catch (error) {
    // The helper has already tried to remove the container and reported any failure.
    removeHome();
    for (const [signal, listener] of listeners) process.off(signal, listener);
    throw error;
  }
}
