#!/usr/bin/env bun
/** Local tray child. Never writes quota rows. stdout is a fixed status only for operator actions. */
import {
  fsyncSync,
  openSync,
  closeSync,
  writeFileSync,
  renameSync,
  constants,
  lstatSync,
  realpathSync,
  mkdirSync,
  opendirSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  cacheIdentity,
  classifyCommand,
  confirmedRefresh,
  decideRefresh,
  demandWaitReason,
  nextEligibleAt,
  DAY_MS,
  REFRESH_VERSION,
} from "../packages/domain/src/capacity/claude-refresh";
import { createClaudeConfigReader } from "../packages/domain/src/capacity/local-sources";
import { nodeLocalFs } from "../packages/domain/src/capacity/live";
import { ASSESSMENT_HORIZON_MS } from "../packages/domain/src/capacity/provider-assessment";
import { refreshLedgerSchema } from "../packages/domain/src/capacity/refresh-ledger";
import { resolveClaudeJsonPath } from "../packages/domain/src/mcp/claude-code-paths";
import { enrollment, readMarker } from "../src/commands/ops/conductor-marker";
import { holdOpsLock } from "./capacity-ops-lock";

const home = homedir();
const dir = join(home, ".local/state/minsky/conductor");
const cwd = join(dir, "usage-client");
const FILE = "claude-refresh.json";
const target = join(dir, FILE);
const stateSchema = refreshLedgerSchema;
type State = z.infer<typeof stateSchema>;

// Never replace an unreadable or corrupt ledger with fresh budget.
function readState() {
  const raw = readMarker(FILE);
  if (raw !== null) return stateSchema.parse(JSON.parse(raw));
  if (lstatSync(target, { throwIfNoEntry: false })) throw new Error("unsafe-ledger");
  return null;
}
function persist(state: State) {
  const temp = `${target}.${crypto.randomUUID()}`;
  const data = JSON.stringify(stateSchema.parse(state));
  if (Buffer.byteLength(data) > 8192) throw new Error("state-limit");
  const fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, target);
  const directory = openSync(dir, constants.O_RDONLY);
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}
function report(state: State, extra: Record<string, unknown> = {}) {
  const { enabled, halted, outcome, gate, checkedAt, observedAt } = state;
  console.log(
    JSON.stringify({
      enabled,
      halted,
      outcome,
      gate,
      checkedAt,
      observedAt,
      attempts24h: state.attempts.filter((t) => t > Date.now() - DAY_MS).length,
      ...extra,
    })
  );
}
function enrolledPin(): State["pin"] {
  const marker = enrollment.parse(JSON.parse(readMarker() ?? "null"));
  if (!("pin" in marker) || marker.pin[2] !== REFRESH_VERSION) throw new Error("not-enrolled");
  return [marker.pin[0], marker.pin[1], REFRESH_VERSION];
}
function binary(pin: State["pin"]) {
  const path = realpathSync(pin[0]);
  const stat = lstatSync(path);
  if (
    !stat.isFile() ||
    stat.mode & 0o022 ||
    pin[1] !== [stat.dev, stat.ino, stat.size, Math.floor(stat.mtimeMs / 1000)].join("-")
  )
    throw new Error("client-changed");
  return path;
}
function checkWorkDir() {
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const info = lstatSync(cwd);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077) return false;
  const handle = opendirSync(cwd);
  try {
    return !handle.readSync();
  } finally {
    handle.closeSync();
  }
}
async function identity() {
  const reader = createClaudeConfigReader({
    configPath: resolveClaudeJsonPath({}, home),
    fs: nodeLocalFs,
  });
  const data = await reader.read(AbortSignal.timeout(3000));
  return cacheIdentity(data, Date.now());
}

// Inspect only the mtime of regular direct project logs. A scan cannot read
// transcript content, store names, descend into linked directories or launch a job.
function latestActivity(after: number, now: number) {
  const root = join(home, ".claude");
  const projects = join(root, "projects");
  if (
    !lstatSync(root, { throwIfNoEntry: false })?.isDirectory() ||
    !lstatSync(projects, { throwIfNoEntry: false })?.isDirectory()
  )
    return 0;
  const top = opendirSync(projects);
  let remaining = 8192;
  try {
    while (remaining-- > 0) {
      const project = top.readSync();
      if (!project) break;
      if (!project.isDirectory()) continue;
      const path = join(projects, project.name);
      if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) continue;
      const files = opendirSync(path);
      try {
        while (remaining-- > 0) {
          const file = files.readSync();
          if (!file) break;
          if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
          const stat = lstatSync(join(path, file.name), { throwIfNoEntry: false });
          if (stat?.isFile() && stat.mtimeMs > after && stat.mtimeMs <= now) return stat.mtimeMs;
        }
      } finally {
        files.closeSync();
      }
    }
  } finally {
    top.closeSync();
  }
  return 0;
}

const signedIn = z.object({
  loggedIn: z.literal(true),
  authMethod: z.literal("claude.ai"),
  apiProvider: z.literal("firstParty"),
});
const usage = [
  "-p",
  "--output-format",
  "json",
  "--no-session-persistence",
  "--setting-sources",
  "",
  "--strict-mcp-config",
  "--tools",
  "",
  "--max-turns",
  "0",
  "--model",
  "ai-usage-no-model",
  "--settings",
  '{"disableAllHooks":true}',
  "/usage",
];
// The gate cannot exec on EOF. Persist the actual client PID before the only
// write that permits exec. Both execs replace the gate without changing PID.
// Suppress the shell's additions to the client environment as well.
const gateScript =
  'read -r permit && [ "$permit" = go ] || exit 1; exec /usr/bin/env -i "HOME=$HOME" "PATH=$PATH" "USER=$USER" "$@" </dev/null';
const MAX_OUTPUT = 128 * 1024;
function requireExited(pid: number) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    throw error;
  }
  // A reused PID may delay recovery. Never guess or kill an unknown process.
  throw new Error("client-busy");
}
// Ops deliberately strips USER. Bun's userInfo() can report "unknown" in
// this environment, which silently selects an unsigned Claude profile.
const MAX_LOGIN_BYTES = 1024;
type LoginLookup = () => { success: boolean; stdout: Uint8Array };
const lookupLogin: LoginLookup = () =>
  Bun.spawnSync(["/usr/bin/id", "-un"], {
    env: { PATH: "/usr/bin:/bin" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 2000,
    killSignal: "SIGKILL",
    maxBuffer: MAX_LOGIN_BYTES,
  });
function effectiveLogin(lookup: LoginLookup): string | null {
  try {
    const result = lookup();
    if (!result.success || result.stdout.byteLength > MAX_LOGIN_BYTES) return null;
    const line = new TextDecoder("utf-8", { fatal: true }).decode(result.stdout);
    if (!line.endsWith("\n")) return null;
    const login = line.slice(0, -1);
    return !login || login.trim() !== login || /\p{Cc}/u.test(login) ? null : login;
  } catch {
    // intentional-swallow: treat spawn and decoding failures as a closed auth gate.
    return null;
  }
}

async function command(
  state: State,
  path: string,
  login: string,
  args: string[],
  timeout: number
): Promise<unknown> {
  const child = Bun.spawn(["/bin/sh", "-c", gateScript, "claude-gate", path, ...args], {
    cwd,
    env: {
      HOME: home,
      USER: login,
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin",
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    timeout,
    killSignal: "SIGKILL",
  });
  try {
    persist({ ...state, halted: "incomplete", clientPid: child.pid });
    child.stdin.write("go\n");
    child.stdin.end();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of child.stdout) {
      size += chunk.byteLength;
      if (size > MAX_OUTPUT) throw new Error("output-limit");
      chunks.push(chunk);
    }
    if ((await child.exited) !== 0) return null;
    return JSON.parse(Buffer.concat(chunks).toString());
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child.exited;
  }
}
function stop(state: State, halted: NonNullable<State["halted"]>) {
  persist({ ...state, halted });
  process.exitCode = 1;
}
// What one pass concluded. Only a request reports it; scheduled ticks ignore it.
// `reason` and `earliestAt` are fixed codes and a timestamp, never provider text.
interface Outcome {
  result: "refreshed" | "unchanged" | "current" | "waiting" | "halted";
  reason?: string;
  earliestAt?: number;
  observedAt?: number;
  /** True only when this request ran the usage command. */
  launched?: boolean;
}
// "current" is evidence inside the same horizon assessment uses; anything else is a wait.
function waitOutcome(fetched: number, now: number, earliestAt: number): Outcome {
  const fresh = demandWaitReason(fetched, now, ASSESSMENT_HORIZON_MS) === "fresh-evidence";
  return {
    result: fresh ? "current" : "waiting",
    reason: fresh ? "fresh-evidence" : "interval",
    earliestAt,
    observedAt: fetched,
  };
}
const REREAD = "Re-read placement with: minsky observability capacity assess anthropic";

// `demand` marks an explicit local request. It shares every check below with the
// scheduled tick and differs only in the spacing rule: no activity scan, five minutes.
async function tick(
  state: State,
  args: string[],
  lookup: LoginLookup,
  demand = false
): Promise<Outcome> {
  const halt = (from: State, code: NonNullable<State["halted"]>): Outcome => {
    stop(from, code);
    return { result: "halted", reason: code };
  };
  let client: string;
  try {
    if (
      JSON.stringify(args) !== JSON.stringify(state.pin) ||
      JSON.stringify(enrolledPin()) !== JSON.stringify(args)
    )
      return halt(state, "client-changed");
    client = binary(state.pin);
  } catch {
    return halt(state, "client-changed");
  }
  const before = await identity().catch(() => null);
  if (!before) return halt(state, "invalid-cache");
  if (before.account !== state.account) return halt(state, "account-changed");
  const now = Date.now();
  const observedAt = Math.max(before.fetched, state.observedAt);
  let activity = 0;
  if (!demand) {
    try {
      activity = latestActivity(Math.max(observedAt, ...state.attempts), now);
    } catch {
      // intentional-swallow: an unreadable activity signal can only defer to the hourly heartbeat.
    }
  }
  const gate = decideRefresh(state, observedAt, activity, now, demand);
  if (gate === "clock") return halt(state, "clock");
  const attempts = state.attempts.filter((t) => t > now - DAY_MS);
  // Ledger enums predate "demand"; a launched request is stored as "none" so older
  // helpers still accept the file.
  const stored = gate === "demand" ? "none" : gate;
  state = { ...state, attempts, observedAt, checkedAt: now, gate: stored };
  if (gate === "cap" || gate === "backoff" || gate === "wait") {
    // A refused request leaves the ledger byte-for-byte as it found it.
    if (!demand) persist(state);
    const earliestAt = nextEligibleAt(state, observedAt, demand ? "demand" : "idle", now);
    if (gate === "wait") return waitOutcome(before.fetched, now, earliestAt);
    return { result: "waiting", reason: gate, earliestAt, observedAt: before.fetched };
  }
  if (!checkWorkDir()) return halt(state, "unsafe-directory");
  const login = effectiveLogin(lookup);
  if (!login) return halt(state, "auth");
  // Persist an interrupted-attempt halt before starting either client command.
  // A crash between launch and attestation must never permit automatic retries.
  const checking = { ...state, attempts: [...attempts, now] };
  if (
    !signedIn.safeParse(await command(checking, client, login, ["auth", "status", "--json"], 5000))
      .success
  )
    return halt(checking, "auth");
  // Login may have changed, or another client may have refreshed while the
  // preflight was running. Never launch against a stale eligibility decision.
  const current = await identity().catch(() => null);
  if (!current) return halt(checking, "invalid-cache");
  if (current.account !== state.account) return halt(checking, "account-changed");
  const started = Date.now();
  if (started < now || started - now > 10_000) return halt(checking, "clock");
  if (current.fetched > before.fetched) {
    const advanced: State = {
      ...checking,
      gate: "wait",
      observedAt: Math.max(observedAt, current.fetched),
      checkedAt: started,
    };
    persist(advanced);
    return waitOutcome(
      current.fetched,
      started,
      nextEligibleAt(advanced, advanced.observedAt, "demand", started)
    );
  }
  if (current.fetched < before.fetched) return halt(checking, "invalid-cache");
  if (binary(state.pin) !== client) return halt(checking, "client-changed");
  const reserved = { ...state, attempts: [...attempts, started], checkedAt: started };
  const result = await command(reserved, client, login, usage, 15000);
  if (classifyCommand(result) !== "local") return halt(reserved, "unexpected-command");
  const after = await identity().catch(() => null);
  if (!after) return halt(reserved, "invalid-cache");
  const finished = Date.now();
  const outcome = confirmedRefresh(before, after, started, finished);
  if (outcome === "clock" || outcome === "account-changed") return halt(reserved, outcome);
  const done: State = {
    ...reserved,
    checkedAt: finished,
    outcome,
    failures: outcome === "unchanged" ? Math.min(10, state.failures + 1) : 0,
    observedAt: Math.max(observedAt, after.fetched),
  };
  persist(done);
  return {
    result: outcome,
    earliestAt: nextEligibleAt(done, done.observedAt, "demand", finished),
    observedAt: done.observedAt,
    launched: true,
  };
}

function isLockBusy(error: unknown) {
  const { code, message } = error as { code?: unknown; message?: unknown };
  return (
    (typeof code === "string" && code.startsWith("SQLITE_BUSY")) ||
    (typeof message === "string" && /locked|busy/i.test(message))
  );
}

// One explicit request on the scheduled path's protections. It takes no pin,
// binary or path: identity comes from the ledger and the Ops enrollment. A held
// lock or a live client means another check is in flight, so it never launches.
async function request(args: string[], lookup: LoginLookup) {
  if (args.length) throw new Error("arguments");
  const inFlight = () =>
    console.log(JSON.stringify({ result: "in-flight", guidance: `A check is running. ${REREAD}` }));
  try {
    holdOpsLock("claude-refresh");
  } catch (error) {
    if (!isLockBusy(error)) throw error;
    return inFlight();
  }
  const prior = readState();
  if (!prior) return console.log(JSON.stringify({ result: "not-enrolled" }));
  if (prior.clientPid !== undefined) {
    try {
      requireExited(prior.clientPid);
    } catch {
      // intentional-swallow: a live or unverifiable client means a check may be running.
      return inFlight();
    }
    delete prior.clientPid;
  }
  if (!prior.enabled) return console.log(JSON.stringify({ result: "disabled", guidance: REREAD }));
  if (prior.halted) {
    process.exitCode = 1;
    return console.log(
      JSON.stringify({ result: "halted", reason: prior.halted, guidance: REREAD })
    );
  }
  const outcome = await tick(prior, prior.pin, lookup, true);
  if (outcome.result === "halted") process.exitCode = 1;
  const latest = readState() ?? prior;
  // Describe this request only. The ledger's own gate and outcome belong to an earlier
  // check and would read as this request's answer, so they are never echoed here.
  const { launched, ...answer } = outcome;
  console.log(
    JSON.stringify({
      ...answer,
      ...(launched ? { outcome: outcome.result, checkedAt: latest.checkedAt } : {}),
      attempts24h: latest.attempts.filter((t) => t > Date.now() - DAY_MS).length,
      guidance: REREAD,
    })
  );
}

export async function runRefresh(argv: string[], lookup: LoginLookup) {
  const [mode, ...args] = argv;
  if (mode === "--status") {
    const state = readState();
    if (state) report(state);
    else console.log('{"enabled":false}');
    return;
  }
  if (mode === "--request") return request(args, lookup);
  holdOpsLock("claude-refresh");
  const prior = readState();
  if (prior?.clientPid !== undefined) {
    requireExited(prior.clientPid);
    delete prior.clientPid;
  }
  if (mode === "--tick" && process.env.CAPACITY_OPS === "1") {
    if (prior?.enabled && !prior.halted) await tick(prior, args, lookup);
    return;
  }
  if (args.length) throw new Error("arguments");
  if (mode === "--disable") {
    if (prior) persist({ ...prior, enabled: false });
    console.log('{"enabled":false}');
    return;
  }
  if (mode !== "--enable" && mode !== "--rearm") throw new Error("arguments");
  if (prior?.halted && mode !== "--rearm") throw new Error("halted");
  const pin = enrolledPin();
  binary(pin);
  if (!checkWorkDir()) throw new Error("unsafe-directory");
  const binding = await identity();
  const now = Date.now();
  if (!binding || (prior && prior.checkedAt > now)) throw new Error("invalid-cache");
  if (
    prior &&
    mode !== "--rearm" &&
    (prior.account !== binding.account || JSON.stringify(prior.pin) !== JSON.stringify(pin))
  )
    throw new Error("binding");
  const attempts = prior?.attempts ?? (binding.fetched > now - DAY_MS ? [binding.fetched] : []);
  const state: State = {
    enabled: true,
    pin,
    account: binding.account,
    attempts,
    checkedAt: now,
    observedAt: Math.max(prior?.observedAt ?? 0, binding.fetched),
    failures: prior?.failures ?? 0,
    halted: null,
    outcome: "enabled",
    gate: "none",
  };
  persist(state);
  report(state);
}
if (import.meta.main) {
  try {
    await runRefresh(process.argv.slice(2), lookupLogin);
  } catch {
    // intentional-swallow: never print CLI output, paths, account IDs or parser diagnostics.
    console.error("Claude refresh unavailable");
    process.exitCode = 1;
  }
}
