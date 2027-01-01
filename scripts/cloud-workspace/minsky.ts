#!/usr/bin/env bun
/**
 * Call one of Minsky's tools on the Mac from a cloud machine (mt#7148).
 *
 *   minsky.ts <tool> '<json>'
 *   minsky.ts <tool> --args-file <path>
 *   minsky.ts --list
 *
 * The address of the private Cockpit is in MINSKY_CLOUD_COCKPIT_URL, or given with
 * `--cockpit <url>`. Exit codes: 0 done, 1 refused (the reason on stderr), 2 not connected or
 * no address.
 *
 * No installed package: a new machine has none.
 */

import { readFileSync } from "node:fs";

import {
  CLOUD_WORKER_TOOLS,
  CLOUD_WORKER_TOOLS_PATH,
} from "../../packages/domain/src/session/cloud/worker-tools";
import { isTailnetRunning, LOCAL_PROXY, realTailnetDeps } from "./claude-tailnet";

/** Longer than the longest wait of a tool, 30 minutes for a review. */
export const CALL_LIMIT_MS = 35 * 60_000;

const DONE = 0;
const REFUSED = 1;
const NOT_CONNECTED = 2;

const USAGE =
  "Usage: minsky.ts <tool> '<json>' | <tool> --args-file <path> | --list [--cockpit <url>]";

export interface MinskyCommandDeps {
  env: Record<string, string | undefined>;
  fetch(url: string, init: RequestInit & { proxy: string; timeout: false }): Promise<Response>;
  /** Whether this machine is on the private network. */
  isConnected(): boolean;
  readFile(path: string): string;
  out(line: string): void;
  err(line: string): void;
}

/** The value after `name`, taken out of `argv`; null when `name` has none. */
function option(argv: string[], name: string): string | null | undefined {
  const at = argv.indexOf(name);
  if (at === -1) return undefined;
  const value = argv.splice(at, 2)[1];
  return value === undefined || value.startsWith("--") ? null : value;
}

/** The arguments as an object, or null when they cannot be read. */
function argumentsOf(deps: MinskyCommandDeps, json: string | undefined, file: string | undefined) {
  try {
    const value: unknown = JSON.parse(file === undefined ? (json ?? "{}") : deps.readFile(file));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
  } catch {
    // intentional-swallow: the caller says that the arguments cannot be read.
    return null;
  }
}

/** Print what the Cockpit answered and give the exit code. */
async function report(deps: MinskyCommandDeps, response: Response): Promise<number> {
  let body: { ok?: unknown; text?: unknown; error?: unknown } | null;
  try {
    body = (await response.json()) as typeof body;
  } catch {
    // intentional-swallow: an answer without JSON is named by its status below.
    body = null;
  }
  if (body?.ok === true) {
    deps.out(String(body.text ?? ""));
    return DONE;
  }
  if (typeof body?.error === "string") {
    deps.err(body.error);
    return REFUSED;
  }
  deps.err(`The Cockpit did not take the call (HTTP ${response.status}).`);
  // Without JSON, a server's error is the proxy's: the Cockpit was not reached.
  return response.status >= 500 ? NOT_CONNECTED : REFUSED;
}

export async function runMinskyCommand(args: string[], deps: MinskyCommandDeps): Promise<number> {
  const argv = [...args];
  if (argv.includes("--list")) {
    deps.out(CLOUD_WORKER_TOOLS.join("\n"));
    return DONE;
  }
  const given = option(argv, "--cockpit");
  const file = option(argv, "--args-file");
  const [tool, json, ...more] = argv;
  if (given === null || file === null || tool === undefined || more.length > 0) {
    deps.err(USAGE);
    return REFUSED;
  }
  const parsed = argumentsOf(deps, json, file);
  if (parsed === null) {
    deps.err("The arguments must be one JSON object.");
    return REFUSED;
  }
  const cockpit = given ?? deps.env["MINSKY_CLOUD_COCKPIT_URL"];
  if (!cockpit) {
    deps.err(
      "The Cockpit's address is not known: set MINSKY_CLOUD_COCKPIT_URL or add --cockpit <url>."
    );
    return NOT_CONNECTED;
  }

  const address = `${cockpit.replace(/\/+$/, "")}${CLOUD_WORKER_TOOLS_PATH}${encodeURIComponent(tool)}`;
  let response: Response;
  try {
    response = await deps.fetch(address, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ args: parsed, session: deps.env["CLAUDE_CODE_REMOTE_SESSION_ID"] }),
      proxy: `http://${LOCAL_PROXY}`,
      // Bun's own limit of 5 minutes is off; the signal is the limit.
      timeout: false,
      signal: AbortSignal.timeout(CALL_LIMIT_MS),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      deps.err("No answer within 35 minutes. The call may have worked; look before you repeat it.");
      return REFUSED;
    }
    // intentional-swallow: the error says less than the sentence.
    deps.err(
      deps.isConnected()
        ? "The Cockpit did not answer: the Mac may be off or asleep, so try again later. A call that writes may have worked."
        : "This machine is not on the private network: connect it as docs/claude-cloud-environment.md says, then repeat."
    );
    return NOT_CONNECTED;
  }
  return await report(deps, response);
}

if (import.meta.main) {
  process.exitCode = await runMinskyCommand(process.argv.slice(2), {
    env: process.env,
    fetch: (url, init) => fetch(url, init),
    isConnected: () => isTailnetRunning(realTailnetDeps()),
    readFile: (path) => readFileSync(path, "utf8"),
    out: (line) => void process.stdout.write(`${line}\n`),
    err: (line) => void process.stderr.write(`${line}\n`),
  });
}
