/**
 * `minsky prime`: emit harness-tailored always-loaded Minsky instructions for SessionStart
 * and compaction-recovery hooks without starting the DI container or touching Postgres.
 *
 * Registered directly in `src/cli.ts` (like `createBehaviorsCommand` in
 * `src/commands/behaviors/index.ts`), not in the shared MCP command registry.
 */

import { resolve } from "path";
import { Command } from "commander";
import {
  CLAUDE_PRIME_MAX_CHARS,
  PRIME_ANTIGRAVITY_EVENTS,
  PRIME_FORMATS,
  PRIME_HARNESSES,
  buildPrimePayload,
  parsePrimeEvent,
  parsePrimeFormat,
  parsePrimeHarness,
  primeNeedsStdin,
  type PrimeStdinInput,
} from "@minsky/domain/compile/prime";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";

/**
 * Maximum time to wait for the first byte on an optional non-TTY stdin pipe before treating it
 * as absent. Prevents hanging when a parent process leaves stdin open without writing or closing.
 */
const STDIN_IDLE_TIMEOUT_MS = 250;
const STDIN_READ_TIMEOUT_MS = 2_000;

export interface PrimeCliDeps {
  cwd: () => string;
  readStdin: () => Promise<string>;
  writeStdout: (text: string) => void;
  writeStderr: (text: string) => void;
  exit: (code: number) => never;
}

function readProcessStdin(
  idleTimeoutMs = STDIN_IDLE_TIMEOUT_MS,
  readTimeoutMs = STDIN_READ_TIMEOUT_MS
): Promise<string> {
  if (process.stdin.isTTY) return Promise.resolve("");
  return new Promise<string>((resolveStdin, rejectStdin) => {
    const chunks: Buffer[] = [];
    let settled = false;
    let receivedData = false;
    let readTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (): void => {
      clearTimeout(idleTimer);
      if (readTimer !== undefined) clearTimeout(readTimer);
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("error", onError);
    };

    const finish = (value: string): void => {
      if (settled) return;
      settled = true;
      cleanup();
      process.stdin.pause();
      (process.stdin as NodeJS.ReadStream & { unref?: () => void }).unref?.();
      resolveStdin(value);
    };

    const onData = (chunk: Buffer | string): void => {
      if (!receivedData) {
        receivedData = true;
        clearTimeout(idleTimer);
        readTimer = setTimeout(() => {
          finish(Buffer.concat(chunks).toString("utf-8"));
        }, readTimeoutMs);
      }
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    };

    const onEnd = (): void => {
      finish(Buffer.concat(chunks).toString("utf-8"));
    };

    const onError = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectStdin(error);
    };

    const idleTimer = setTimeout(() => {
      if (!receivedData) {
        finish("");
      }
    }, idleTimeoutMs);

    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.on("error", onError);
    process.stdin.resume();
  });
}

const realDeps: PrimeCliDeps = {
  cwd: () => process.cwd(),
  readStdin: () => readProcessStdin(),
  writeStdout: (text) => {
    process.stdout.write(text);
  },
  writeStderr: (text) => {
    process.stderr.write(text);
  },
  exit: (code) => process.exit(code),
};

interface PrimeCommandOptions {
  harness: string;
  part?: string;
  maxChars?: string;
  event?: string;
  format?: string;
  workspace?: string;
}

function parseMaxChars(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(raw.trim())) {
    throw new Error(`Invalid --max-chars "${raw}". Expected a positive integer.`);
  }
  return Number(raw.trim());
}

function parseStdinJson(raw: string): PrimeStdinInput | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed: unknown = JSON.parse(trimmed);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Expected hook stdin JSON to be a JSON object.");
  }
  const obj = parsed as Record<string, unknown>;
  return {
    source: typeof obj.source === "string" ? obj.source : undefined,
    transcriptPath: typeof obj.transcriptPath === "string" ? obj.transcriptPath : undefined,
    artifactDirectoryPath:
      typeof obj.artifactDirectoryPath === "string" ? obj.artifactDirectoryPath : undefined,
    invocationNum: typeof obj.invocationNum === "number" ? obj.invocationNum : undefined,
  };
}

export function createPrimeCommand(deps: PrimeCliDeps = realDeps): Command {
  return new Command("prime")
    .description(
      "Emit harness-tailored Minsky instructions for SessionStart and compaction-recovery hooks"
    )
    .requiredOption("--harness <harness>", `Target harness (${PRIME_HARNESSES.join(" | ")})`)
    .option("--part <k/n>", "Emit part k of n for chunked Claude Code SessionStart hooks")
    .option(
      "--max-chars <n>",
      `Maximum characters per Claude Code hook part (default: ${CLAUDE_PRIME_MAX_CHARS})`
    )
    .option(
      "--event <event>",
      `Antigravity hook event (${PRIME_ANTIGRAVITY_EVENTS.join(" | ")})`,
      "session-start"
    )
    .option("--format <format>", `Output format (${PRIME_FORMATS.join(" | ")})`, "json")
    .option("--workspace <path>", "Workspace directory containing .minsky/ (default: cwd)")
    .action(async (opts: PrimeCommandOptions) => {
      try {
        const harness = parsePrimeHarness(opts.harness);
        const event = parsePrimeEvent(opts.event ?? "session-start");
        const format = parsePrimeFormat(opts.format ?? "json");
        const maxChars = parseMaxChars(opts.maxChars);
        const workspacePath = resolve(opts.workspace ?? deps.cwd());
        const stdinRaw = primeNeedsStdin(harness, event) ? await deps.readStdin() : "";
        const stdinInput = parseStdinJson(stdinRaw);

        const result = await buildPrimePayload({
          harness,
          workspacePath,
          event,
          part: opts.part,
          maxChars,
          format,
          stdinInput,
        });
        deps.writeStdout(`${result.output}\n`);
      } catch (error) {
        deps.writeStderr(`Error: ${getLoggableErrorSummary(error)}\n`);
        deps.exit(1);
      }
    });
}
