import { THROWAWAY_CLUSTER_NAME } from "@minsky/domain/persistence/live-database";

/**
 * The installed PostgreSQL server tools, for the Linux CI runners only.
 *
 * Local servers on macOS run in Docker (`throwaway-postgres.ts`, mt#5819). This
 * throws on any other platform, so it cannot become a local fallback.
 */
export function startCiNativePostgres(
  home: string,
  env: Record<string, string>,
  platform: string = process.platform
): { stop: () => void } {
  if (platform !== "linux") {
    throw new Error(`Native PostgreSQL servers are for Linux CI only, not ${platform}`);
  }
  const data = `${home}/db`;
  function run(...cmd: string[]) {
    const result = Bun.spawnSync(cmd, { env, stderr: "pipe", timeout: 12_000 });
    if (!result.success) {
      throw new Error(`${cmd[0]} failed: ${result.stderr.toString()} ${result.stdout.toString()}`);
    }
  }
  function stop() {
    if (Bun.file(`${data}/postmaster.pid`).size) {
      run("pg_ctl", "-D", data, "-m", "immediate", "-w", "-t", "8", "stop");
    }
  }
  try {
    run(
      "initdb",
      "-D",
      data,
      "-A",
      "trust",
      "-U",
      env.PGUSER ?? "",
      "--encoding=UTF8",
      "--no-sync"
    );
    run(
      "pg_ctl",
      "-D",
      data,
      "-l",
      `${home}/log`,
      "-o",
      `-h '' -k ${home} -p ${env.PGPORT} -c cluster_name=${THROWAWAY_CLUSTER_NAME}`,
      "-w",
      "-t",
      "8",
      "start"
    );
    return { stop };
  } catch (error) {
    stop();
    throw error;
  }
}
