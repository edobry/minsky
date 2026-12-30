#!/usr/bin/env bun
/**
 * The cloud machine's side of the key handover. Minsky on the Mac asks the worker
 * to run these two commands (`claude-tailnet-connect.ts`):
 *
 *   bun scripts/cloud-workspace/claude-tailnet-exchange.ts \
 *     request <exchange id> <device suffix> < one-time code
 *   bun scripts/cloud-workspace/claude-tailnet-exchange.ts \
 *     accept <exchange id> <device suffix> <sha256> < encrypted block
 *
 * `request` makes a key pair and publishes the public part as the message of a
 * commit without parent or files, on a throwaway branch. The checkout and its
 * branch are not touched. `accept` opens the block in memory and joins the
 * Tailnet. It publishes a report only when the machine did not join.
 *
 * The private key and the code are in one file that only its owner can read,
 * until `accept` has read it. The Tailnet key is in no argument, no output, no
 * commit and no file of this script. Each command prints one line of JSON with
 * status, steps, failedStep and message, all of them fixed texts.
 */

import { createPublicKey } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createHandoverKeyPair,
  type ExchangeSecret,
  HandoverRefusedError,
  type HandoverResult,
  openSecret,
  writeRequest,
  writeResult,
} from "@minsky/domain/session/cloud/key-handover";
import { exchangeBranch } from "../../src/adapters/shared/commands/session/claude-tailnet-connect";
import {
  joinTailnet,
  realTailnetDeps,
  type TailnetDeps,
  type TailnetResult,
} from "./claude-tailnet";

const LOCAL_GIT_LIMIT_MS = 10_000;
const PUSH_LIMIT_MS = 60_000;
/** Fixed, so that the commit depends on its message only. */
const COMMIT_DATE = "2026-01-01T00:00:00Z";
const USAGE =
  "Usage: claude-tailnet-exchange.ts request <exchange id> <device suffix> < one-time code, or " +
  "accept <exchange id> <device suffix> <sha256> < encrypted block";

export interface ExchangeDeps {
  tailnet: TailnetDeps;
  joinTailnet(deps: TailnetDeps): Promise<TailnetResult>;
  /** Null when the file is not there. */
  readFile(path: string): string | null;
  readInput(): Promise<string>;
  /** Runs in this repository. Never throws: a program that is not there is a failed result. */
  git(
    args: string[],
    options: { env: TailnetDeps["env"]; input: string; timeoutMs: number }
  ): Promise<{ exitCode: number; stdout: string; timedOut: boolean }>;
  print(line: string): void;
}

/** A failure whose text is fixed here and safe to show. */
class ExchangeFailure extends Error {
  constructor(
    readonly step: string,
    message: string
  ) {
    super(message);
  }
}

interface SavedExchange extends ExchangeSecret {
  privateKey: string;
}

const stateFile = (deps: ExchangeDeps) => join(deps.tailnet.stateDir, "exchange.json");

function readSaved(deps: ExchangeDeps): SavedExchange | null {
  const text = deps.readFile(stateFile(deps));
  if (text === null) return null;
  try {
    const { exchangeId, code, privateKey } = JSON.parse(text) as Record<string, unknown>;
    if (
      typeof exchangeId === "string" &&
      typeof code === "string" &&
      typeof privateKey === "string"
    ) {
      return { exchangeId, code, privateKey };
    }
  } catch {
    // intentional-swallow: a file that cannot be read is no exchange; the error can quote it.
  }
  return null;
}

/**
 * Push `message` as a commit of its own: no parent, no files, not on the checkout's branch.
 * The same message makes the same commit, so a second push of it succeeds and changes nothing.
 */
async function publish(deps: ExchangeDeps, branch: string, message: string): Promise<void> {
  const env = {
    ...deps.tailnet.env,
    MINSKY_SKIP_PREPUSH_TESTS: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_DATE: COMMIT_DATE,
    GIT_COMMITTER_DATE: COMMIT_DATE,
  };
  delete env["TS_AUTHKEY"];
  const run = async (args: string[], input: string, timeoutMs: number): Promise<string> => {
    const result = await deps.git(args, { env, input, timeoutMs });
    if (result.exitCode === 0) return result.stdout.trim();
    const reason = result.timedOut ? "it reached its time limit" : `exit code ${result.exitCode}`;
    throw new ExchangeFailure("publish", `git ${args[0]} failed (${reason})`);
  };
  const tree = await run(["mktree"], "", LOCAL_GIT_LIMIT_MS);
  const commit = await run(["commit-tree", tree], message, LOCAL_GIT_LIMIT_MS);
  await run(["push", "--quiet", "origin", `${commit}:refs/heads/${branch}`], "", PUSH_LIMIT_MS);
}

async function request(
  exchangeId: string,
  suffix: string,
  deps: ExchangeDeps
): Promise<HandoverResult> {
  const code = (await deps.readInput()).trim();
  if (!/^[0-9a-f]{64}$/.test(code)) throw new ExchangeFailure("input", USAGE);
  // An interrupted try may have saved its key pair without publishing it, and a push that seemed
  // to fail may have arrived. So the same pair is published again, and only the push counts.
  const saved = readSaved(deps);
  const again = saved?.exchangeId === exchangeId && saved.code === code;
  const privateKey = again ? saved.privateKey : saveKeyPair({ exchangeId, code }, deps);
  await publish(
    deps,
    exchangeBranch(suffix, "request", exchangeId),
    writeRequest({ exchangeId, code }, publicKeyOf(privateKey))
  );
  return {
    status: "published",
    steps: again ? ["publish"] : ["key-pair", "publish"],
    message: "The public key is published. End your turn; Minsky sends the next step.",
  };
}

/** Makes a key pair and returns its private part. */
function saveKeyPair(exchange: ExchangeSecret, deps: ExchangeDeps): string {
  const { files, stateDir } = deps.tailnet;
  const { privateKey } = createHandoverKeyPair();
  files.makePrivateDir(stateDir);
  // A pause keeps files, so an earlier exchange may have left one.
  files.remove(stateFile(deps));
  const saved: SavedExchange = { ...exchange, privateKey };
  files.writePrivate(stateFile(deps), JSON.stringify(saved));
  return privateKey;
}

/** SPKI DER as hex, as `createHandoverKeyPair` gives it. */
function publicKeyOf(privateKey: string): string {
  return createPublicKey(privateKey).export({ type: "spki", format: "der" }).toString("hex");
}

function open(block: string, sha256: string, saved: SavedExchange): string {
  try {
    return openSecret({ block, sha256 }, saved.privateKey, saved.exchangeId);
  } catch (error) {
    if (!(error instanceof HandoverRefusedError)) throw error;
    throw new ExchangeFailure("open", error.message);
  }
}

async function accept(
  exchangeId: string,
  suffix: string,
  sha256: string,
  deps: ExchangeDeps
): Promise<HandoverResult> {
  const saved = readSaved(deps);
  if (saved?.exchangeId !== exchangeId) {
    throw new ExchangeFailure("open", "This machine holds no key pair for this exchange");
  }

  let result: HandoverResult;
  try {
    const block = await deps.readInput();
    // Each key pair is for one try. It goes first, so a join that is killed leaves none behind.
    deps.tailnet.files.remove(stateFile(deps));
    const authKey = open(block, sha256, saved);
    const { status, steps, failedStep, message } = await deps.joinTailnet({
      ...deps.tailnet,
      env: { ...deps.tailnet.env, TS_AUTHKEY: authKey },
      hostSuffix: suffix,
    });
    result = { status, steps, failedStep, message };
  } catch (error) {
    result = failureOf(error, "open");
  }
  const onTailnet = result.steps.includes("join") || result.steps.includes("running");
  if (onTailnet) return result;
  try {
    await publish(deps, exchangeBranch(suffix, "result", exchangeId), writeResult(saved, result));
  } catch {
    // intentional-swallow: the failure of the join matters more, and the text says this too.
    return { ...result, message: `${result.message} This could not be reported to the Mac.` };
  }
  return result;
}

/** An unknown error may quote what it worked on, so only its step is reported. */
function failureOf(error: unknown, step: string): HandoverResult {
  const known = error instanceof ExchangeFailure;
  return {
    status: "failed",
    steps: [],
    failedStep: known ? error.step : step,
    message: known ? error.message : "The command broke off with an unexpected error.",
  };
}

async function run(args: readonly string[], deps: ExchangeDeps): Promise<HandoverResult> {
  const [command, exchangeId = "", suffix = "", sha256 = "", ...rest] = args;
  const valid = /^[0-9a-f]{32}$/.test(exchangeId) && /^[0-9a-f]{8}$/.test(suffix);
  if (valid && rest.length === 0) {
    if (command === "request" && sha256 === "") return request(exchangeId, suffix, deps);
    if (command === "accept" && /^[0-9a-f]{64}$/.test(sha256)) {
      return accept(exchangeId, suffix, sha256, deps);
    }
  }
  throw new ExchangeFailure("input", USAGE);
}

/** Returns the exit code. */
export async function runTailnetExchange(
  args: readonly string[],
  deps: ExchangeDeps
): Promise<number> {
  const result = await run(args, deps).catch((error: unknown) =>
    failureOf(error, args[0] === "request" ? "key-pair" : "open")
  );
  const { status, steps, failedStep, message } = result;
  deps.print(JSON.stringify({ status, steps, failedStep, message }));
  return status === "published" || status === "ready" ? 0 : 1;
}

/** Git in `directory`, with its input on standard input. */
export function gitIn(directory: string): ExchangeDeps["git"] {
  return async (args, { env, input, timeoutMs }) => {
    try {
      const child = Bun.spawn(["git", ...args], {
        cwd: directory,
        env,
        stdin: new Blob([input]),
        stdout: "pipe",
        stderr: "ignore",
        timeout: timeoutMs,
      });
      const stdout = await new Response(child.stdout).text();
      const exitCode = await child.exited;
      return { exitCode, stdout, timedOut: child.signalCode !== null };
    } catch {
      // intentional-swallow: a program that is not there is a failed result, as in a shell.
      return { exitCode: 127, stdout: "", timedOut: false };
    }
  };
}

if (import.meta.main) {
  process.exitCode = await runTailnetExchange(process.argv.slice(2), {
    tailnet: realTailnetDeps(),
    joinTailnet,
    readFile: (path) => (existsSync(path) ? readFileSync(path, "utf8") : null),
    readInput: () => Bun.stdin.text(),
    git: gitIn(join(import.meta.dir, "../..")),
    print: (line) => console.log(line),
  });
}
