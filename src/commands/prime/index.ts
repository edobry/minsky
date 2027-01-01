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
  type PrimeStdinInput,
} from "@minsky/domain/compile/prime";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";

export interface PrimeCliDeps {
  cwd: () => string;
  readStdin: () => Promise<string>;
  writeStdout: (text: string) => void;
  writeStderr: (text: string) => void;
  exit: (code: number) => never;
}

async function readProcessStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf-8");
}

const realDeps: PrimeCliDeps = {
  cwd: () => process.cwd(),
  readStdin: readProcessStdin,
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
        const event = opts.event !== undefined ? parsePrimeEvent(opts.event) : undefined;
        const format = opts.format !== undefined ? parsePrimeFormat(opts.format) : "json";
        const maxChars = parseMaxChars(opts.maxChars);
        const workspacePath = resolve(opts.workspace ?? deps.cwd());
        const stdinRaw = await deps.readStdin();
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
