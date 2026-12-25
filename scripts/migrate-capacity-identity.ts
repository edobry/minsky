#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { nodeLocalFs, readCapacityKey } from "../packages/domain/src/capacity/live";
import {
  collectJsonlFiles,
  MAX_HISTORY_LINE_CHARS,
} from "../packages/domain/src/capacity/history-preview";
import { createClaudeConfigReader } from "../packages/domain/src/capacity/local-sources";
import { resolveClaudeJsonPath } from "../packages/domain/src/mcp/claude-code-paths";
import { MAX_META_LINE_CHARS } from "../packages/domain/src/capacity/collector";
import {
  configuredUrl,
  localHistoryOptions,
} from "../packages/domain/src/capacity/local-history-store";
import { sessionEvidence, migrateIdentity } from "../packages/domain/src/capacity/subscriptions";
import { localTree, MAX_CODEX_FILES } from "./capacity-history-tree";

async function run() {
  const { values } = parseArgs({
    options: {
      "dry-run": { type: "boolean" },
      apply: { type: "boolean" },
      "codex-active": { type: "string", multiple: true },
      "codex-archived": { type: "string", multiple: true },
    },
  });
  if (!!values.apply === !!values["dry-run"]) throw new Error("choose-mode");
  const { log, setProcessRole } = await import("@minsky/shared/logger");
  setProcessRole("one-shot-command");
  log._internal.programLogger.silent = true;
  log._internal.agentLogger.silent = true;
  const key = await readCapacityKey();
  const files = await collectJsonlFiles(
    [...(values["codex-active"] ?? []), ...(values["codex-archived"] ?? [])],
    { remaining: MAX_CODEX_FILES },
    localTree
  );
  const proofs = sessionEvidence([], key);
  for (const path of files) {
    // Preserve the collector's short read for ordinary files. A historical
    // header can occupy three UTF-8 bytes per JS character plus BOM/newline.
    for (const maxBytes of [MAX_META_LINE_CHARS, 3 * MAX_HISTORY_LINE_CHARS + 4]) {
      const { text, coversFile } = await nodeLocalFs.read(path, { from: "start", maxBytes });
      if (!coversFile && !text.includes("\n")) continue;
      // Buffer.toString retains the BOM. Match splitLines' TextDecoder before the length check.
      const header = (text.split("\n", 1)[0] ?? "").replace(/^\uFEFF/, "");
      if (header.length <= MAX_HISTORY_LINE_CHARS)
        sessionEvidence([header.replace(/\r$/, "")], key, proofs);
      break;
    }
  }
  const db = postgres({
    ...localHistoryOptions(await configuredUrl(), undefined, "migration"),
    max: 1,
    connect_timeout: 5,
    onnotice: () => {},
    connection: { statement_timeout: 60000 },
  });
  try {
    return await migrateIdentity(drizzle(db), proofs, key, !!values.apply, () =>
      createClaudeConfigReader({ configPath: resolveClaudeJsonPath(), fs: nodeLocalFs }).read(
        AbortSignal.timeout(15000)
      )
    );
  } finally {
    await db.end({ timeout: 5 });
  }
}
try {
  console.log(JSON.stringify(await run()));
} catch (error) {
  const codes = [
    "choose-mode",
    "unverified-session",
    "unverified-account",
    "ambiguous-session",
    "identity-collision",
    "identity-conflict",
    "invalid-local-target",
    "unconfigured-postgres",
  ];
  console.error(
    error instanceof Error && codes.includes(error.message)
      ? error.message
      : "identity-migration-failed"
  );
  process.exitCode = 1;
}
