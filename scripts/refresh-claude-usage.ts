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
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  cacheIdentity,
  classifyCommand,
  confirmedRefresh,
  decideRefresh,
  DAY_LIMIT,
  DAY_MS,
  REFRESH_VERSION,
} from "../packages/domain/src/capacity/claude-refresh";
import { createClaudeConfigReader } from "../packages/domain/src/capacity/local-sources";
import { nodeLocalFs } from "../packages/domain/src/capacity/live";
import { UUID_SHAPE } from "../packages/domain/src/capacity/collector";
import { resolveClaudeJsonPath } from "../packages/domain/src/mcp/claude-code-paths";
import { enrollment, readMarker } from "../src/commands/ops/conductor-marker";
import { holdOpsLock } from "./capacity-ops-lock";

const home = homedir();
const dir = join(home, ".local/state/minsky/conductor");
const cwd = join(dir, "usage-client");
const FILE = "claude-refresh.json";
const target = join(dir, FILE);
const stamp = z.int().nonnegative();
const stateSchema = z.strictObject({
  enabled: z.boolean(),
  pin: z.tuple([z.string().startsWith("/"), z.string(), z.literal(REFRESH_VERSION)]),
  account: z.string().regex(UUID_SHAPE),
  attempts: z.array(stamp).max(DAY_LIMIT),
  checkedAt: stamp,
  observedAt: stamp,
  failures: z.int().min(0).max(10),
  halted: z
    .enum([
      "incomplete",
      "account-changed",
      "clock",
      "client-changed",
      "auth",
      "unexpected-command",
      "invalid-cache",
      "unsafe-directory",
    ])
    .nullable(),
  outcome: z.enum(["enabled", "refreshed", "unchanged"]),
  gate: z.enum(["wait", "backoff", "cap", "heartbeat", "activity", "none"]),
});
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
function report(state: State) {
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
function command(path: string, args: string[], timeout: number): unknown {
  const r = Bun.spawnSync([path, ...args], {
    cwd,
    env: {
      HOME: home,
      USER: userInfo().username,
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin",
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout,
    killSignal: "SIGKILL",
    maxBuffer: 128 * 1024,
  });
  if (!r.success) return null;
  return JSON.parse(r.stdout.toString());
}
function stop(state: State, halted: NonNullable<State["halted"]>) {
  persist({ ...state, halted });
  process.exitCode = 1;
}
async function tick(state: State, args: string[]) {
  if (!state.enabled || state.halted) return;
  let client: string;
  try {
    if (
      JSON.stringify(args) !== JSON.stringify(state.pin) ||
      JSON.stringify(enrolledPin()) !== JSON.stringify(args)
    )
      return stop(state, "client-changed");
    client = binary(state.pin);
  } catch {
    return stop(state, "client-changed");
  }
  const before = await identity().catch(() => null);
  if (!before) return stop(state, "invalid-cache");
  if (before.account !== state.account) return stop(state, "account-changed");
  const now = Date.now();
  const observedAt = Math.max(before.fetched, state.observedAt);
  let activity = 0;
  try {
    activity = latestActivity(Math.max(observedAt, ...state.attempts), now);
  } catch {
    // intentional-swallow: an unreadable activity signal can only defer to the hourly heartbeat.
  }
  const gate = decideRefresh(state, observedAt, activity, now);
  if (gate === "clock") return stop(state, "clock");
  const attempts = state.attempts.filter((t) => t > now - DAY_MS);
  state = { ...state, attempts, observedAt, checkedAt: now, gate };
  if (gate === "cap" || gate === "backoff" || gate === "wait") return persist(state);
  if (!checkWorkDir()) return stop(state, "unsafe-directory");
  // Persist an interrupted-attempt halt before starting either process.
  // A crash between launch and attestation must never permit automatic retries.
  persist({ ...state, halted: "incomplete", attempts: [...attempts, now] });
  if (!signedIn.safeParse(command(client, ["auth", "status", "--json"], 5000)).success)
    return stop({ ...state, attempts: [...attempts, now] }, "auth");
  const started = Date.now();
  const reserved = { ...state, attempts: [...attempts, started], checkedAt: started };
  if (started < now || started - now > 10_000)
    return stop({ ...state, attempts: [...attempts, now] }, "clock");
  persist({ ...reserved, halted: "incomplete" });
  if (binary(state.pin) !== client) return stop(reserved, "client-changed");
  const result = command(client, usage, 15000);
  if (classifyCommand(result) !== "local") return stop(reserved, "unexpected-command");
  const after = await identity().catch(() => null);
  if (!after) return stop(reserved, "invalid-cache");
  const finished = Date.now();
  const outcome = confirmedRefresh(before, after, started, finished);
  if (outcome === "clock" || outcome === "account-changed") return stop(reserved, outcome);
  persist({
    ...reserved,
    checkedAt: finished,
    outcome,
    failures: outcome === "unchanged" ? Math.min(10, state.failures + 1) : 0,
    observedAt: Math.max(observedAt, after.fetched),
  });
}

async function main() {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === "--status") {
    const state = readState();
    if (state) report(state);
    else console.log('{"enabled":false}');
    return;
  }
  holdOpsLock("claude-refresh");
  const prior = readState();
  if (mode === "--tick" && process.env.CAPACITY_OPS === "1") {
    if (prior) await tick(prior, args);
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
try {
  await main();
} catch {
  // intentional-swallow: never print CLI output, paths, account IDs or parser diagnostics.
  console.error("Claude refresh unavailable");
  process.exitCode = 1;
}
