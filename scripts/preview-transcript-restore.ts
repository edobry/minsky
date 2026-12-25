#!/usr/bin/env bun
import { databaseTarget } from "../packages/domain/src/configuration/database-address";
import type { previewAllTranscriptRestores } from "../packages/domain/src/transcripts/transcript-restore-preview";

const selection = "--use-configured-database";
const usage = `Usage: bun --no-env-file scripts/preview-transcript-restore.ts ${selection}
Read-only dry run of missing transcript lines on the configured Postgres database.
Print aggregate counts and estimated embedding tokens only. No connection arguments
or writes are supported. --execute is refused.`;
const failure = { code: 1, message: "Transcript preview failed." };
type Report = Awaited<ReturnType<typeof previewAllTranscriptRestores>>;
interface Target {
  pgPort?: string;
  backend?: string;
  source?: string;
  connectionString?: string;
}
interface Dependencies<Client> {
  load: () => Promise<Target>;
  connect: (connection: string) => Client;
  preview: (source: { $client: Client }) => Promise<Report>;
}

function count(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid count");
  return value;
}

function estimates(input: Report["candidates"]) {
  return {
    missingLines: count(input.missingLines),
    affectedChats: count(input.affectedChats),
    addedTurns: count(input.addedTurns),
    renumberedTurns: count(input.renumberedTurns),
    textChanges: count(input.textChanges),
    ambiguousTurns: count(input.ambiguousTurns),
    embeddings: count(input.embeddings),
    tokens: count(input.tokens),
  };
}

// Never serialize a dependency's object directly, even if its static type looks safe.
function summary({ model, conversations, candidates, workers, excluded }: Report) {
  if (model !== "text-embedding-3-small") throw new Error("Unexpected model assumption");
  return JSON.stringify({
    model,
    conversations: count(conversations),
    candidates: estimates(candidates),
    workers: estimates(workers),
    excluded: {
      unsupportedHarness: count(excluded.unsupportedHarness),
      pending: count(excluded.pending),
      missingData: count(excluded.missingData),
      unsafe: count(excluded.unsafe),
    },
  } satisfies Report);
}

function selected({ backend, source, connectionString, pgPort }: Target) {
  if (backend !== "postgres" || !source || source === "defaults" || !connectionString)
    throw new Error("Missing configured Postgres");
  const url = new URL(connectionString);
  if (
    !databaseTarget(connectionString, { PGPORT: pgPort }) ||
    url.port === "0" ||
    url.pathname.length < 2 ||
    // postgres-js splits scalar hosts on colons.
    url.hostname.startsWith("[") ||
    // postgres-js applies URL settings after the startup options supplied below.
    [...url.searchParams.keys()].some((key) =>
      ["user", "options", "default_transaction_read_only", "transaction_read_only"].includes(
        key.toLowerCase()
      )
    ) ||
    /[\s\\]/.test(connectionString)
  )
    throw new Error("Invalid configured Postgres");
  return connectionString;
}

export async function runPreview<Client extends { end(): Promise<void> }>(
  args: readonly string[],
  dependencies: Dependencies<Client> | (() => Promise<Dependencies<Client>>)
) {
  if (args.length === 1 && ["--help", "-h"].includes(args[0] ?? ""))
    return { code: 0, message: usage };
  if (args.length !== 1 || args[0] !== selection) return { code: 2, message: usage };
  try {
    const deps = typeof dependencies === "function" ? await dependencies() : dependencies;
    const client = deps.connect(selected(await deps.load()));
    try {
      return { code: 0, message: summary(await deps.preview({ $client: client })) };
    } finally {
      await client.end();
    }
  } catch {
    // intentional-swallow: config, database and cleanup failures may carry sensitive details.
    return failure;
  }
}

// Keep the configuration loader and all database imports off help and refusal paths.
export async function previewRuntime(load: () => Promise<Target>) {
  const { default: postgres } = await import("postgres");
  const { directPostgresOptions } = await import(
    "../packages/domain/src/persistence/postgres-socket"
  );
  const { createPostgresClientWithOptionalTls } = await import(
    "../packages/domain/src/persistence/postgres-tls"
  );
  const { previewClientOptions, previewAllTranscriptRestores: preview } = await import(
    "../packages/domain/src/transcripts/transcript-restore-preview"
  );
  return {
    load,
    connect: (connection: string) =>
      createPostgresClientWithOptionalTls(postgres, connection, {
        ...directPostgresOptions(),
        ...previewClientOptions,
        max: 1,
        connection: { default_transaction_read_only: true },
      }),
    preview,
  };
}

async function commandRuntime() {
  // The one-shot command must silence shared loggers before loading configuration.
  await import("reflect-metadata");
  const { log, setProcessRole } = await import("@minsky/shared/logger");
  setProcessRole("one-shot-command");
  log._internal.programLogger.silent = true;
  log._internal.agentLogger.silent = true;
  const { loadConfiguration } = await import("../packages/domain/src/configuration/loader");
  return previewRuntime(async () => {
    const { config, effectiveValues } = await loadConfiguration();
    return {
      backend: config.persistence?.backend,
      pgPort: process.env.PGPORT,
      source: effectiveValues["persistence.postgres.connectionString"]?.source,
      connectionString: config.persistence?.postgres?.connectionString,
    };
  });
}

if (import.meta.main) {
  const result = await runPreview(process.argv.slice(2), commandRuntime);
  if (result.code === 0) console.log(result.message);
  else console.error(result.message);
  process.exitCode = result.code;
}
