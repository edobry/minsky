/**
 * Dynamic harness-tailored instruction delivery (`minsky prime`, mt#7086 / mt#7171).
 *
 * Emits the always-loaded short instructions for Claude Code, Codex, and Antigravity
 * SessionStart and compaction-recovery hooks directly from `.minsky/rules/always-loaded/short.md`
 * via `short-text.ts`, enforcing each harness's measured inline caps, suppression rules, and
 * serialized checkpoint state updates.
 */

import { randomUUID } from "crypto";
import { join } from "path";
import {
  PRIME_CHECKPOINT_LOCK_FILE,
  PRIME_CHECKPOINT_STATE_FILE,
  countCheckpoints,
  defaultPrimeFsDeps,
  isEnoent,
  readStoredCheckpointCount,
  withCheckpointLock,
  writeCheckpointStateAtomically,
  type CheckpointSummary,
  type PrimeFsDeps,
} from "./prime-checkpoint";
import { loadAntigravityShortText, loadShortText } from "./short-text";

export {
  PRIME_CHECKPOINT_LOCK_FILE,
  PRIME_CHECKPOINT_STATE_FILE,
  countCheckpoints,
  type CheckpointSummary,
  type PrimeFsDeps,
};

export const PRIME_HARNESSES = ["claude", "codex", "antigravity"] as const;
export type PrimeHarness = (typeof PRIME_HARNESSES)[number];

export const PRIME_ANTIGRAVITY_EVENTS = ["session-start", "pre-invocation"] as const;
export type PrimeAntigravityEvent = (typeof PRIME_ANTIGRAVITY_EVENTS)[number];

export const PRIME_FORMATS = ["json", "text"] as const;
export type PrimeFormat = (typeof PRIME_FORMATS)[number];

/** Measured Claude Code 2.1.357 inline cap per SessionStart hook (10,001 chars spills to file). */
export const CLAUDE_PRIME_MAX_CHARS = 10_000;

/** Measured Antigravity 1.6.4 SessionStart/PreInvocation safe cap (truncates near 49,311 bytes). */
export const ANTIGRAVITY_PRIME_MAX_BYTES = 48_000;

const SESSION_START_EVENT_NAME = "SessionStart";
const EMPTY_JSON_OBJECT = "{}";
const SCRATCH_DIR_NAME = "scratch";

export interface PrimeStdinInput {
  /** Codex SessionStart source ("startup" | "resume" | "clear" | "compact"). */
  source?: string;
  /** Antigravity PreInvocation transcript JSONL path. */
  transcriptPath?: string;
  /** Antigravity artifact directory holding scratch/. */
  artifactDirectoryPath?: string;
  /** Antigravity invocation counter within a user turn (0 = first invocation). */
  invocationNum?: number;
}

export interface PrimeOptions {
  harness: PrimeHarness;
  workspacePath: string;
  event?: PrimeAntigravityEvent;
  part?: string;
  maxChars?: number;
  format?: PrimeFormat;
  stdinInput?: PrimeStdinInput;
  fsDeps?: PrimeFsDeps;
  /** Optional unique suffix generator for atomic temp-file writes and lock owners. */
  makeTempSuffix?: () => string;
  /** Injectable wall-clock reader for stale-lock checks. */
  nowMs?: () => number;
  /** Injectable sleep for lock-contention backoff. */
  sleep?: (ms: number) => Promise<void>;
}

export interface PrimeResult {
  format: PrimeFormat;
  output: string;
  emitted: boolean;
}

export interface PartSpec {
  part: number;
  total: number;
}

/**
 * Only Codex (`source === "resume"` suppression) and Antigravity `pre-invocation`
 * (`transcriptPath`, `artifactDirectoryPath`, `invocationNum`) inspect hook stdin JSON.
 * Other invocations skip reading stdin so an open inherited pipe cannot stall the hook.
 */
export function primeNeedsStdin(
  harness: PrimeHarness,
  event: PrimeAntigravityEvent = "session-start"
): boolean {
  return harness === "codex" || (harness === "antigravity" && event === "pre-invocation");
}

export function parsePrimeHarness(raw: string): PrimeHarness {
  if ((PRIME_HARNESSES as readonly string[]).includes(raw)) {
    return raw as PrimeHarness;
  }
  throw new Error(`Invalid --harness "${raw}". Expected one of: ${PRIME_HARNESSES.join(", ")}.`);
}

export function parsePrimeEvent(raw: string): PrimeAntigravityEvent {
  if ((PRIME_ANTIGRAVITY_EVENTS as readonly string[]).includes(raw)) {
    return raw as PrimeAntigravityEvent;
  }
  throw new Error(
    `Invalid --event "${raw}". Expected one of: ${PRIME_ANTIGRAVITY_EVENTS.join(", ")}.`
  );
}

export function parsePrimeFormat(raw: string): PrimeFormat {
  if ((PRIME_FORMATS as readonly string[]).includes(raw)) {
    return raw as PrimeFormat;
  }
  throw new Error(`Invalid --format "${raw}". Expected one of: ${PRIME_FORMATS.join(", ")}.`);
}

export function parsePartSpec(raw: string): PartSpec {
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(raw.trim());
  if (!match) {
    throw new Error(
      `Invalid --part "${raw}". Expected "<k>/<n>" with positive integers (1 <= k <= n).`
    );
  }
  const part = Number(match[1]);
  const total = Number(match[2]);
  if (part > total) {
    throw new Error(`Invalid --part "${raw}": part ${part} exceeds total ${total}.`);
  }
  return { part, total };
}

function partHeader(part: number, total: number): string {
  return `<!-- Minsky instructions (Part ${part}/${total}) -->\n\n`;
}

/**
 * Splits markdown instructions on `## ` section boundaries so every emitted part fits strictly
 * within `maxChars` including its `Part k/n` header. Fails closed if any single section exceeds
 * the budget so silent truncation cannot occur.
 */
export function splitPrimeSections(text: string, maxChars = CLAUDE_PRIME_MAX_CHARS): string[] {
  if (!Number.isInteger(maxChars) || maxChars <= 0) {
    throw new Error(`--max-chars must be a positive integer, got ${String(maxChars)}.`);
  }
  const maxHeaderLength = partHeader(99, 99).length;
  const bodyRoom = maxChars - maxHeaderLength;
  if (bodyRoom <= 0) {
    throw new Error(`--max-chars (${maxChars}) is too small to fit the part header.`);
  }

  const sections = text.split(/^(?=## )/m);
  const packed: string[] = [];
  for (const section of sections) {
    if (section.length > bodyRoom) {
      const heading = section.split("\n", 1)[0] ?? "(untitled section)";
      throw new Error(
        `Section "${heading}" is ${section.length} chars, which exceeds the ${bodyRoom}-char ` +
          `part body budget (maxChars=${maxChars}). Shorten or divide the section.`
      );
    }
    const current = packed.at(-1);
    if (current !== undefined && current.length + section.length <= bodyRoom) {
      packed[packed.length - 1] = current + section;
    } else {
      packed.push(section);
    }
  }

  const total = packed.length;
  return packed.map((body, idx) => `${partHeader(idx + 1, total)}${body}`);
}

function formatHookContext(context: string, format: PrimeFormat): PrimeResult {
  if (format === "text") {
    return { format, output: context, emitted: true };
  }
  return {
    format,
    output: JSON.stringify({
      hookSpecificOutput: {
        hookEventName: SESSION_START_EVENT_NAME,
        additionalContext: context,
      },
    }),
    emitted: true,
  };
}

function formatAntigravityInject(message: string, format: PrimeFormat): PrimeResult {
  const byteLength = Buffer.byteLength(message, "utf-8");
  if (byteLength > ANTIGRAVITY_PRIME_MAX_BYTES) {
    throw new Error(
      `Antigravity prime payload is ${byteLength} bytes, exceeding the ` +
        `${ANTIGRAVITY_PRIME_MAX_BYTES}-byte inline safety limit.`
    );
  }
  if (format === "text") {
    return { format, output: message, emitted: true };
  }
  return {
    format,
    output: JSON.stringify({ injectSteps: [{ systemMessage: message }] }),
    emitted: true,
  };
}

function noOpResult(format: PrimeFormat): PrimeResult {
  return { format, output: format === "text" ? "" : EMPTY_JSON_OBJECT, emitted: false };
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export async function buildPrimePayload(options: PrimeOptions): Promise<PrimeResult> {
  const fsDeps = options.fsDeps ?? defaultPrimeFsDeps;
  const format = options.format ?? "json";
  const makeTempSuffix = options.makeTempSuffix ?? randomUUID;
  const nowMs = options.nowMs ?? (() => Date.now());
  const sleep = options.sleep ?? defaultSleep;

  if (options.harness === "claude") {
    const fullText = await loadShortText(options.workspacePath, "claude", fsDeps);
    const maxChars = options.maxChars ?? CLAUDE_PRIME_MAX_CHARS;
    if (!options.part) {
      if (format === "json" && fullText.length > maxChars) {
        const parts = splitPrimeSections(fullText, maxChars);
        throw new Error(
          `Claude SessionStart hook payload is ${fullText.length} chars, exceeding the ` +
            `${maxChars}-char inline cap. Pass --part 1/${parts.length} through ` +
            `${parts.length}/${parts.length} (or --format text for raw inspection).`
        );
      }
      return formatHookContext(fullText, format);
    }
    const spec = parsePartSpec(options.part);
    const parts = splitPrimeSections(fullText, maxChars);
    if (spec.total !== parts.length) {
      throw new Error(
        `Claude prime part count mismatch: requested --part ${options.part}, ` +
          `but current instructions split into ${parts.length} part(s) at maxChars=${maxChars}.`
      );
    }
    const selected = parts[spec.part - 1];
    if (selected === undefined) {
      throw new Error(`Part ${spec.part} out of range (1..${parts.length}).`);
    }
    return formatHookContext(selected, format);
  }

  if (options.harness === "codex") {
    if (options.stdinInput?.source === "resume") {
      return noOpResult(format);
    }
    const fullText = await loadShortText(options.workspacePath, "codex", fsDeps);
    return formatHookContext(fullText, format);
  }

  const event = options.event ?? "session-start";
  if (event === "pre-invocation") {
    const stdin = options.stdinInput;
    if (stdin?.invocationNum !== 0) {
      return noOpResult(format);
    }
    const transcriptPath = stdin.transcriptPath;
    const artifactDir = stdin.artifactDirectoryPath;
    if (!transcriptPath || !artifactDir) {
      return noOpResult(format);
    }
    let transcriptContent: string;
    try {
      transcriptContent = await fsDeps.readFile(transcriptPath, "utf-8");
    } catch (error) {
      if (isEnoent(error)) return noOpResult(format);
      throw error;
    }
    const summary = countCheckpoints(transcriptContent);
    if (summary.count === 0) {
      return noOpResult(format);
    }
    const scratchDir = join(artifactDir, SCRATCH_DIR_NAME);
    const statePath = join(scratchDir, PRIME_CHECKPOINT_STATE_FILE);
    return withCheckpointLock(scratchDir, fsDeps, nowMs, sleep, makeTempSuffix, async () => {
      const previousCount = await readStoredCheckpointCount(statePath, fsDeps);
      if (summary.count <= previousCount) {
        return noOpResult(format);
      }
      const message = await loadAntigravityShortText(options.workspacePath, fsDeps);
      const result = formatAntigravityInject(message, format);
      await writeCheckpointStateAtomically(scratchDir, statePath, summary, fsDeps, makeTempSuffix);
      return result;
    });
  }

  const message = await loadAntigravityShortText(options.workspacePath, fsDeps);
  return formatAntigravityInject(message, format);
}
