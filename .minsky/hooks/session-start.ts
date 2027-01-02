#!/usr/bin/env bun
// SessionStart hook: record this conversation's identity, after a compaction
// hand the chat its goal and limits again, then bootstrap the remote session
// environment and join it to the private Tailnet (the last two only in
// remote/web sessions). On a machine with no Tailnet key it says nothing of the
// connection: the hook for messages asks for one (`cloud-reconnect.ts`).

import { dirname, isAbsolute, join } from "path";
import { type TailnetResult } from "../../scripts/cloud-workspace/claude-tailnet";
import { GENERATED_FILES_CURRENT } from "../../src/hooks/compile-after-move";
import { type ExecResult, execSync, readInput, writeOutput } from "./types";
import {
  resolveHarness,
  writeConversationMapping,
  type ResolvedHarness,
} from "../../packages/shared/src/conversation-pid-map";

interface StartInput {
  session_id?: string;
  source?: string;
  transcript_path?: string;
  agent_id?: string;
}

/** The hook's input. It can be read once only, so both users below are handed it. */
async function readStartInput(): Promise<StartInput | null> {
  try {
    return await readInput<StartInput>();
  } catch {
    // intentional-swallow: without input there is no chat to record and none
    // to hand anything; the remote bootstrap below needs no input.
    return null;
  }
}

/**
 * mt#3900: record `<harness pid> → conversation id` so the MCP stdio proxy can
 * attribute calls to the CURRENT conversation.
 *
 * The proxy reads `CLAUDE_CODE_SESSION_ID` once at spawn, and `/clear`, resume
 * and fork all change the conversation WITHOUT respawning MCP servers — so
 * without this the proxy keeps stamping the pre-switch conversation onto every
 * tool call, and presence claims record an agent's own work under a stranger's
 * id. ADR-006 §Layer 3 names this hook as the remedy.
 *
 * Runs BEFORE the remote-only guard below on purpose: this is needed in LOCAL
 * sessions, which is where `/clear` happens. Placing it after the guard would
 * make it dead code in the only environment it matters for.
 *
 * Fires on every `source` (`startup`, `resume`, `clear`, `compact`, `fork`)
 * rather than filtering to the switch-shaped ones — filtering is how the next
 * switch mode gets missed, and rewriting an unchanged value costs nothing.
 *
 * Never throws and never blocks: a hook must not fail the event it observes.
 */
export interface RecordConversationMappingDeps {
  resolveHarness?: () => ResolvedHarness | null;
  writeMapping?: (harnessPid: number, conversationId: string, source?: string) => boolean;
}

export function recordConversationMapping(
  input: StartInput | null,
  deps: RecordConversationMappingDeps = {}
): boolean {
  try {
    const conversationId = input?.session_id;
    if (typeof conversationId !== "string" || conversationId.length === 0) return false;

    const findHarness = deps.resolveHarness ?? resolveHarness;
    const writeMapping = deps.writeMapping ?? writeConversationMapping;

    // mt#7161: only Claude Code uses the `<claude-pid> -> conversationId` map.
    // A start hook running inside Antigravity (`agy` or desktop app) stops at
    // that client in the process tree and must never write an entry for an
    // ancestor `claude` process.
    const found = findHarness();
    if (!found || found.harness !== "claude-code") return false;

    return writeMapping(found.pid, conversationId, input?.source);
  } catch {
    // intentional-swallow: identity recording is best-effort. A failure means
    // the proxy falls back to the spawn-time env value — the pre-mt#3900
    // behavior — which is degraded but never wrong-by-fabrication.
    return false;
  }
}

/**
 * After a compaction, hand the chat its goal, limits and the person's own words
 * (`compaction-note-context.ts`). Before the remote-only guard, like the
 * mapping above: compactions happen in local chats.
 *
 * Never throws and never blocks: a start with nothing added is the fallback.
 * Off: `MINSKY_HOOK_OVERRIDE=compaction-note-context` (or `all`), read here.
 */
async function compactionContext(input: StartInput | null): Promise<string | null> {
  if (input?.source !== "compact") return null;
  const off = (process.env["MINSKY_HOOK_OVERRIDE"] ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase());
  if (off.includes("compaction-note-context") || off.includes("all")) return null;
  try {
    // Loaded only here: every other start has no use for the note's code.
    const { compactionNoteContext } = await import("./compaction-note-context");
    const output = await compactionNoteContext(input);
    return output?.hookSpecificOutput?.additionalContext ?? null;
  } catch {
    // intentional-swallow: the module logs its own failures. One that it could
    // not log (it did not load) must still leave the chat a normal start.
    return null;
  }
}

export interface CloudBootstrapDeps {
  exec(command: string[], timeoutMs: number): ExecResult;
  joinTailnet(): Promise<TailnetResult>;
  env: Record<string, string | undefined>;
}

const realCloudDeps: CloudBootstrapDeps = {
  exec: (command, timeout) => execSync(command, { timeout }),
  // Loaded only here: a local start has no use for the Tailnet code.
  joinTailnet: async () =>
    (await import("../../scripts/cloud-workspace/claude-tailnet")).joinTailnet(),
  env: process.env,
};

/**
 * The Bun that CI uses (`bun-version` in `.github/workflows/ci.yml`, compared by
 * `session-start.test.ts`), with the checksum of `bun-linux-x64.zip` from the
 * release's own list, SHASUMS256.txt. Change both together.
 */
export const CLOUD_BUN = {
  version: "1.5.0",
  sha256: "a88270d43012c3dd0bf41f1977af753851c383b179c889ae1dba822c43533b8e",
} as const;

// Together with the Tailnet's own limits these stay below the 600 seconds that
// Claude Code gives this hook, with room for the lookup after a compaction.
// `claude-tailnet.test.ts` adds them up.
const BUN_INSTALL_LIMIT_MS = 180_000;
const DOWNLOAD_LIMIT_MS = 30_000;
const LOCAL_COMMAND_LIMIT_MS = 5_000;

function outcome(result: ExecResult): string {
  return result.timedOut ? "it reached its time limit" : `exit code ${result.exitCode}`;
}

interface InstallStep {
  name: string;
  command: string[];
  limitMs?: number;
  /** Whether the output is right, for a step where a normal exit alone says too little. */
  accepts?: (stdout: string) => boolean;
}

/** Runs the steps up to the first that fails, and says which one that was and how it ended. */
function firstFailure(deps: CloudBootstrapDeps, steps: InstallStep[]): string | null {
  for (const { name, command, limitMs = LOCAL_COMMAND_LIMIT_MS, accepts } of steps) {
    const result = deps.exec(command, limitMs);
    if (result.exitCode !== 0) return `${name}, ${outcome(result)}`;
    if (accepts?.(result.stdout) === false) return `${name}, unexpected output`;
  }
  return null;
}

/**
 * Bring Bun to the version that CI uses. The provider's image has a version of its
 * own, and with an older one tests fail that pass in CI, so every push is refused.
 */
function bunFailure(deps: CloudBootstrapDeps): string | null {
  const { version, sha256 } = CLOUD_BUN;
  const printed = (command: string[]) => deps.exec(command, LOCAL_COMMAND_LIMIT_MS).stdout.trim();
  if (printed(["bun", "--version"]) === version) return null;

  const missing = (reason: string) => `Bun ${version} is missing (${reason}). Pushes may fail.`;
  const present = printed(["which", "bun"]);
  if (!isAbsolute(present)) return missing("no place found for it");

  // Unpacked beside the present one, so that the last step is a rename: a program that starts
  // meanwhile finds the old Bun or the new one, never a part of a file.
  const folder = join(dirname(present), `.bun-${version}`);
  const archive = join(folder, "bun.zip");
  const program = join(folder, "bun");
  const url = `https://github.com/oven-sh/bun/releases/download/bun-v${version}/bun-linux-x64.zip`;
  const failure = firstFailure(deps, [
    {
      name: "download",
      command: ["curl", "-fsSL", "--create-dirs", "-o", archive, url],
      limitMs: DOWNLOAD_LIMIT_MS,
    },
    {
      name: "checksum",
      command: ["sha256sum", archive],
      accepts: (stdout) => stdout.startsWith(`${sha256} `),
    },
    { name: "unpack", command: ["unzip", "-qjo", archive, "bun-linux-x64/bun", "-d", folder] },
    {
      name: "first run",
      command: [program, "--version"],
      accepts: (stdout) => stdout.trim() === version,
    },
    { name: "install", command: ["mv", "-f", program, present] },
  ]);
  deps.exec(["rm", "-rf", folder], LOCAL_COMMAND_LIMIT_MS);
  return failure === null ? null : missing(failure);
}

/** Install Gitleaks for secret scanning (the pre-commit hook needs it). */
function gitleaksFailure(deps: CloudBootstrapDeps): string | null {
  if (deps.exec(["which", "gitleaks"], LOCAL_COMMAND_LIMIT_MS).exitCode === 0) return null;
  const GITLEAKS_VERSION = "8.21.2";
  const url = `https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz`;
  const archive = "/tmp/gitleaks.tar.gz";
  const failure = firstFailure(deps, [
    {
      name: "download",
      command: ["curl", "-fsSL", "-o", archive, url],
      limitMs: DOWNLOAD_LIMIT_MS,
    },
    { name: "unpack", command: ["tar", "xzf", archive, "-C", "/tmp", "gitleaks"] },
    { name: "install", command: ["mv", "/tmp/gitleaks", "/usr/local/bin/gitleaks"] },
  ]);
  deps.exec(["rm", "-f", archive], LOCAL_COMMAND_LIMIT_MS);
  if (failure === null) return null;
  return `Gitleaks could not be installed (${failure}). The commit hook needs it.`;
}

/**
 * Prepare a cloud machine and say what the worker has to know: every step that
 * failed, and whether live Minsky can be reached. Command output is not
 * repeated, because it may quote the environment. Never throws.
 */
export async function bootstrapCloudMachine(
  deps: CloudBootstrapDeps = realCloudDeps
): Promise<string> {
  const lines: string[] = [];

  // First, because everything below runs with it.
  const bun = bunFailure(deps);
  if (bun !== null) lines.push(bun);

  // At every start, because a machine may start from an older saved state than its checkout. The
  // packages are then behind, and so are the generated files that are not in Git (`.agents/`),
  // which the commit hook refuses. The install's `prepare` script makes those again.
  const install = deps.exec(["bun", "install"], BUN_INSTALL_LIMIT_MS);
  if (install.exitCode !== 0) {
    lines.push(`\`bun install\` failed (${outcome(install)}). Tests and commit hooks need it.`);
  } else if (!`${install.stdout}${install.stderr}`.includes(GENERATED_FILES_CURRENT)) {
    lines.push("`bun install` left generated files old. Commits may fail.");
  }

  const gitleaks = gitleaksFailure(deps);
  if (gitleaks !== null) lines.push(gitleaks);

  try {
    const tailnet = await deps.joinTailnet();
    const id = deps.env["CLAUDE_CODE_REMOTE_SESSION_ID"];
    // Without a key the hook for messages asks Claude to fetch one (`cloud-reconnect.ts`).
    if (tailnet.status !== "no-key" || !id) lines.push(tailnet.message);
  } catch {
    // The error is not passed on: this step works with a key.
    lines.push("The Tailnet step broke off with an error, so live Minsky is not available.");
  }
  return lines.join("\n");
}

/**
 * What Claude Code passes on of one hook's text, in characters. Of a longer text
 * it passes on only the start (code.claude.com/docs/en/hooks).
 */
const HOOK_TEXT_LIMIT = 10_000;
const BETWEEN = "\n\n";

/**
 * All text for the chat's start. A hook may print one JSON object, so it is
 * joined here. The compaction text comes first and is never cut: it may use most
 * of the limit (`TEXT_LIMIT` in `after-compaction.ts`), and the cloud text gets
 * the room that is left. A bootstrap that breaks costs neither.
 */
export async function startContext(
  env: Record<string, string | undefined>,
  compaction: () => Promise<string | null>,
  bootstrap: () => Promise<string>
): Promise<string | null> {
  const note = await compaction();
  // Only in remote (web) sessions
  if (env["CLAUDE_CODE_REMOTE"] !== "true") return note;

  let cloud: string;
  try {
    cloud = await bootstrap();
  } catch {
    // The error is not passed on: it may quote the environment.
    cloud =
      "This cloud machine could not be prepared: the start hook broke off with an error, " +
      "so live Minsky is not available.";
  }
  if (!note) return cloud.slice(0, HOOK_TEXT_LIMIT) || null;
  const room = Math.max(0, HOOK_TEXT_LIMIT - note.length - BETWEEN.length);
  return [note, cloud.slice(0, room)].filter(Boolean).join(BETWEEN);
}

async function main(): Promise<void> {
  const input = await readStartInput();
  recordConversationMapping(input);
  const additionalContext = await startContext(
    process.env,
    () => compactionContext(input),
    async () => {
      const projectDir = process.env["CLAUDE_PROJECT_DIR"];
      if (projectDir) process.chdir(projectDir);
      return bootstrapCloudMachine();
    }
  );
  if (additionalContext === null) return;
  // Resolved once the text has left this process, because the exit below drops what has not.
  await new Promise<void>((written) => {
    writeOutput(
      { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext } },
      { writeImpl: (text) => process.stdout.write(text, () => written()) }
    );
  });
}

if (import.meta.main) {
  try {
    await main();
  } catch {
    // intentional-swallow: a start hook that fails must still leave the chat a normal start.
  } finally {
    // Not left to the runtime, which waits for everything that is still open. A database
    // lookup that was given up after its five seconds may stay open much longer, and the
    // chat would wait with it. The Tailnet daemon has a session of its own and goes on.
    process.exit(0);
  }
}
