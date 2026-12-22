/**
 * The optional database step (mt#5827): `pg_dump` inside a named container,
 * piped straight into gpg. Plain text never reaches the disk, and only a public
 * key is needed here.
 */
import { statSync } from "node:fs";
import { safeTruncate } from "@minsky/shared/safe-truncate";
import { removeTree } from "./local-copy-fs";

const DUMP_TIMEOUT_MS = 20 * 60_000;

export interface DatabaseTarget {
  container: string;
  user: string;
  database: string;
  /** An exported gpg public key. The private half must not be kept beside the copies. */
  recipientFile: string;
}

export async function dumpDatabase(target: DatabaseTarget, outFile: string): Promise<void> {
  const dump = Bun.spawn(
    [
      "docker",
      "exec",
      "-e",
      "PGOPTIONS=-c default_transaction_read_only=on",
      target.container,
      "pg_dump",
      "--format=custom",
      `--username=${target.user}`,
      `--dbname=${target.database}`,
    ],
    { stdout: "pipe", stderr: "pipe", timeout: DUMP_TIMEOUT_MS }
  );
  const encrypt = Bun.spawn(
    [
      "gpg",
      "--batch",
      "--trust-model",
      "always",
      "--recipient-file",
      target.recipientFile,
      "--output",
      outFile,
      "--encrypt",
    ],
    { stdin: dump.stdout, stdout: "ignore", stderr: "pipe", timeout: DUMP_TIMEOUT_MS }
  );
  const [dumpError, encryptError, dumpCode, encryptCode] = await Promise.all([
    new Response(dump.stderr).text(),
    new Response(encrypt.stderr).text(),
    dump.exited,
    encrypt.exited,
  ]);
  if (dumpCode !== 0 || encryptCode !== 0 || statSync(outFile).size === 0) {
    removeTree(outFile);
    throw new Error(
      `database dump failed (pg_dump ${dumpCode}, gpg ${encryptCode}): ` +
        `${safeTruncate(dumpError.trim(), 300, "head")} ${safeTruncate(encryptError.trim(), 300, "head")}`
    );
  }
}
