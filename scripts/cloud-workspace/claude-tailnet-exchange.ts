#!/usr/bin/env bun
/**
 * The cloud machine's side of the key handover. It has two ways in.
 *
 * On its own: the start hook runs `enroll` in the background when the machine has
 * no key. It publishes a request, waits for the Mac's answer on a second branch,
 * opens the key in memory and joins. What it did is in `enroll-status.json`.
 *
 *   bun scripts/cloud-workspace/claude-tailnet-exchange.ts enroll
 *
 * On request: Minsky on the Mac asks the worker to run these two commands
 * (`claude-tailnet-connect.ts`):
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
 * `enroll` and `accept` take one lock around the join, so only one of them joins.
 *
 * A private key and a code are in files that only their owner can read, until
 * they have been used. The Tailnet key is in no argument, no output, no commit
 * and no file of this script. Each command prints one line of JSON with status,
 * steps, failedStep and message, all of them fixed texts.
 */

import { createPublicKey } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ANSWER_POLL_MS,
  ANSWER_WAIT_MS,
  createExchangeId,
  createHandoverKeyPair,
  deviceSuffix,
  ENROLL_PUSH_WINDOW_MS,
  ENROLL_PUSH_LIMIT_MS,
  enrollBranch,
  type ExchangeSecret,
  HandoverRefusedError,
  type HandoverResult,
  openSecret,
  readEnrollAnswer,
  writeEnrollRequest,
  writeRequest,
  writeResult,
} from "@minsky/domain/session/cloud/key-handover";
import {
  exchangeBranch,
  JOIN_WAIT_MS,
} from "../../src/adapters/shared/commands/session/claude-tailnet-connect";
import {
  isTailnetRunning,
  joinTailnet,
  nameTailnetMachine,
  realTailnetDeps,
  type TailnetDeps,
  type TailnetResult,
} from "./claude-tailnet";

const LOCAL_GIT_LIMIT_MS = 10_000;
const PUSH_LIMIT_MS = ENROLL_PUSH_LIMIT_MS;
/** A look at GitHub, or the fetch of one commit without files. */
const REMOTE_READ_LIMIT_MS = 15_000;
const PUSH_RETRY_MS = 5_000;
const LOCK_POLL_MS = 500;
/** Above the longest a join may take, so an older lock was left behind by a killed process. */
const LOCK_STALE_MS = JOIN_WAIT_MS;
/** Fixed, so that the commit depends on its message only. */
const COMMIT_DATE = "2026-01-01T00:00:00Z";
const USAGE =
  "Usage: claude-tailnet-exchange.ts enroll, or " +
  "request <exchange id> <device suffix> < one-time code, or " +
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
const enrollKeyFile = (deps: ExchangeDeps) => join(deps.tailnet.stateDir, "enroll-key.pem");
const statusFile = (deps: ExchangeDeps) => join(deps.tailnet.stateDir, "enroll-status.json");
const lockFile = (deps: ExchangeDeps) => join(deps.tailnet.stateDir, "join.lock");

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

/** What every Git command gets: the push setting of a throwaway branch, and no Tailnet key. */
function gitEnvironment(deps: ExchangeDeps): TailnetDeps["env"] {
  const env = {
    ...deps.tailnet.env,
    MINSKY_SKIP_PREPUSH_TESTS: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_DATE: COMMIT_DATE,
    GIT_COMMITTER_DATE: COMMIT_DATE,
  };
  delete env["TS_AUTHKEY"];
  return env;
}

/**
 * Push `message` as a commit of its own: no parent, no files, not on the checkout's branch.
 * The same message makes the same commit, so a second push of it succeeds and changes nothing.
 */
async function publish(deps: ExchangeDeps, branch: string, message: string): Promise<void> {
  const env = gitEnvironment(deps);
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

function open(block: string, sha256: string, privateKey: string, exchangeId: string): string {
  try {
    return openSecret({ block, sha256 }, privateKey, exchangeId);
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
  let misnamed = false;
  try {
    const block = await deps.readInput();
    // Each key pair is for one try. It goes first, so a join that is killed leaves none behind.
    deps.tailnet.files.remove(stateFile(deps));
    const authKey = open(block, sha256, saved.privateKey, saved.exchangeId);
    result = await withJoinLock(deps, async () => {
      const { status, steps, failedStep, message } = await joinWith(deps, authKey, suffix);
      // The machine may have joined by itself, under a name that the Mac does not look for.
      misnamed = steps.includes("running") && !nameTailnetMachine(deps.tailnet, suffix);
      if (!misnamed) return { status, steps, failedStep, message };
      const reason = "This machine is on the Tailnet, but its name could not be set.";
      return { status: "failed", steps, failedStep: "join", message: reason };
    });
  } catch (error) {
    result = failureOf(error, "open");
  }
  if (onTailnet(result) && !misnamed) return result;
  try {
    await publish(deps, exchangeBranch(suffix, "result", exchangeId), writeResult(saved, result));
  } catch {
    // intentional-swallow: the failure of the join matters more, and the text says this too.
    return { ...result, message: `${result.message} This could not be reported to the Mac.` };
  }
  return result;
}

/** Who this machine asks as: its session's suffix, or a random one without a session id. */
function enrollIdentity({ env, hostSuffix }: TailnetDeps): {
  suffix: string;
  sessionId?: string;
} {
  const given = env["CLAUDE_CODE_REMOTE_SESSION_ID"]?.trim();
  if (!given) return { suffix: hostSuffix };
  // The machine knows its session as `cse_...`, the Mac as `session_...`.
  const sessionId = given.replace(/^cse_/, "session_");
  return { suffix: deviceSuffix(sessionId), sessionId };
}

/** The same message makes the same commit, so a push that only seemed to fail is no problem. */
async function publishRequest(deps: ExchangeDeps, branch: string, message: string): Promise<void> {
  const { now, sleep } = deps.tailnet;
  const deadline = now() + ENROLL_PUSH_WINDOW_MS;
  for (;;) {
    try {
      return await publish(deps, branch, message);
    } catch (error) {
      if (!(error instanceof ExchangeFailure) || now() >= deadline) throw error;
    }
    await sleep(PUSH_RETRY_MS);
  }
}

/** The message of the answer commit, or null if none came in time. */
async function waitForAnswer(deps: ExchangeDeps, branch: string): Promise<string | null> {
  const { now, sleep } = deps.tailnet;
  const env = gitEnvironment(deps);
  const git = (args: string[]) =>
    deps.git(args, { env, input: "", timeoutMs: REMOTE_READ_LIMIT_MS });
  const ref = `refs/heads/${branch}`;
  const read = async (): Promise<string | null> => {
    const listed = await git(["ls-remote", "origin", ref]);
    const id = listed.exitCode === 0 ? /^([0-9a-f]{40,64})\s/.exec(listed.stdout)?.[1] : undefined;
    if (id === undefined) return null;
    // An empty refmap: no ref of this checkout is made to point at the commit either.
    const fetch = ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--refmap="];
    if ((await git([...fetch, "origin", ref])).exitCode !== 0) return null;
    const commit = await git(["cat-file", "commit", id]);
    // The message follows the first empty line of a commit.
    const at = commit.stdout.indexOf("\n\n");
    return commit.exitCode === 0 && at >= 0 ? commit.stdout.slice(at + 2) : null;
  };
  const deadline = now() + ANSWER_WAIT_MS;
  for (;;) {
    const message = await read();
    if (message !== null) return message;
    if (now() >= deadline) return null;
    await sleep(ANSWER_POLL_MS);
  }
}

/** An attempt: false when it failed, also because the branch was already gone. */
async function deleteBranch(deps: ExchangeDeps, branch: string): Promise<boolean> {
  const args = ["push", "--quiet", "origin", `:refs/heads/${branch}`];
  const options = { env: gitEnvironment(deps), input: "", timeoutMs: PUSH_LIMIT_MS };
  try {
    return (await deps.git(args, options)).exitCode === 0;
  } catch {
    // intentional-swallow: told in the status, and the Mac removes old branches too.
    return false;
  }
}

/** Ask the Mac for a key, wait for it and join. See `key-handover.ts` for the messages. */
async function enroll(deps: ExchangeDeps): Promise<HandoverResult> {
  const { files, now, stateDir } = deps.tailnet;
  const steps: string[] = [];
  let step = "key-pair";
  let branches: { request: string; answer: string } | null = null;
  let answered = false;
  let result: HandoverResult;
  try {
    files.makePrivateDir(stateDir);
    // A pause keeps files, so an earlier run may have left these.
    files.remove(statusFile(deps));
    files.remove(enrollKeyFile(deps));
    if (isTailnetRunning(deps.tailnet)) {
      const message = "This machine is already connected to the Tailnet.";
      return { status: "ready", steps: ["running"], message };
    }

    const exchangeId = createExchangeId();
    const { suffix, sessionId } = enrollIdentity(deps.tailnet);
    const { publicKey, privateKey } = createHandoverKeyPair();
    files.writePrivate(enrollKeyFile(deps), privateKey);
    steps.push(step);

    step = "publish";
    branches = {
      request: enrollBranch({ suffix, exchangeId, kind: "request" }),
      answer: enrollBranch({ suffix, exchangeId, kind: "answer" }),
    };
    const createdAt = new Date(now()).toISOString();
    await publishRequest(
      deps,
      branches.request,
      writeEnrollRequest({ exchangeId, suffix, sessionId, publicKey, createdAt })
    );
    steps.push(step);

    step = "answer";
    const message = await waitForAnswer(deps, branches.answer);
    if (message === null) {
      throw new ExchangeFailure(step, "No answer came from the Mac in time");
    }
    answered = true;
    let answer;
    try {
      answer = readEnrollAnswer(message, exchangeId);
    } catch (error) {
      if (!(error instanceof HandoverRefusedError)) throw error;
      throw new ExchangeFailure(step, error.message);
    }
    steps.push(step);

    step = "open";
    const authKey = open(answer.block, answer.sha256, privateKey, exchangeId);
    // Gone before the join, so a join that is killed leaves none behind.
    files.remove(enrollKeyFile(deps));
    steps.push(step);

    step = "join";
    const joined = await withJoinLock(deps, () => joinWith(deps, authKey, suffix));
    result = {
      status: joined.status,
      steps: [...steps, ...joined.steps],
      failedStep: joined.failedStep,
      message: joined.message,
    };
  } catch (error) {
    result = { ...failureOf(error, step), steps };
  } finally {
    files.remove(enrollKeyFile(deps));
  }

  // The answer is of no use after one join, and without a join the request is of none either.
  const notes: string[] = [];
  if (branches && answered && !(await deleteBranch(deps, branches.answer))) {
    notes.push("The answer branch could not be deleted.");
  }
  if (branches && !onTailnet(result) && !(await deleteBranch(deps, branches.request))) {
    notes.push("The request branch could not be deleted, or was already gone.");
  }
  return { ...result, message: [result.message, ...notes].join(" ") };
}

/** For whoever looks later: the command runs in the background, so its output may be missed. */
function writeStatus(deps: ExchangeDeps, result: HandoverResult): void {
  const { status, steps, failedStep, message } = result;
  try {
    deps.tailnet.files.remove(statusFile(deps));
    deps.tailnet.files.writePrivate(
      statusFile(deps),
      JSON.stringify({ status, steps, failedStep, message })
    );
  } catch {
    // intentional-swallow: the result is printed too, and the join does not depend on this file.
  }
}

/** True when the machine is on the Tailnet, whether or not Minsky answered. */
const onTailnet = ({ steps }: HandoverResult) =>
  steps.includes("join") || steps.includes("running");

/** One join at a time: a second one waits, and then finds the daemon running. */
async function withJoinLock<T>(deps: ExchangeDeps, join: () => Promise<T>): Promise<T> {
  const { files, now, sleep, stateDir } = deps.tailnet;
  const path = lockFile(deps);
  files.makePrivateDir(stateDir);
  const started = now();
  for (;;) {
    try {
      // Fails when the file is there, so only one process can make it.
      files.writePrivate(path, String(now()));
      break;
    } catch {
      // intentional-swallow: the other join holds it; an old one is removed below.
    }
    const taken = Number.parseInt(deps.readFile(path) ?? "", 10);
    // A file that cannot be read yet counts from when this wait began.
    if (now() - (Number.isNaN(taken) ? started : taken) >= LOCK_STALE_MS) files.remove(path);
    if (now() - started >= 2 * LOCK_STALE_MS) {
      throw new ExchangeFailure("join", "The lock on the join could not be taken");
    }
    await sleep(LOCK_POLL_MS);
  }
  try {
    return await join();
  } finally {
    files.remove(path);
  }
}

function joinWith(deps: ExchangeDeps, authKey: string, suffix: string): Promise<TailnetResult> {
  return deps.joinTailnet({
    ...deps.tailnet,
    env: { ...deps.tailnet.env, TS_AUTHKEY: authKey },
    hostSuffix: suffix,
  });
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
  if (command === "enroll" && args.length === 1) {
    const result = await enroll(deps);
    writeStatus(deps, result);
    return result;
  }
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
