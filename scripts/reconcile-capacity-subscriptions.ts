#!/usr/bin/env bun
import { homedir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { UUID_SHAPE } from "../packages/domain/src/capacity/collector";
import { nodeLocalFs, readCapacityKey } from "../packages/domain/src/capacity/live";
import {
  createClaudeConfigReader,
  createCodexSessionReader,
} from "../packages/domain/src/capacity/local-sources";
import {
  configuredUrl,
  localHistoryOptions,
} from "../packages/domain/src/capacity/local-history-store";
import { codexSessionOf } from "../packages/domain/src/capacity/provider-assessment";
import {
  reconcileSubscriptions,
  verifyClaudeAccount,
  verifyCodexAccount,
  type VerifiedAccount,
} from "../packages/domain/src/capacity/subscriptions";
import { resolveClaudeJsonPath } from "../packages/domain/src/mcp/claude-code-paths";

async function run() {
  const [mode, target = "both", ...extra] = process.argv.slice(2);
  if (
    (mode !== "--dry-run" && mode !== "--apply") ||
    !["both", "codex", "claude"].includes(target) ||
    extra.length
  ) {
    throw new Error("usage: --dry-run|--apply [both|codex|claude]");
  }

  const { log, setProcessRole } = await import("@minsky/shared/logger");
  setProcessRole("one-shot-command");
  log._internal.programLogger.silent = true;
  log._internal.agentLogger.silent = true;

  const key = await readCapacityKey();
  const accounts: VerifiedAccount[] = [];
  const signal = AbortSignal.timeout(15000);
  if (target !== "claude") {
    const session = codexSessionOf(process.env);
    if (!session || !UUID_SHAPE.test(session)) throw new Error("invalid-session");
    const home = process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
    const reader = createCodexSessionReader({
      sessionsRoot: join(home, "sessions"),
      fs: nodeLocalFs,
    });
    accounts.push(verifyCodexAccount(await reader.readMetaLine(session, signal), session, key));
  }
  if (target !== "codex") {
    const reader = createClaudeConfigReader({
      configPath: resolveClaudeJsonPath(),
      fs: nodeLocalFs,
    });
    accounts.push(verifyClaudeAccount(await reader.read(signal), key));
  }
  const db = postgres({
    ...localHistoryOptions(await configuredUrl()),
    max: 1,
    connect_timeout: 5,
    onnotice: () => {},
    connection: { statement_timeout: 15000 },
  });
  try {
    return await reconcileSubscriptions(drizzle(db), accounts, mode === "--apply");
  } finally {
    await db.end({ timeout: 5 });
  }
}

try {
  console.log(JSON.stringify(await run()));
} catch (error) {
  // Paths, client data and driver diagnostics may carry private identifiers.
  const safe = [
    "invalid-local-target",
    "unconfigured-postgres",
    "invalid-account",
    "invalid-session",
    "identity-conflict",
    "identity-missing",
    "no-matching-history",
    "alias-conflict",
    "usage: --dry-run|--apply [both|codex|claude]",
  ];
  console.error(
    error instanceof Error && safe.includes(error.message) ? error.message : "enrollment-failed"
  );
  process.exitCode = 1;
}
