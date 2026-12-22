import { mkdtempSync, rmSync } from "node:fs";

// bun run test:ops requires PostgreSQL server tools on PATH, run as a non-root user.
export function startPrivatePostgres() {
  const home = mkdtempSync("/tmp/minsky-ops-");
  const data = `${home}/db`;
  const url = "postgresql:///postgres";
  const env = {
    HOME: home,
    MINSKY_LOG_MODE: "STRUCTURED",
    MINSKY_LOG_LEVEL: "info",
    NODE_ENV: "test",
    PATH: process.env.PATH ?? "",
    LANG: "C",
    PGHOST: home,
    PGPORT: "56439",
    PGUSER: "postgres",
    MINSKY_PERSISTENCE_BACKEND: "postgres",
    MINSKY_POSTGRES_URL: url,
    DATABASE_URL: url,
    MINSKY_PERSISTENCE_POSTGRES_URL: url,
  };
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
    rmSync(home, { recursive: true, force: true });
  }
  try {
    run("initdb", "-D", data, "-A", "trust", "-U", env.PGUSER, "--encoding=UTF8", "--no-sync");
    run(
      "pg_ctl",
      "-D",
      data,
      "-l",
      `${home}/log`,
      "-o",
      `-h '' -k ${home} -p ${env.PGPORT}`,
      "-w",
      "-t",
      "8",
      "start"
    );
    return { env, stop };
  } catch (error) {
    stop();
    throw error;
  }
}
