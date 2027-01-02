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
  DAY_LIMIT,
  DAY_MS,
  parseRefreshUsageMs,
  REFRESH_DEADLINES,
  REFRESH_TICK_WATCHDOG_MS,
  REFRESH_USAGE_ENV,
} from "../packages/domain/src/capacity/claude-refresh";
import {
  CLAUDE_CLIENT_FILE,
  clientFingerprint,
  clientRecordSchema,
  clientStatus,
  decideFollow,
  parseClientRecord,
  readClientVersion,
  UNSUPPORTED_VERSION,
  type ClientRecord,
} from "../packages/domain/src/capacity/claude-client";
import { decideHolder } from "../packages/domain/src/capacity/client-process";
import { CLAUDE_PLAN_FILE, claudePlanCheckNote } from "../packages/domain/src/capacity/claude-plan";
import {
  isSupportedClaudeVersion,
  SUPPORTED_CLAUDE_RANGE,
} from "../packages/domain/src/capacity/claude-source";
import { createClaudeConfigReader } from "../packages/domain/src/capacity/local-sources";
import { nodeLocalFs } from "../packages/domain/src/capacity/live";
import { ASSESSMENT_HORIZON_MS } from "../packages/domain/src/capacity/provider-assessment";
import {
  refreshLedgerSchema,
  SILENT_TIMEOUT_HALT,
} from "../packages/domain/src/capacity/refresh-ledger";
import {
  clearPending,
  diagnoseOutput,
  diagnosisGate,
  parseDiagnosticLog,
  rearmVerified,
  recordDiagnostic,
  statusOf,
  type DiagnosticLog,
  type DiagnosticRead,
  type DiagnosticRecord,
} from "../packages/domain/src/capacity/refresh-diagnostic";
import { defaultStartTimeOf } from "../packages/domain/src/conversation-run-state/claude-code-session-roster";
import { resolveClaudeJsonPath } from "../packages/domain/src/mcp/claude-code-paths";
import { enrollment, readMarker, readMarkerOutcome } from "../src/commands/ops/conductor-marker";
import { holdOpsLock } from "./capacity-ops-lock";
import {
  checkUsagePermit,
  runGatedCommand,
  type BeforePermit,
  type CommandResult,
} from "./claude-usage-permit";

const home = homedir();
const dir = join(home, ".local/state/minsky/conductor");
const cwd = join(dir, "usage-client");
const FILE = "claude-refresh.json";
const target = join(dir, FILE);
const DIAGNOSTIC_FILE = "claude-refresh-diagnostic.json";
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
  writePrivate(target, JSON.stringify(stateSchema.parse(state)));
}
// The allowlisted diagnostic log; an unsafe or corrupt file reads as "unreadable".
function readDiagnostics(): DiagnosticRead {
  const read = readMarkerOutcome(DIAGNOSTIC_FILE);
  if (read.kind === "missing") return null;
  return read.kind === "ok" ? parseDiagnosticLog(read.raw) : "unreadable";
}
// Never replaces an unreadable log: that would erase the record of a failure.
function noteDiagnostic(record: DiagnosticRecord, opts: { pending?: number } = {}) {
  const log = readDiagnostics();
  if (log === "unreadable") throw new Error("unsafe-diagnostics");
  writeDiagnostics(recordDiagnostic(log, record, record.at, opts));
}
function writeDiagnostics(log: DiagnosticLog) {
  writePrivate(join(dir, DIAGNOSTIC_FILE), JSON.stringify(log));
}
// Notes the tier the client reported for this account during this check.
function notePlan(check: Parameters<typeof claudePlanCheckNote>[0]) {
  try {
    const note = claudePlanCheckNote(check);
    if (note !== null) writePrivate(join(dir, CLAUDE_PLAN_FILE), note);
  } catch {
    // intentional-swallow: a lost note leaves that reading's plan unknown, never wrong.
  }
}
function writePrivate(path: string, data: string) {
  const temp = `${path}.${crypto.randomUUID()}`;
  if (Buffer.byteLength(data) > 8192) throw new Error("state-limit");
  const fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
  const directory = openSync(dir, constants.O_RDONLY);
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}
// While halted, the last outcome belongs to an earlier check and is reported as
// `priorOutcome`, with the allowlisted diagnosis of the latest attempt if one exists.
// Also names the program the ledger runs, when it last changed, and an unaccepted version.
function report(state: State) {
  const record = parseClientRecord(readMarker(CLAUDE_CLIENT_FILE));
  const status = statusOf(state, readDiagnostics(), Date.now());
  const client = clientStatus(state.pin, state.halted, record, state.unsettled);
  console.log(JSON.stringify({ ...status, ...client }));
}
// The Ops setting's program. Its schema accepts only a version in the accepted range.
function enrolledPin(): State["pin"] {
  const marker = enrollment.parse(JSON.parse(readMarker() ?? "null"));
  if (!("pin" in marker)) throw new Error("not-enrolled");
  return marker.pin;
}
interface ClientFile {
  path: string;
  fingerprint: string;
}
// The file a pinned path leads to now. A missing file, anything but a regular file, and a file
// that group or others can write are refused whatever version it is.
function clientFile(pinned: string): ClientFile {
  const path = realpathSync(pinned);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.mode & 0o022) throw new Error("client-changed");
  return { path, fingerprint: clientFingerprint(stat) };
}
// The exact pinned file, for the modes that never follow a change.
function binary(pin: State["pin"]) {
  const file = clientFile(pin[0]);
  if (file.fingerprint !== pin[1]) throw new Error("client-changed");
  return file.path;
}
// A lost note leaves `--status` without the time of the change; it never decides a launch.
function noteClient(record: ClientRecord) {
  try {
    writePrivate(join(dir, CLAUDE_CLIENT_FILE), JSON.stringify(clientRecordSchema.parse(record)));
  } catch {
    // intentional-swallow: the note only describes the change that the ledger already holds.
  }
}
// The Ops setting and the ledger name one program, so they change together: if the ledger
// cannot be written, the setting is put back as it was. `prior` is null before any `--enable`.
// The setting goes first, so a crash between the two writes never leaves a ledger that is ahead
// of the setting. It leaves a setting that is ahead of the ledger:
// - from `follow`, which first writes a ledger that is not halted, the next pass finds the file
//   changed, reads its version again and writes both;
// - from `--rebind` to another path, the next pass stops with `client-changed` (the path is
//   never followed), and a ledger that was already halted stays so. Running the same
//   `--rebind --execute` again writes both, and `--rearm` then lifts the halt.
function bind(prior: State | null, pin: State["pin"], record: ClientRecord) {
  const setting = join(dir, "ops.json");
  const before = readMarker();
  writePrivate(setting, JSON.stringify({ enabled: true, pin }));
  try {
    if (prior !== null) persist({ ...prior, pin });
  } catch (error) {
    if (before !== null) writePrivate(setting, before);
    throw error;
  }
  noteClient(record);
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
async function identity(signal?: AbortSignal) {
  const reader = createClaudeConfigReader({
    configPath: resolveClaudeJsonPath({}, home),
    fs: nodeLocalFs,
  });
  const data = await reader.read(signal ?? AbortSignal.timeout(REFRESH_DEADLINES.identityMs));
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
const signedOut = z.object({ loggedIn: z.literal(false) });
// The only other field kept from the sign-in answer. It never decides a halt.
const reportedPlan = z.object({ planTier: z.string().optional().catch(undefined) });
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
// Sends a signal, or only asks with 0, and says who answered.
function signal(pid: number, name: 0 | "SIGKILL"): "none" | "foreign" | "own" {
  try {
    process.kill(pid, name);
    return "own";
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ESRCH") return "none";
    if (code === "EPERM") return "foreign";
    throw error;
  }
}
const CLIENT_END_MS = 1_000;
// Drops the PID that a cut-off check left, once its client is gone. The caller holds the lock, so
// no check is running and nothing else will end a client that is past its time. Refuses while the
// client is inside its time and while it is unclear who holds the PID.
async function releaseClient(prior: State, limits: Limits) {
  const pid = prior.clientPid;
  if (pid === undefined) return;
  const answer = signal(pid, 0);
  const holder = decideHolder({
    answer,
    startedAt: answer === "own" ? defaultStartTimeOf(pid) : null,
    reservedAt: prior.checkedAt,
    now: Date.now(),
    limitMs: checkLimit(limits),
  });
  if (holder === "running" || holder === "unclear") throw new Error("client-busy");
  if (holder === "overdue") {
    signal(pid, "SIGKILL");
    const until = performance.now() + CLIENT_END_MS;
    while (signal(pid, 0) === "own") {
      if (performance.now() > until) throw new Error("client-busy");
      await Bun.sleep(20);
    }
  }
  delete prior.clientPid;
}
// A check that was cut off (its helper killed, the Mac without power, Ops forced to stop) leaves
// the `incomplete` halt that `command` wrote. So does a check whose last read before the usage
// command took too long; that command then never ran. Nobody saw a result, so it counts as a
// failed check, a version read too: the backoff and the daily cap bound the next ones, and no
// number of them stops the checks for good. Kept while a diagnosis is owed, and when the
// diagnostic log holds a record from after the reservation: then the check was not cut off, an
// older build refused its output.
function resumeCutOff(state: State): State {
  if (!state.enabled || state.halted !== "incomplete") return state;
  const { attempts, checkedAt } = state;
  const log = readDiagnostics();
  if (!rearmVerified(state.halted, log, attempts)) return state;
  if (log !== null && log !== "unreadable" && log.records.some((r) => r.at >= checkedAt))
    return state;
  const resumed: State = {
    ...state,
    attempts: attempts.includes(checkedAt) ? attempts : [...attempts, checkedAt].slice(-DAY_LIMIT),
    halted: null,
    outcome: "unchanged",
    failures: Math.min(10, state.failures + 1),
  };
  persist(resumed);
  return resumed;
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
    timeout: REFRESH_DEADLINES.loginMs,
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

// The halt that only a verified zero-turn diagnosis plus an explicit --rearm can lift.
const GATED = "unexpected-command" as const;
async function command(
  state: State,
  path: string,
  login: string,
  args: string[],
  timeout: number,
  exitGrace = 0,
  beforePermit?: BeforePermit
): Promise<CommandResult> {
  // A crash from here on must leave a halt. A ledger already halted with the gated
  // `unexpected-command` (a diagnosis) keeps that code: `incomplete` would replace the
  // ledger's only record of the zero-turn requirement.
  const interrupted = state.halted === GATED ? GATED : "incomplete";
  return launch(
    path,
    login,
    args,
    timeout,
    exitGrace,
    (pid) => persist({ ...state, halted: interrupted, clientPid: pid }),
    beforePermit
  );
}
// The one way a client starts. `reserve` runs after the gate exists and before the only write
// that permits exec; `command` uses it to make the launch durable in the ledger.
async function launch(
  path: string,
  login: string,
  args: string[],
  timeout: number,
  exitGrace: number,
  reserve: (pid: number) => void,
  beforePermit?: BeforePermit
): Promise<CommandResult> {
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
  });
  return runGatedCommand(child, timeout, exitGrace, reserve, beforePermit);
}
// The attestation input. Null for a client that did not end normally and for output that is
// oversized or not JSON: the sign-in check reads that as signed out, except for a client that ran
// out of time (see `tick`), and the usage command as an unexpected answer.
function parsed(result: CommandResult): unknown {
  return result.termination === "exit-0" ? jsonOf(result) : null;
}
function jsonOf(result: CommandResult): unknown {
  if (result.bytes === null) return null;
  try {
    return JSON.parse(Buffer.from(result.bytes).toString());
  } catch {
    // intentional-swallow: unreadable output is an answer that attests nothing.
    return null;
  }
}
type Identity = NonNullable<Awaited<ReturnType<typeof identity>>>;
// One local cache reread after the command. An advance is recorded, never treated
// as attestation: it cannot show that no model turn ran.
async function cacheAfter(before: Identity): Promise<DiagnosticRecord["cache"]> {
  const after = await identity().catch(() => null);
  if (!after || after.account !== before.account) return "unverified";
  return after.fetched > before.fetched ? "advanced" : "unchanged";
}
function diagnosis(
  at: number,
  source: DiagnosticRecord["source"],
  result: CommandResult,
  cache: DiagnosticRecord["cache"]
): DiagnosticRecord {
  const { output, fields } = diagnoseOutput(result.bytes);
  return { at, source, termination: result.termination, output, fields, cache };
}
// Diagnostics never decide or delay a halt: the halt is already durable here.
async function noteFailure(
  at: number,
  result: CommandResult,
  before: Identity,
  opts: { pending?: number } = {}
) {
  try {
    noteDiagnostic(diagnosis(at, "check", result, await cacheAfter(before)), opts);
  } catch {
    // intentional-swallow: a lost diagnostic leaves `--status` without `lastFailure`, never wrong.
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
  /** True only when a check ran: a client was started and used up an attempt. */
  launched?: boolean;
}
// A client that gave no answer in time: a failed check with the normal backoff, no halt.
function timedOut(state: State, endedAt: number): Outcome {
  const failed: State = {
    ...state,
    checkedAt: endedAt,
    outcome: "unchanged",
    failures: Math.min(10, state.failures + 1),
  };
  persist(failed);
  return {
    result: "unchanged",
    reason: "timeout",
    earliestAt: nextEligibleAt(failed, failed.observedAt, "demand", endedAt),
    observedAt: failed.observedAt,
    launched: true,
  };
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

// What a program printed, or null when it printed nothing readable as text.
function textOf(result: CommandResult): string | null {
  if (result.bytes === null) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(result.bytes);
  } catch {
    // intentional-swallow: output that is not text is no version.
    return null;
  }
}
// The file behind a pinned path now, against the one whose version was just read.
function fileSince(pinned: string, seen: ClientFile): "same" | "changed" | "unsafe" {
  try {
    const now = clientFile(pinned);
    return now.path === seen.path && now.fingerprint === seen.fingerprint ? "same" : "changed";
  } catch {
    // intentional-swallow: a file that is gone or unsafe is reported as exactly that.
    return "unsafe";
  }
}
// How long a version read may take: never longer than the sign-in check, and never longer than
// the wait this pass was given for its usage command.
function versionWait(limits: Limits) {
  return Math.min(REFRESH_DEADLINES.authMs, limits.usageMs);
}
// A pass that ran no check because the program changed. `earliestAt` is when the bounds on
// attempts allow a request again, as for every other wait, and never earlier than now.
// `fetched` is a cache fetch the ledger has not recorded yet; the interval counts from it too.
function clientUpdated(from: State, now: number, fetched = 0): Outcome {
  const observed = Math.max(fetched, from.observedAt);
  return {
    result: "waiting",
    reason: "client-updated",
    earliestAt: Math.max(now, nextEligibleAt(from, observed, "demand", now)),
  };
}
// The newest cache fetch on this machine, or 0 when the cache cannot be read. Only for the time
// a wait reports: it decides nothing.
async function newestFetch(): Promise<number> {
  return (await identity().catch(() => null))?.fetched ?? 0;
}

// The file behind the pinned path changed. This pass only reads its version, with the same
// protected launch as every client command, and starts nothing else. An accepted version is
// recorded in the Ops setting and the ledger for the next pass. One outside the range stops the
// checks with its text kept for `--status`. A read that settled nothing for a cause an update can
// produce ends the pass and is tried again at the next one, up to `UNSETTLED_CLIENT_HALT` passes
// in a row (see `decideFollow`). The path itself is never changed here.
async function follow(
  state: State,
  seen: ClientFile,
  lookup: LoginLookup,
  limits: Limits
): Promise<Outcome> {
  const halt = (code: NonNullable<State["halted"]>): Outcome => {
    stop(state, code);
    return { result: "halted", reason: code };
  };
  if (!checkWorkDir()) return halt("unsafe-directory");
  const login = effectiveLogin(lookup);
  if (!login) return halt("auth");
  // The reservation carries its own time, by which a later pass knows this client again.
  const reserved = { ...state, checkedAt: Date.now() };
  const answer = await command(reserved, seen.path, login, ["--version"], versionWait(limits));
  const now = Date.now();
  const decision = decideFollow({
    termination: answer.termination,
    output: textOf(answer),
    file: fileSince(state.pin[0], seen),
    unsettled: state.unsettled ?? 0,
  });
  if (decision.kind === "retry") {
    // Replaces the interrupted-attempt halt `command` left: nothing is wrong yet.
    const pending: State = { ...state, unsettled: decision.unsettled };
    persist(pending);
    return clientUpdated(pending, now, await newestFetch());
  }
  // Every other end closes the row of unsettled reads, a stop included.
  const settled: State = { ...state, unsettled: undefined };
  if (decision.kind === "stop") {
    stop(settled, "client-changed");
    return { result: "halted", reason: "client-changed" };
  }
  const record = {
    path: state.pin[0],
    fingerprint: seen.fingerprint,
    version: decision.version,
    changedAt: now,
    previousVersion: state.pin[2],
  };
  if (decision.kind === "unsupported") {
    noteClient({ ...record, supported: false });
    stop(settled, UNSUPPORTED_VERSION);
    return { result: "halted", reason: UNSUPPORTED_VERSION };
  }
  // Clear the interrupted-attempt halt before the two writes in `bind`: a crash between them
  // then leaves a ledger that is not halted, and the next pass reads the version again.
  persist(settled);
  bind(settled, [state.pin[0], seen.fingerprint, decision.version], { ...record, supported: true });
  return clientUpdated(settled, now, await newestFetch());
}

// `demand` marks an explicit local request. It shares every check below with the
// scheduled tick and differs only in the spacing rule: no activity scan, five minutes.
async function tick(
  state: State,
  args: string[],
  lookup: LoginLookup,
  limits: Limits,
  demand = false
): Promise<Outcome> {
  const halt = (from: State, code: NonNullable<State["halted"]>): Outcome => {
    stop(from, code);
    return { result: "halted", reason: code };
  };
  let seen: ClientFile;
  let recorded: boolean;
  try {
    const enrolled = enrolledPin();
    recorded = JSON.stringify(enrolled) === JSON.stringify(state.pin);
    // Ops reads its setting once, at its start. After `--rebind` moved the setting and the
    // ledger together, Ops still names the earlier path: start nothing and fail this pass, so
    // the stopped checks show until Ops is restarted. Nothing is halted.
    if (recorded && args.length === 3 && args[0] !== state.pin[0]) {
      process.exitCode = 1;
      return { result: "waiting", reason: "ops-restart" };
    }
    // The path is never followed: Ops, its setting and the ledger must name the same one.
    if (args.length !== 3 || args[0] !== state.pin[0] || enrolled[0] !== state.pin[0])
      return halt(state, "client-changed");
    seen = clientFile(state.pin[0]);
  } catch {
    return halt(state, "client-changed");
  }
  // The file behind the path changed: read its version, whether or not the setting has it yet.
  // After a failed check this waits like the next one, which could not use the version earlier.
  if (seen.fingerprint !== state.pin[1]) {
    const checked = Date.now();
    const earliestAt = nextEligibleAt(state, 0, "demand", checked);
    if (state.failures > 0 && checked < earliestAt)
      return { result: "waiting", reason: "backoff", earliestAt, observedAt: state.observedAt };
    return follow(state, seen, lookup, limits);
  }
  // The file is the ledger's and the setting names another one: nothing to follow.
  if (!recorded) return halt(state, "client-changed");
  // The ledger's own file is back, so a row of unsettled reads of another file has ended. The
  // count leaves the ledger with this pass's next write.
  if (state.unsettled !== undefined) state = { ...state, unsettled: undefined };
  const client = seen.path;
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
  // Near the weekly limit nobody may be working, and a used reset must still be seen soon.
  const nearLimit = before.nearLimit === true;
  const gate = decideRefresh(state, observedAt, activity, now, demand, nearLimit);
  if (gate === "clock") return halt(state, "clock");
  const attempts = state.attempts.filter((t) => t > now - DAY_MS);
  // Ledger enums predate "demand"; a launched request is stored as "none" so older
  // helpers still accept the file.
  const stored = gate === "demand" ? "none" : gate;
  state = { ...state, attempts, observedAt, checkedAt: now, gate: stored };
  if (gate === "cap" || gate === "backoff" || gate === "wait") {
    // A refused request leaves the ledger byte-for-byte as it found it.
    if (!demand) persist(state);
    const timing = demand ? "demand" : "idle";
    const earliestAt = nextEligibleAt(state, observedAt, timing, now, nearLimit);
    if (gate === "wait") return waitOutcome(before.fetched, now, earliestAt);
    return { result: "waiting", reason: gate, earliestAt, observedAt: before.fetched };
  }
  if (!checkWorkDir()) return halt(state, "unsafe-directory");
  const login = effectiveLogin(lookup);
  if (!login) return halt(state, "auth");
  // Persist an interrupted-attempt halt before starting either client command. A crash between
  // launch and attestation must cost a failed check: see `resumeCutOff`.
  const attemptAt = (at: number): State => ({
    ...state,
    attempts: [...attempts, at],
    checkedAt: at,
  });
  const checking = attemptAt(now);
  const authStarted = Date.now();
  const signIn = await command(
    checking,
    client,
    login,
    ["auth", "status", "--json"],
    REFRESH_DEADLINES.authMs
  );
  const authEnded = Date.now();
  // No answer in time says nothing about the login, only that the Mac was busy. No usage command
  // has started, so nothing was spent, and any number of these may follow each other. A client
  // that did say "signed out" and then hung has answered.
  if (signIn.termination === "timeout" && !signedOut.safeParse(jsonOf(signIn)).success) {
    const failed = timedOut(checking, authEnded);
    await noteFailure(now, signIn, before);
    return failed;
  }
  const auth = parsed(signIn);
  if (!signedIn.safeParse(auth).success) return halt(checking, "auth");
  const planTier = reportedPlan.safeParse(auth).data?.planTier;
  const planCheck = { planTier, account: state.account, startedAt: authStarted };
  // The shell cannot exec until the post-auth check passes. Reserve the PID first so
  // a login, fetch or update during that durable write is visible to the check.
  const reservedAt = Date.now();
  if (reservedAt < now) return halt(checking, "clock");
  const result = await command(
    attemptAt(reservedAt),
    client,
    login,
    usage,
    limits.usageMs,
    limits.exitGraceMs,
    (signal) =>
      checkUsagePermit({
        before,
        checkedAt: now,
        reservedAt,
        configStat: () => lstatSync(resolveClaudeJsonPath({}, home), { bigint: true }),
        ownerUid: process.getuid?.(),
        identity: () => identity(signal),
        file: () => fileSince(state.pin[0], seen),
        now: Date.now,
      })
  );
  const usageEnded = Date.now();
  // The waiting child is gone. Only now can the ledger drop its PID and interrupted halt.
  const { permit } = result;
  if (!permit) return halt(checking, "incomplete");
  if (permit.kind === "halt") return halt(checking, permit.reason);
  if (permit.kind === "advanced") {
    const { reading, at } = permit;
    const advanced: State = {
      ...checking,
      gate: "wait",
      observedAt: Math.max(observedAt, reading.fetched),
      checkedAt: at,
    };
    persist(advanced);
    notePlan({ ...planCheck, reading, endedAt: authEnded });
    return waitOutcome(
      reading.fetched,
      at,
      nextEligibleAt(advanced, advanced.observedAt, "demand", at)
    );
  }
  if (permit.kind === "client-updated") {
    // The sign-in check counted as an attempt, so the interval after it applies to a request.
    persist(checking);
    return clientUpdated(checking, permit.at);
  }
  const started = permit.at;
  const reserved = attemptAt(started);
  if (classifyCommand(parsed(result)) !== "local") {
    // Killed at the deadline without a byte of output: the client did not answer in time. That is
    // not the unexpected output the halt exists for, so it is a failed check with the normal
    // backoff, and only the third in a row stops the checker. Anything else stops it at once.
    const silent = result.termination === "timeout" && result.bytes?.byteLength === 0;
    const timeouts = (state.timeouts ?? 0) + 1;
    if (silent && timeouts < SILENT_TIMEOUT_HALT) {
      const failed = timedOut({ ...reserved, timeouts }, usageEnded);
      await noteFailure(started, result, before);
      return failed;
    }
    const stopped = halt(reserved, "unexpected-command");
    // The halt itself gates rearm; `pending` keeps that gate if a later diagnosis
    // fails its preflight and rewrites the halt code.
    await noteFailure(started, result, before, { pending: started });
    return stopped;
  }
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
    // An attested answer ends a row of silent timeouts.
    timeouts: undefined,
    observedAt: Math.max(observedAt, after.fetched),
  };
  persist(done);
  // The account was verified before and after. An earlier reading is outside the window.
  notePlan({ ...planCheck, reading: after, endedAt: usageEnded });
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
async function request(args: string[], lookup: LoginLookup, limits: Limits) {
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
  try {
    await releaseClient(prior, limits);
  } catch {
    // intentional-swallow: a live or unverifiable client means a check may be running.
    return inFlight();
  }
  if (!prior.enabled) return console.log(JSON.stringify({ result: "disabled", guidance: REREAD }));
  const state = resumeCutOff(prior);
  if (state.halted) {
    process.exitCode = 1;
    return console.log(
      JSON.stringify({ result: "halted", reason: state.halted, guidance: REREAD })
    );
  }
  const outcome = await tick(state, state.pin, lookup, limits, true);
  if (outcome.result === "halted") process.exitCode = 1;
  const latest = readState() ?? state;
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

// One explicit, budgeted diagnosis while halted with `unexpected-command`. It runs
// the same pinned client, identity checks, writer lock, durable reservation,
// sign-in preflight and zero-turn usage arguments as a check, then records only
// allowlisted categories. It never clears the halt: success only permits `--rearm`.
async function diagnose(args: string[], lookup: LoginLookup, limits: Limits) {
  if (args.length) throw new Error("arguments");
  const answer = (body: Record<string, unknown>, failed: boolean) => {
    if (failed) process.exitCode = 1;
    console.log(JSON.stringify({ ...body, guidance: DIAGNOSE_GUIDANCE }));
  };
  try {
    holdOpsLock("claude-refresh");
  } catch (error) {
    if (!isLockBusy(error)) throw error;
    return answer({ result: "in-flight" }, true);
  }
  const prior = readState();
  if (!prior) return answer({ result: "not-enrolled" }, true);
  try {
    await releaseClient(prior, limits);
  } catch {
    // intentional-swallow: a live or unverifiable client means a check may be running.
    return answer({ result: "in-flight" }, true);
  }
  const log = readDiagnostics();
  if (log === "unreadable") return answer({ result: "refused", reason: "diagnostics" }, true);
  const now = Date.now();
  const gate = diagnosisGate(prior, log, now);
  if (gate.kind !== "allowed") return answer({ result: gate.kind, ...stripKind(gate) }, true);
  // Record the zero-turn requirement before any check can rewrite the halt code,
  // so no failed, interrupted or foreign diagnosis can lift it. Legacy halts that
  // predate the log get it here; an existing requirement is kept as it was.
  if (log === null || log.pending === undefined) {
    writeDiagnostics({ records: log?.records ?? [], pending: now });
  }
  // The ledger is the authoritative record: from here every write keeps the gated
  // halt, so removing or losing the diagnostic log can never lift the requirement.
  // A legacy ledger whose halt an earlier revision rewrote is moved back to it here.
  const held: State = { ...prior, halted: GATED };
  if (prior.halted !== GATED) persist(held);
  // A failed check is reported by its own code but never stored as the halt.
  const halt = (from: State, code: NonNullable<State["halted"]>) => {
    stop({ ...from, halted: GATED }, GATED);
    answer({ result: "halted", reason: code, halted: GATED }, true);
  };
  let client: string;
  try {
    if (JSON.stringify(enrolledPin()) !== JSON.stringify(prior.pin)) throw new Error("pin");
    client = binary(prior.pin);
  } catch {
    return halt(held, "client-changed");
  }
  const before = await identity().catch(() => null);
  if (!before) return halt(held, "invalid-cache");
  if (before.account !== prior.account) return halt(held, "account-changed");
  if (!checkWorkDir()) return halt(held, "unsafe-directory");
  const login = effectiveLogin(lookup);
  if (!login) return halt(held, "auth");
  const started = Date.now();
  if (started < now || started - now > 10_000) return halt(held, "clock");
  // Count the diagnosis and the ledger attempt durably before any client starts.
  const attempts = held.attempts.filter((t) => t > started - DAY_MS);
  const reserved: State = { ...held, attempts: [...attempts, started], checkedAt: started };
  const notRun: CommandResult = { termination: "not-run", bytes: null };
  noteDiagnostic(diagnosis(started, "diagnosis", notRun, "unverified"));
  persist(reserved);
  const auth = await command(
    reserved,
    client,
    login,
    ["auth", "status", "--json"],
    REFRESH_DEADLINES.authMs
  );
  if (!signedIn.safeParse(parsed(auth)).success) return halt(reserved, "auth");
  const current = await identity().catch(() => null);
  if (!current) return halt(reserved, "invalid-cache");
  if (current.account !== prior.account) return halt(reserved, "account-changed");
  if (binary(prior.pin) !== client) return halt(reserved, "client-changed");
  // As in `follow`, the client gets a reservation of its own time.
  const usageReserved = { ...reserved, checkedAt: Date.now() };
  const { usageMs, exitGraceMs } = limits;
  const result = await command(usageReserved, client, login, usage, usageMs, exitGraceMs);
  // Verification needs the ledger owner on the post-command read as well; an
  // unreadable or foreign identity is `unverified`, whether or not the cache moved.
  const after = await identity().catch(() => null);
  const cache: DiagnosticRecord["cache"] =
    after === null || after.account !== prior.account
      ? "unverified"
      : after.fetched > current.fetched
        ? "advanced"
        : "unchanged";
  const record = diagnosis(started, "diagnosis", result, cache);
  noteDiagnostic(record);
  if (after !== null && after.account !== prior.account) return halt(reserved, "account-changed");
  // Still halted: only an explicit rearm resumes automatic checks.
  persist(reserved);
  const verified = rearmVerified("unexpected-command", readDiagnostics(), reserved.attempts);
  const { at: _at, source: _source, ...categories } = record;
  answer(
    {
      result: "diagnosed",
      ...categories,
      verified,
      halted: "unexpected-command",
      attempts24h: reserved.attempts.length,
    },
    !verified
  );
}
const DIAGNOSE_GUIDANCE =
  "Automatic checks stay stopped. Inspect with --status; rearm only after a verified diagnosis.";
function stripKind<T extends { kind: string }>({ kind: _kind, ...rest }: T) {
  return rest;
}

const REBIND_PREVIEW = "Nothing was written. Run the same command with --execute to record it.";
const REBIND_DONE =
  "Restart Ops so that it reads the setting; until then scheduled checks start nothing. " +
  "A halt is kept: lift it with --rearm.";
// The one explicit way to point the usage check at another Claude Code program, or to record a
// changed program at the same path while checks are stopped. It reads the program's version with
// the protected launch and accepts only a version in the range. A preview writes nothing. With
// --execute the Ops setting and the ledger change together, and the ledger keeps its owner, its
// attempts and any halt. The same command with the earlier path is the way back.
async function rebind(args: string[], lookup: LoginLookup, limits: Limits) {
  const [target, flag, ...rest] = args;
  if (!target || !/^\/[^\0\r\n]+$/.test(target) || rest.length) throw new Error("arguments");
  if (flag !== undefined && flag !== "--execute") throw new Error("arguments");
  const refuse = (reason: string, more: Record<string, unknown> = {}) => {
    process.exitCode = 1;
    console.log(JSON.stringify({ result: "refused", reason, ...more }));
  };
  holdOpsLock("claude-refresh");
  const prior = readState();
  if (prior) await releaseClient(prior, limits);
  let seen: ClientFile;
  try {
    seen = clientFile(target);
  } catch {
    return refuse("client-unsafe");
  }
  if (!checkWorkDir()) return refuse("unsafe-directory");
  const login = effectiveLogin(lookup);
  if (!login) return refuse("auth");
  // No ledger write surrounds this launch: a preview writes nothing, and a halt is never
  // replaced by an interrupted-attempt code. The lock above keeps every other launch out.
  const answer = await launch(seen.path, login, ["--version"], versionWait(limits), 0, () => {});
  const read = answer.termination === "exit-0" ? readClientVersion(textOf(answer) ?? "") : null;
  if (read === null || fileSince(target, seen) !== "same") return refuse("probe-failed");
  const version = read.text;
  // A suffixed version is named when it is refused, like any other outside the range.
  if (!read.plain || !isSupportedClaudeVersion(version))
    return refuse(UNSUPPORTED_VERSION, { version, accepted: SUPPORTED_CLAUDE_RANGE });
  let from: State["pin"] | null = prior?.pin ?? null;
  if (from === null) {
    try {
      from = enrolledPin();
    } catch {
      // intentional-swallow: no ledger and no usable setting means nothing is moved from.
    }
  }
  const now = Date.now();
  const summary = {
    client: { from: from?.[2] ?? null, to: version },
    path: from !== null && from[0] === target ? "same" : "changes",
    ledger: prior === null ? "absent" : "kept",
    halted: prior?.halted ?? null,
    attempts24h: prior?.attempts.filter((t) => t > now - DAY_MS).length ?? 0,
  };
  if (flag !== "--execute") {
    console.log(JSON.stringify({ result: "preview", ...summary, guidance: REBIND_PREVIEW }));
    return;
  }
  // The program is settled by this command, so a count of unsettled reads ends with it.
  const kept = prior === null ? null : { ...prior, unsettled: undefined };
  bind(kept, [target, seen.fingerprint, version], {
    path: target,
    fingerprint: seen.fingerprint,
    version,
    supported: true,
    changedAt: now,
    ...(from === null ? {} : { previousVersion: from[2] }),
  });
  console.log(JSON.stringify({ result: "rebound", ...summary, guidance: REBIND_DONE }));
}

/**
 * Deadlines a test may shorten through the imported entry point; never via CLI. The
 * one environment input is Ops's per-tick usage wait on `--tick`, which can only
 * shorten `usageMs` (see `parseRefreshUsageMs`).
 */
export interface Limits {
  usageMs: number;
  exitGraceMs: number;
  /**
   * The longest a whole check may take: a `--request` ends itself then, and a client that a
   * cut-off check left behind is ended after it. Left out, Cockpit's own watchdog time applies.
   */
  requestMs?: number;
}
const checkLimit = (limits: Limits) => limits.requestMs ?? REFRESH_TICK_WATCHDOG_MS;
const LIMITS: Limits = {
  usageMs: REFRESH_DEADLINES.usageMs,
  exitGraceMs: REFRESH_DEADLINES.exitGraceMs,
};

export async function runRefresh(argv: string[], lookup: LoginLookup, limits: Limits = LIMITS) {
  const [mode, ...args] = argv;
  if (mode === "--status") {
    const state = readState();
    if (state) report(state);
    else console.log('{"enabled":false}');
    return;
  }
  if (mode === "--request") {
    // Cockpit starts this apart from itself and may be gone, with its watchdog, before the
    // request ends. An identity read or an output pipe can stick past its own deadline, and a
    // stuck process holds the lock that every other check needs. Exiting releases the lock.
    // Never cleared: a read that was given up on can keep the process alive after the answer.
    setTimeout(() => process.exit(1), checkLimit(limits)).unref();
    return request(args, lookup, limits);
  }
  if (mode === "--diagnose") return diagnose(args, lookup, limits);
  if (mode === "--rebind") return rebind(args, lookup, limits);
  holdOpsLock("claude-refresh");
  const prior = readState();
  if (prior) await releaseClient(prior, limits);
  if (mode === "--tick" && process.env.CAPACITY_OPS === "1") {
    // Ops passes what is left of the tick it claimed. It can only shorten the wait;
    // an unreadable value starts nothing and fails the tick with the ledger untouched.
    const usageMs = parseRefreshUsageMs(process.env[REFRESH_USAGE_ENV]);
    if (usageMs === null) {
      process.exitCode = 1;
      return;
    }
    const scheduled = { ...limits, usageMs: Math.min(limits.usageMs, usageMs) };
    const state = prior && resumeCutOff(prior);
    if (state?.enabled && !state.halted) await tick(state, args, lookup, scheduled);
    // Enabled but halted: fail every scheduled tick so Ops records stopped checks
    // instead of a silent success. Nothing launches and the ledger is untouched.
    else if (state?.enabled && state.halted) process.exitCode = 1;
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
  if (prior && !rearmVerified(prior.halted, readDiagnostics(), prior.attempts)) {
    process.exitCode = 1;
    console.log(JSON.stringify({ result: "requires-diagnosis", guidance: DIAGNOSE_GUIDANCE }));
    return;
  }
  const pin = enrolledPin();
  binary(pin);
  if (!checkWorkDir()) throw new Error("unsafe-directory");
  const binding = await identity();
  const now = Date.now();
  if (!binding || (prior && prior.checkedAt > now)) throw new Error("invalid-cache");
  // Enable and rearm alike keep the ledger's owner and client: a different signed-in
  // account or Ops pin never inherits or resets this ledger's halt and budget.
  if (
    prior &&
    (prior.account !== binding.account || JSON.stringify(prior.pin) !== JSON.stringify(pin))
  ) {
    process.exitCode = 1;
    console.log(JSON.stringify({ result: "binding-mismatch" }));
    return;
  }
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
  // A successful rearm is the only transition that lifts a pending requirement.
  const log = readDiagnostics();
  if (typeof log === "object" && log !== null && log.pending !== undefined) {
    try {
      writeDiagnostics(clearPending(log));
    } catch {
      // intentional-swallow: a kept requirement can only ask for one more diagnosis later.
    }
  }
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
