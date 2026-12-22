#!/usr/bin/env bun
/**
 * Live check of the local copy's database step (mt#5827), against a throwaway
 * Postgres container only: dump, encrypt to a key made for this run, decrypt,
 * restore and read the rows back. Then a failing dump must leave no file.
 *
 *   bun scripts/verify-local-copy-database.ts
 *
 * Skips when Docker or gpg is missing.
 */
import { existsSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { dumpDatabase } from "./lib/local-copy-database";
import { removeTree } from "./lib/local-copy-fs";
import {
  docker,
  newHandle,
  preflight,
  removeThrowawayPostgres,
  startThrowawayPostgres,
} from "./lib/throwaway-postgres";

const USER = "verify";
const RECIPIENT = "local-copy-verify@example.invalid";

function inContainer(id: string, args: string[]): string {
  const result = docker(["exec", id, ...args]);
  if (!result.ok) throw new Error(`${args[0]} failed: ${result.stderr}`);
  return result.stdout;
}

function main(home: string): Promise<void> {
  const gpg = (args: string[]): void => {
    const result = Bun.spawnSync(["gpg", "--batch", ...args], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
    if (!result.success) throw new Error(`gpg failed: ${result.stderr.toString()}`);
  };
  const handle = newHandle("local-copy");
  return (async () => {
    const { id } = await startThrowawayPostgres(handle, "local-copy", USER);
    try {
      const psql = (database: string, sql: string): string =>
        inContainer(id, [
          "psql",
          "-U",
          USER,
          "-d",
          database,
          "-tA",
          "-v",
          "ON_ERROR_STOP=1",
          "-c",
          sql,
        ]);
      psql(USER, "create table kept(n int); insert into kept select generate_series(1,1000)");

      const publicKey = join(home, "recipient.asc");
      gpg(["--passphrase", "", "--quick-generate-key", RECIPIENT, "rsa3072", "encr", "never"]);
      gpg(["--armor", "--output", publicKey, "--export", RECIPIENT]);
      const encrypted = join(home, "dump.pgc.gpg");
      const target = {
        container: handle.name,
        user: USER,
        database: USER,
        recipientFile: publicKey,
      };
      await dumpDatabase(target, encrypted);

      const plain = join(home, "dump.pgc");
      gpg(["--output", plain, "--decrypt", encrypted]);
      psql(USER, "create database restored");
      const copied = docker(["cp", plain, `${id}:/tmp/dump.pgc`]);
      if (!copied.ok) {
        throw new Error(`docker cp failed: ${copied.stderr}`);
      }
      inContainer(id, ["pg_restore", "-U", USER, "-d", "restored", "/tmp/dump.pgc"]);
      const rows = psql("restored", "select count(*), sum(n) from kept");
      if (rows !== "1000|500500") throw new Error(`restored rows differ: ${rows}`);
      console.log(`PASS: dumped, encrypted, decrypted and restored; count|sum = ${rows}`);

      const missing = join(home, "missing.pgc.gpg");
      const failed = await dumpDatabase({ ...target, database: "absent" }, missing).then(
        () => false,
        () => true
      );
      if (!failed || existsSync(missing)) throw new Error("a failed dump left a result behind");
      console.log("PASS: a failed dump is reported and leaves no file");
    } finally {
      removeThrowawayPostgres(handle);
    }
  })();
}

try {
  preflight();
  if (!Bun.which("gpg")) throw new Error("gpg is not installed");
} catch (error) {
  console.log(`SKIP: ${getLoggableErrorSummary(error)}`);
  process.exit(0);
}

// gpg's agent socket needs a short path, and the key must not touch the real keyring.
const scratch = mkdtempSync("/tmp/lcv-");
process.env.GNUPGHOME = scratch;
try {
  await main(scratch);
} catch (error) {
  console.error(`FAIL: ${getLoggableErrorSummary(error)}`);
  process.exitCode = 1;
} finally {
  Bun.spawnSync(["gpgconf", "--kill", "gpg-agent"], { timeout: 10_000 });
  removeTree(scratch);
}
