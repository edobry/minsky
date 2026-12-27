/* eslint-disable custom/no-real-fs-in-tests -- the subject is what a separate process writes to its real error output; a per-test mkdtemp keeps the rule's fixed-path race from applying. */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UNMERGED_MIGRATION_CHECK_OVERRIDE_ENV } from "./unmerged-migration-guard";

let root: string;
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A one-shot command that connects with one migration pending and the override set. */
async function startUp(
  logLevel?: string
): Promise<{ stdout: string; stderr: string; code: number }> {
  root = mkdtempSync(join(tmpdir(), "guard-output-"));
  const folder = join(root, "migrations");
  mkdirSync(join(folder, "meta"), { recursive: true });
  writeFileSync(join(folder, "0000_one.sql"), "select 1;\n");
  writeFileSync(
    join(folder, "meta/_journal.json"),
    JSON.stringify({ entries: [{ idx: 0, tag: "0000_one", when: 1, breakpoints: true }] })
  );
  const logger = Bun.resolveSync("@minsky/shared/logger", import.meta.dir);
  const guard = join(import.meta.dir, "unmerged-migration-guard.ts");
  const script = join(root, "command.ts");
  writeFileSync(
    script,
    `
import { setProcessRole } from ${JSON.stringify(logger)};
import { MINSKY_MIGRATIONS, refuseUnmergedMigrationsAtStart } from ${JSON.stringify(guard)};
setProcessRole("one-shot-command");
const sql = {
  options: { host: ["db.invalid"], port: [5432], database: "live" },
  unsafe: async (query) =>
    query.includes("cluster_name") ? [{ name: "main" }] : [{ exists: false }],
};
await refuseUnmergedMigrationsAtStart(sql, ${JSON.stringify(folder)}, MINSKY_MIGRATIONS);
`
  );
  const env: Record<string, string | undefined> = { ...process.env };
  env[UNMERGED_MIGRATION_CHECK_OVERRIDE_ENV] = "1";
  delete env.MINSKY_LOG_MODE;
  delete env.ENABLE_AGENT_LOGS;
  delete env.LOGLEVEL;
  if (logLevel) env.LOGLEVEL = logLevel;
  const child = Bun.spawn([process.execPath, script], {
    cwd: root,
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

describe("the override's audit line", () => {
  test.each([undefined, "error"])("reaches the error output (LOGLEVEL %p)", async (level) => {
    const { stdout, stderr, code } = await startUp(level);

    expect(code).toBe(0);
    expect(stderr).toContain("override active");
    expect(stderr).toContain("db.invalid:5432/live");
    expect(stdout).toBe("");
  });
});
