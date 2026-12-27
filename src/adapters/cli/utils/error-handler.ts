/**
 * CLI error handling utilities
 *
 * This module provides centralized error handling for CLI commands to ensure
 * consistent, user-friendly error messages while supporting detailed logging
 * for debugging purposes.
 */
import {
  ValidationError,
  ResourceNotFoundError,
  ServiceUnavailableError,
  FileSystemError,
  ConfigurationError,
  GitOperationError,
  ensureError,
} from "@minsky/domain/errors/index";
import { ZodError } from "zod";
import { SQLiteError } from "bun:sqlite";
import { DrizzleQueryError } from "drizzle-orm/errors";
import postgres from "postgres";
import { log, isStructuredMode } from "@minsky/shared/logger";
import { exit } from "@minsky/shared/process";
import { SharedErrorHandler, logCliDebugInformation } from "../../shared/error-handling";

/**
 * Handles CLI command errors with consistent formatting
 *
 * - Provides concise, user-friendly error messages
 * - Shows detailed error information only in debug mode
 * - Format messages differently based on error type and environment
 *
 * @param error Any error caught during command execution
 */
export function handleCliError(error: unknown): never {
  const normalizedError = ensureError(error);

  // In human mode, use programLogger for all user-facing errors
  // In structured mode, use both loggers as configured

  // Sanitize and enrich database error messages (e.g., Drizzle "Failed query: ...")
  const sanitizeMessage = (msg: string): string => {
    if (!msg) return msg;

    // Detect Drizzle-style error strings and extract useful parts
    if (msg.includes("Failed query")) {
      const showFull = SharedErrorHandler.isDebugMode() || process.env.MINSKY_SHOW_SQL === "true";

      // Extract the failed query block and primary error message when possible
      const failedQueryMatch = msg.match(/Failed query:[\s\S]*?(?=(\nError:|\nparams:|$))/i);
      const errorLineMatch = msg.match(/\n(Error:[\s\S]*$)/i);
      const paramsMatch = msg.match(/\nparams:[\s\S]*$/i);

      const failedQueryBlock = failedQueryMatch ? failedQueryMatch[0] : "";
      const errorLine = errorLineMatch ? (errorLineMatch[1] || "").trim() : "Database error";
      const paramsBlock = paramsMatch ? paramsMatch[0].trim() : "";

      if (showFull) {
        // In debug/full mode, include the entire failed query block for maximum context
        const details: string[] = [];
        if (errorLine) details.push(errorLine);
        if (failedQueryBlock) details.push(failedQueryBlock.trim());
        if (paramsBlock && !/^params:\s*$/i.test(paramsBlock)) details.push(paramsBlock);
        return details.join("\n");
      }

      // For migration commands, full SQL is shown by Drizzle logger, so just return error message
      const compactError = (errorLine.split("\n")[0] || errorLine).slice(0, 200);
      return `Database operation failed: ${compactError}`.trim();
    }

    // Default: Only the first line to avoid verbose stacks in CLI output
    const firstLine = msg.split("\n")[0] || msg;
    // Do not aggressively truncate embedding/provider errors; they contain actionable token counts
    const isEmbeddingError = /Embedding request failed|context length|tokens/i.test(firstLine);
    const limit = isEmbeddingError ? 2000 : 300;
    return firstLine.slice(0, limit);
  };

  // Format error message based on type
  if (error instanceof ValidationError) {
    // Check if the error message already has good formatting (starts with emoji)
    const message = normalizedError.message;
    const hasGoodFormatting = /^[❌🚫⛔💥]/u.test(message);

    if (hasGoodFormatting) {
      // Already well-formatted, display as-is
      log.cliError(message);
    } else {
      // Add validation error prefix for less formatted messages
      log.cliError(`Validation error: ${sanitizeMessage(message)}`);
    }

    // Show validation details in debug mode
    if (SharedErrorHandler.isDebugMode() && error.errors) {
      log.cliError("\nValidation details:");
      log.cliError(JSON.stringify(error.errors, undefined, 2));
    }
  } else if (error instanceof ZodError) {
    // Zod validation errors (e.g., bad CLI parameter values)
    // Show the most relevant issue message and hint about expected format
    const firstIssue = (error as ZodError).issues?.[0];
    const issueMessage = firstIssue?.message || normalizedError.message || "Invalid input";
    const firstIssuePath = firstIssue?.path;
    const issuePath =
      Array.isArray(firstIssuePath) && firstIssuePath.length > 0
        ? ` (field: ${firstIssuePath.join(".")})`
        : "";

    log.cliError(`Validation error: ${issueMessage}${issuePath}`);

    // Show full issue details in debug mode
    if (SharedErrorHandler.isDebugMode()) {
      log.cliError("\nValidation details:");
      log.cliError(JSON.stringify((error as ZodError).issues, undefined, 2));
    }
  } else if (error instanceof ResourceNotFoundError) {
    log.cliError(`Not found: ${sanitizeMessage(normalizedError.message)}`);
    if (error.resourceType && error.resourceId) {
      log.cliError(`Resource: ${error.resourceType}, ID: ${error.resourceId}`);
    }
  } else if (error instanceof ServiceUnavailableError) {
    log.cliError(`Service unavailable: ${sanitizeMessage(normalizedError.message)}`);
    if (error.serviceName) {
      log.cliError(`Service: ${error.serviceName}`);
    }
  } else if (error instanceof FileSystemError) {
    log.cliError(`File system error: ${sanitizeMessage(normalizedError.message)}`);
    if (error.path) {
      log.cliError(`Path: ${error.path}`);
    }
  } else if (error instanceof ConfigurationError) {
    log.cliError(`Configuration error: ${sanitizeMessage(normalizedError.message)}`);
    if (error.configKey) {
      log.cliError(`Key: ${error.configKey}`);
    }
  } else if (error instanceof GitOperationError) {
    log.cliError(`Git operation failed: ${sanitizeMessage(normalizedError.message)}`);
    if (error.command) {
      log.cliError(`Command: ${error.command}`);
    }
  } else if (isDatabaseError(error)) {
    // The driver's error can sit further down the chain than the fields read below.
    const driverCode = causeChain(error).find((link) => typeof link.code === "string")?.code;
    // Access postgres driver error properties which are not in standard TypeScript types
    // These properties (code, severity, schema, table, detail, hint, constraint) are
    // specific to the postgres/pg driver error objects.
    const anyErr = error as Record<string, unknown> & {
      originalError?: Record<string, unknown>;
      cause?: Record<string, unknown>;
    };
    const code = anyErr?.code || anyErr?.originalError?.code || anyErr?.cause?.code || driverCode;
    const rawMessage =
      anyErr?.message || anyErr?.originalError?.message || String(normalizedError.message);
    const detail = anyErr?.detail || anyErr?.originalError?.detail || anyErr?.cause?.detail;
    const hint = anyErr?.hint || anyErr?.originalError?.hint || anyErr?.cause?.hint;
    const schema = anyErr?.schema || anyErr?.originalError?.schema || anyErr?.cause?.schema;
    const table = anyErr?.table || anyErr?.originalError?.table || anyErr?.cause?.table;
    const constraint =
      anyErr?.constraint || anyErr?.originalError?.constraint || anyErr?.cause?.constraint;

    // Extract concise driver error message from Drizzle-wrapped text (strip query/params blocks)
    const drizzleMsg: string =
      typeof rawMessage === "string" ? rawMessage : String(rawMessage || "");
    let conciseDriverMessage = drizzleMsg;
    // Prefer the text after an explicit "Error:" if present
    const errorOnlyMatch = drizzleMsg.match(/\nError:\s*([\s\S]*?)(?=(\nparams:|$))/i);
    if (errorOnlyMatch && errorOnlyMatch[1]) {
      conciseDriverMessage = errorOnlyMatch[1].trim();
    } else if (/^Failed query:/i.test(drizzleMsg)) {
      // Remove the failed query and params blocks
      conciseDriverMessage = drizzleMsg
        .replace(/Failed query:[\s\S]*?(?=(\nError:|\nparams:|$))/i, "")
        .replace(/\nparams:[\s\S]*$/i, "")
        .replace(/^Error:\s*/i, "")
        .trim();
    }

    // Extract failed SQL block for table name parsing only (not for display)
    const msgForQuery: string =
      typeof normalizedError.message === "string"
        ? normalizedError.message
        : String(normalizedError.message);
    const failedQueryMatch = msgForQuery.match(/Failed query:[\s\S]*?(?=(\nError:|\nparams:|$))/i);
    const failedQueryBlock = failedQueryMatch ? failedQueryMatch[0] : "";

    // Try to derive table name from the failed SQL if driver didn't provide it
    let tableNameFromQuery: string | undefined;
    if (failedQueryBlock) {
      const m1 = failedQueryBlock.match(
        /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"[^"]+"\.)?"([^"]+)"/i
      );
      if (m1 && m1[1]) {
        tableNameFromQuery = m1[1];
      }
    }

    // Compose a clean, high-signal output
    const lines: string[] = [];
    // Ensure we always have a non-empty driver message
    let headerMessage = conciseDriverMessage;
    if (!headerMessage || headerMessage.length === 0) {
      if (code === "42P07") {
        headerMessage = tableNameFromQuery
          ? `relation "${tableNameFromQuery}" already exists`
          : "relation already exists";
      } else {
        headerMessage = "database operation failed";
      }
    }
    const header = code
      ? `❌ Database error (${code}): ${headerMessage}`
      : `❌ Database error: ${headerMessage}`;
    lines.push(header);
    if (schema) lines.push(`schema: ${schema}`);
    const effectiveTable = table || tableNameFromQuery;
    if (effectiveTable) lines.push(`table: ${effectiveTable}`);
    if (constraint) lines.push(`constraint: ${constraint}`);
    if (detail) lines.push(`detail: ${detail}`);
    if (hint) lines.push(`hint: ${hint}`);
    // SQL query is now always shown by Drizzle logger above the error, so we don't duplicate it here
    log.cliError(lines.join("\n"));
  } else {
    log.cliError(`❌ ${sanitizeMessage(normalizedError.message)}`);
  }

  // Show detailed debug information only in debug mode
  if (SharedErrorHandler.isDebugMode()) {
    logCliDebugInformation(normalizedError);
  }

  // Avoid JSON blob in CLI: emit structured logs only in debug mode
  if (isStructuredMode() && SharedErrorHandler.isDebugMode()) {
    const conciseMsg = sanitizeMessage(normalizedError.message);
    log.error("CLI operation failed", { message: conciseMsg });
  }

  exit(1);
}

/** Codes that postgres-js makes up itself for its own connections. Nothing else uses them. */
const DRIVER_CONNECTION_CODES = [
  "CONNECT_TIMEOUT",
  "CONNECTION_CLOSED",
  "CONNECTION_DESTROYED",
  "CONNECTION_ENDED",
];

/** The error and everything it wraps, outermost first. */
function causeChain(error: unknown): Record<string, unknown>[] {
  const chain = new Set<Record<string, unknown>>();
  const pending: unknown[] = [error];
  while (pending.length > 0) {
    const current = pending.shift();
    if (typeof current !== "object" || current === null) continue;
    const link = current as Record<string, unknown>;
    if (chain.has(link)) continue;
    chain.add(link);
    pending.push(link.cause, link.originalError);
  }
  return [...chain];
}

/**
 * Whether the error, or one it wraps, certainly came from a database: a driver's or the query
 * builder's own class, or a code only the driver uses. A `code` alone says nothing, since AI
 * providers, the file system and sockets set one too.
 */
function isDatabaseError(error: unknown): boolean {
  return causeChain(error).some((link) => {
    const value: unknown = link;
    return (
      value instanceof postgres.PostgresError ||
      value instanceof DrizzleQueryError ||
      value instanceof SQLiteError ||
      DRIVER_CONNECTION_CODES.includes(link.code as string)
    );
  });
}

/**
 * Helper function for CLI commands that output results as JSON or formatted text
 *
 * @param result The result to output
 * @param options Output options
 */
export function outputResult<T>(
  result: T,
  options: { json?: boolean; formatter?: (result: unknown) => void }
): void {
  if (options.json) {
    // For JSON output, use agent logger to ensure it goes to stdout
    // This ensures machine-readable output is separated from human-readable messages
    if (isStructuredMode()) {
      // In structured mode, log to agent logger
      log.agent({ message: "Command result", result });
    } else {
      // In human mode or when json is explicitly requested, write directly to stdout
      log.cli(JSON.stringify(result, undefined, 2));
    }
  } else if (options.formatter) {
    options.formatter(result);
  } else {
    log.cli(String(result));
  }
}
