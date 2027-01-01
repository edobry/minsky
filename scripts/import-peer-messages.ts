#!/usr/bin/env bun
/**
 * Load a verified local metadata export, never a provider log or message body.
 * No dispatch, lookup by label or implicit search for files.
 */
import "reflect-metadata";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { parseArgs } from "node:util";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import {
  CustomConfigFactory,
  getConfiguration,
  initializeConfiguration,
} from "@minsky/domain/configuration";
import { getEffectivePersistenceConfig } from "@minsky/domain/configuration/persistence-config";
import { createPostgresClientForTarget } from "@minsky/domain/persistence/postgres-tls";
import {
  importPeerHistory,
  type PeerImportIntent,
} from "@minsky/domain/transcripts/peer-message-store";

const USAGE = `Preview (read only):
  bun scripts/import-peer-messages.ts --project owner/project --file /private/receipts.json
Apply the same additions after checking the preview and authorization:
  bun scripts/import-peer-messages.ts --project owner/project --file /private/receipts.json --execute --fingerprint <preview fingerprint>

Supply a private, regular UTF-8 file (mode 0600). The project, target, file or
pending rows changing invalidates the preview. Replaying identical records adds
nothing. No output includes message text or conversation addresses.`;

/** Reject alternate hosts and connection overrides before opening a connection.
 * This label binds the preview to the destination without retaining credentials.
 */
export function localPeerTarget(connection: string): string {
  const url = new URL(connection);
  const tls = url.search === "" || url.search === "?sslmode=verify-full";
  if (
    !["postgresql:", "postgres:"].includes(url.protocol) ||
    !["localhost", "127.0.0.1"].includes(url.hostname) ||
    !url.port ||
    !/^\/[\w-]+$/.test(url.pathname) ||
    !tls ||
    url.hash ||
    connection.includes(",")
  ) {
    throw new Error("A single local Postgres database is required");
  }
  return url.host + url.pathname;
}

export function peerImportRequest(values: {
  file?: string;
  project?: string;
  execute?: boolean;
  fingerprint?: string;
}) {
  const { file, project, fingerprint, execute } = values;
  if (!file || !project || !/^[\w.-]+\/[\w.-]+$/.test(project)) {
    throw new Error("A file and an explicit project slug are required");
  }
  let intent: PeerImportIntent = { execute: false };
  if (execute) {
    if (!fingerprint || !/^[\da-f]{64}$/.test(fingerprint)) {
      throw new Error("A matching preview fingerprint is required");
    }
    intent = { execute: true, fingerprint };
  } else if (fingerprint !== undefined) {
    throw new Error("A preview does not take a fingerprint");
  }
  return { path: file, slug: project, intent };
}

async function readExport(path: string) {
  const f = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await f.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
      throw new Error("Expected a private export owned by the caller");
    }
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await f.readFile());
  } finally {
    await f.close();
  }
}

async function run() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      help: { type: "boolean" },
      file: { type: "string" },
      project: { type: "string" },
      execute: { type: "boolean" },
      fingerprint: { type: "string" },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  const request = peerImportRequest(values);
  const text = await readExport(request.path);
  await initializeConfiguration(new CustomConfigFactory(), { workingDirectory: process.cwd() });
  const url = getEffectivePersistenceConfig(getConfiguration()).connectionString;
  if (!url) throw new Error("Missing configured database");
  const database = localPeerTarget(url);
  const client = createPostgresClientForTarget(postgres, url, url, { max: 1, onnotice: () => {} });
  try {
    const result = await importPeerHistory(
      drizzle(client),
      { database, slug: request.slug },
      text,
      request.intent
    );
    console.log(JSON.stringify(result));
  } finally {
    await client.end({ timeout: 5 });
  }
}

if (import.meta.main) {
  try {
    await run();
  } catch {
    // intentional-swallow: parser and driver errors can echo private input, ids or credentials.
    console.error(
      "Peer history import stopped. Verify the local target, private file, project, migration and fresh preview. Check the current counts before retrying. Use --help for the two modes."
    );
    process.exitCode = 1;
  }
}
