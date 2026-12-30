#!/usr/bin/env bun
/**
 * Records which Python tests under `evals/` pass on a checkout, one process per test module.
 *
 *   bun evals/parity/baseline.ts --root <checkout>   run every tracked test module of that
 *                                                    checkout and write the record here
 *   bun evals/parity/baseline.ts --only <module>     run the named module(s) and print the result
 *   bun evals/parity/baseline.ts --check             list test files that changed since the record
 *
 * Without `--root` the checkout this file is in is tested. That is refused for the full run when
 * the checkout is a Minsky workspace: the comparison tests start their children in a macOS
 * sandbox that denies `~/.local/state/minsky`, where workspaces live, so some ninety tests fail
 * there for a reason that has nothing to do with the code. Test a checkout elsewhere that is at
 * the same commit and has the pinned task suite at `evals/suite` (it is not in version control).
 *
 * Each module runs as `uv run --locked python <this folder>/unittest_report.py <module> <report>`
 * from the tested checkout's `evals/`, which resolves imports the way `python -m unittest
 * <module>` does. A module that cannot be imported that way is run a second time with
 * `evals/agent` on the import path, and the record says which form produced its result.
 *
 * The run cannot reach a model or start a container: `claude`, `codex`, `docker` and `minsky` on
 * PATH are replaced by stubs that log the call and exit 127, the environment holds only the
 * variables named in `runEnvironment`, and the state directory is an empty temporary one, so the
 * Docker admission ledger of a benchmark running on the same machine is out of reach. A module
 * whose tests reached for a blocked tool is listed with the tool and a count, because its result
 * is the result under the stub. The log's path is written into each stub, so a test that starts
 * the tool with an environment of its own is still counted. A sandbox can deny the stub its
 * write. The tool is then listed under `blockedUnlogged`, without a count, when either the stub's
 * own complaint reached the module's output or the stub's file was read during the run (its
 * last-read time moved). A test that replaces PATH reaches no stub and leaves no trace here.
 *
 * The `minsky` stub has a second effect that the record depends on. The comparison tests refuse
 * to run from the checkout that the `minsky` command on PATH runs from, to protect a live
 * installation. With the stub first on PATH no checkout is that one, so the main checkout can be
 * tested.
 *
 * The run leaves nothing in the tested checkout: Python's compiled files go to a temporary
 * directory. Compiled files that are already there are not removed, and one test reads them (see
 * the ledger).
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

const HERE = resolve(import.meta.dir, "..", "..");

function say(line: string): void {
  process.stdout.write(`${line}\n`);
}

/** Progress and refusals go to stderr, so that stdout carries only the result. */
function note(line: string): void {
  process.stderr.write(`${line}\n`);
}
const RECORD = join(HERE, "evals", "parity", "baseline", "python-tests.json");
const REPORTER = join(import.meta.dir, "unittest_report.py");
const BLOCKED_TOOLS = ["claude", "codex", "docker", "minsky"] as const;
const IMPORT_FAILURE = "unittest.loader._FailedTest";
const MODULE_TIMEOUT_MS = 900_000;
const OUTCOMES = [
  "pass",
  "skip",
  "expected-failure",
  "unexpected-success",
  "fail",
  "error",
] as const;

type Outcome = (typeof OUTCOMES)[number];
type Counts = Record<Outcome, number>;

interface ModuleRecord {
  file: string;
  sha256: string;
  /** "default" is the README form; "agent-on-path" adds `evals/agent` to the import path. */
  form: "default" | "agent-on-path";
  /** Why the default form was not used, when it was not. */
  defaultFormFailure?: string;
  /** Set when the module produced no report: the process's exit code and the end of its output. */
  runnerFailure?: string;
  testsRun: number;
  counts: Counts;
  /** Calls the module made to a blocked tool, by tool name. A lower bound: see the file header. */
  blockedCalls: Record<string, number>;
  /** Blocked tools whose stub ran and could not write to the log, as far as the output shows. */
  blockedUnlogged?: string[];
  /** Test id without the module prefix, to its outcome. */
  outcomes: Record<string, Outcome>;
  /** For every test that did not pass: what unittest printed last. */
  details: Record<string, string[]>;
}

interface Report {
  python: string;
  testsRun: number;
  counts: Counts;
  outcomes: Record<string, Outcome>;
  details: Record<string, string[]>;
}

/** Where one run keeps its files, and the checkout it tests. */
interface Run {
  root: string;
  work: string;
}

/** What a stub prints when it could not append to its log. Read back from the module's output. */
const UNLOGGED = "(call not logged)";
/** Every stub starts with this last-read time, in seconds, so that a later read shows. */
const NEVER_READ_SECONDS = 1;

function emptyCounts(): Counts {
  return {
    pass: 0,
    skip: 0,
    "expected-failure": 0,
    "unexpected-success": 0,
    fail: 0,
    error: 0,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseReport(text: string): Report {
  const raw: unknown = JSON.parse(text);
  if (!isRecord(raw) || !isRecord(raw.outcomes) || !isRecord(raw.details)) {
    throw new Error("unittest report has an unexpected shape");
  }
  const outcomes: Record<string, Outcome> = {};
  const counts = emptyCounts();
  for (const [id, outcome] of Object.entries(raw.outcomes)) {
    const known = OUTCOMES.find((name) => name === outcome);
    if (!known) throw new Error(`unittest report has an unknown outcome for ${id}`);
    outcomes[id] = known;
    counts[known] += 1;
  }
  const details: Record<string, string[]> = {};
  for (const [id, lines] of Object.entries(raw.details)) {
    details[id] = Array.isArray(lines) ? lines.map(String) : [String(lines)];
  }
  return {
    python: String(raw.python),
    testsRun: Number(raw.testsRun),
    counts,
    outcomes,
    details,
  };
}

/** Removes what differs between two runs of the same code: machine paths and object addresses. */
function scrub(text: string, root: string): string {
  let out = text.split(root).join("<repo>");
  out = out.split(homedir()).join("<home>");
  return out
    .replace(/(?:\/private)?\/var\/folders\/[^\s'":,)]+/g, "<tmp>")
    .replace(/(?:\/private)?\/tmp\/[^\s'":,)]+/g, "<tmp>")
    .replace(/0x[0-9a-fA-F]{6,}/g, "0x…");
}

async function capture(cmd: string[], cwd: string): Promise<string> {
  const proc = Bun.spawn({ cmd, cwd, stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  if (code !== 0) throw new Error(`${cmd.join(" ")} exited ${code}`);
  return out;
}

/** A path names a module only if every part of it can be written in an import statement. */
function isModulePath(file: string): boolean {
  return file
    .replace(/\.py$/, "")
    .split("/")
    .every((part) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(part));
}

async function trackedTestFiles(root: string): Promise<string[]> {
  const listing = await capture(["git", "ls-files", "-z", "--", "evals"], root);
  return listing
    .split("\0")
    .filter((path) => /(^|\/)test_[^/]*\.py$/.test(path))
    .sort();
}

function moduleName(file: string): string {
  return file
    .replace(/^evals\//, "")
    .replace(/\.py$/, "")
    .split("/")
    .join(".");
}

function sha256(root: string, file: string): string {
  return createHash("sha256")
    .update(readFileSync(join(root, file)))
    .digest("hex");
}

function shellQuote(text: string): string {
  return `'${text.split("'").join("'\\''")}'`;
}

/**
 * One stub per blocked tool, in `dir`. Each appends its name to `log`, whose path is written into
 * the script: a test that starts the tool with an environment of its own would lose a path passed
 * in a variable. Where the append is denied, the stub says so in the text it prints.
 */
function makeStubs(dir: string, log: string): string {
  mkdirSync(dir, { recursive: true });
  for (const tool of BLOCKED_TOOLS) {
    const path = join(dir, tool);
    const blocked = `parity baseline: ${tool} is blocked in this run`;
    const script =
      `#!/bin/sh\n` +
      `if { printf '%s\\n' ${shellQuote(tool)} >> ${shellQuote(log)}; } 2>/dev/null; then\n` +
      `  echo ${shellQuote(blocked)} >&2\n` +
      `else\n` +
      `  echo ${shellQuote(`${blocked} ${UNLOGGED}`)} >&2\n` +
      `fi\n` +
      `exit 127\n`;
    writeFileSync(path, script);
    chmodSync(path, 0o755);
    utimesSync(path, NEVER_READ_SECONDS, Date.now() / 1000);
  }
  return dir;
}

/**
 * The blocked tools whose stub file was read since `makeStubs` wrote it. Finding a program on
 * PATH does not read it; running it does, also under a sandbox that denies it every write.
 */
function stubsRead(dir: string): string[] {
  return BLOCKED_TOOLS.filter(
    (tool) => statSync(join(dir, tool)).atimeMs > NEVER_READ_SECONDS * 1000
  );
}

/** The whole environment of a test process. Anything not named here is absent. */
function runEnvironment(work: string, stubs: string, agentOnPath: boolean) {
  const env: Record<string, string> = {
    PATH: `${stubs}:${process.env.PATH ?? ""}`,
    HOME: homedir(),
    LANG: "en_US.UTF-8",
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    XDG_STATE_HOME: join(work, "state"),
    // Python then keeps its compiled files here and writes none into the tested checkout.
    PYTHONPYCACHEPREFIX: join(work, "pycache"),
  };
  if (agentOnPath) env.PYTHONPATH = "agent";
  return env;
}

/** The blocked tools whose stub printed that its call was not logged, in `text`. */
function unloggedTools(text: string): string[] {
  return BLOCKED_TOOLS.filter((tool) =>
    text.includes(`parity baseline: ${tool} is blocked in this run ${UNLOGGED}`)
  );
}

async function runForm(run: Run, module: string, agentOnPath: boolean) {
  const stem = join(run.work, `${module}${agentOnPath ? ".agent" : ""}`);
  const reportPath = `${stem}.json`;
  const logPath = `${stem}.log`;
  const blockedLog = `${stem}.blocked`;
  const stubs = makeStubs(`${stem}.tools`, blockedLog);
  const log = Bun.file(logPath);
  const proc = Bun.spawn({
    cmd: ["uv", "run", "--locked", "python", REPORTER, module, reportPath],
    cwd: join(run.root, "evals"),
    env: runEnvironment(run.work, stubs, agentOnPath),
    stdout: log,
    stderr: log,
    timeout: MODULE_TIMEOUT_MS,
  });
  const code = await proc.exited;
  const blockedCalls: Record<string, number> = {};
  if (existsSync(blockedLog)) {
    for (const tool of readFileSync(blockedLog, "utf8").split("\n").filter(Boolean)) {
      blockedCalls[tool] = (blockedCalls[tool] ?? 0) + 1;
    }
  }
  const output = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
  const reportText = existsSync(reportPath) ? readFileSync(reportPath, "utf8") : null;
  // A test that captures the tool's stderr shows it only in its own failure text.
  const complained = unloggedTools(`${output}\n${reportText ?? ""}`);
  const readButSilent = stubsRead(stubs).filter((tool) => blockedCalls[tool] === undefined);
  const blockedUnlogged = [...new Set([...complained, ...readButSilent])].sort();
  if (reportText === null) {
    const tail = output.trim().split("\n");
    const failure = `exit ${code}: ${scrub(tail.slice(-3).join(" | "), run.root)}`;
    return { report: null, blockedCalls, blockedUnlogged, failure };
  }
  return { report: parseReport(reportText), blockedCalls, blockedUnlogged, failure: null };
}

function importFailure(report: Report | null, root: string): string | null {
  if (!report) return null;
  const failed = Object.keys(report.outcomes).find((id) => id.startsWith(IMPORT_FAILURE));
  return failed ? scrub((report.details[failed] ?? ["import failed"]).join(" | "), root) : null;
}

async function runModule(
  run: Run,
  file: string
): Promise<{ record: ModuleRecord; python: string }> {
  const module = moduleName(file);
  let form: ModuleRecord["form"] = "default";
  let result = await runForm(run, module, false);
  const defaultFailure = importFailure(result.report, run.root);
  if (defaultFailure) {
    const second = await runForm(run, module, true);
    if (second.report && !importFailure(second.report, run.root)) {
      result = second;
      form = "agent-on-path";
    }
  }
  const prefix = `${module}.`;
  const strip = (id: string) => (id.startsWith(prefix) ? id.slice(prefix.length) : id);
  const outcomes: Record<string, Outcome> = {};
  const details: Record<string, string[]> = {};
  for (const [id, outcome] of Object.entries(result.report?.outcomes ?? {})) {
    outcomes[strip(id)] = outcome;
  }
  for (const [id, lines] of Object.entries(result.report?.details ?? {})) {
    if (result.report?.outcomes[id] !== "pass") {
      details[strip(id)] = lines.map((line) => scrub(line, run.root));
    }
  }
  const record: ModuleRecord = {
    file,
    sha256: sha256(run.root, file),
    form,
    ...(form === "agent-on-path" && defaultFailure ? { defaultFormFailure: defaultFailure } : {}),
    ...(result.failure ? { runnerFailure: result.failure } : {}),
    testsRun: result.report?.testsRun ?? 0,
    counts: result.report?.counts ?? emptyCounts(),
    blockedCalls: result.blockedCalls,
    ...(result.blockedUnlogged.length ? { blockedUnlogged: result.blockedUnlogged } : {}),
    outcomes,
    details,
  };
  return { record, python: result.report?.python ?? "" };
}

function summarize(record: ModuleRecord): string {
  const shown = OUTCOMES.filter((name) => record.counts[name] > 0).map(
    (name) => `${record.counts[name]} ${name}`
  );
  const blocked = [
    ...Object.keys(record.blockedCalls),
    ...(record.blockedUnlogged ?? []).map((tool) => `${tool} unlogged`),
  ].join(",");
  const note = record.runnerFailure ? ` RUNNER FAILED (${record.runnerFailure})` : "";
  return `${shown.join(", ") || "no tests"}${blocked ? ` [blocked: ${blocked}]` : ""}${note}`;
}

async function check(): Promise<number> {
  if (!existsSync(RECORD)) {
    say(`no record at ${RECORD}`);
    return 1;
  }
  const files = (await trackedTestFiles(HERE)).filter(isModulePath);
  const raw: unknown = JSON.parse(readFileSync(RECORD, "utf8"));
  const modules = isRecord(raw) && isRecord(raw.modules) ? raw.modules : {};
  const recorded = new Map<string, string>();
  for (const entry of Object.values(modules)) {
    if (isRecord(entry)) recorded.set(String(entry.file), String(entry.sha256));
  }
  const changed = files.filter(
    (file) => recorded.has(file) && recorded.get(file) !== sha256(HERE, file)
  );
  const added = files.filter((file) => !recorded.has(file));
  const removed = [...recorded.keys()].filter((file) => !files.includes(file));
  for (const file of changed) say(`changed  ${file}`);
  for (const file of added) say(`added    ${file}`);
  for (const file of removed) say(`removed  ${file}`);
  say(
    `${changed.length} changed, ${added.length} added, ${removed.length} removed, ` +
      `${files.length} tracked`
  );
  return changed.length + added.length + removed.length === 0 ? 0 : 1;
}

function valueOf(argv: string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const next = argv[i + 1];
    if (argv[i] === flag && next) out.push(next);
  }
  return out;
}

interface CheckoutState {
  /** Tracked files under `evals/` that differ from the commit. */
  changed: string[];
  /** Python files under `evals/` that git does not know: code the commit does not hold. */
  untrackedPython: string[];
  /** How many other files under `evals/` git does not know and does not ignore. */
  untrackedOther: number;
}

/**
 * How `evals/` in the checkout differs from its commit. The record names a commit, so its
 * outcomes must come from that commit's files.
 */
async function checkoutState(root: string): Promise<CheckoutState> {
  const listing = await capture(
    ["git", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "evals"],
    root
  );
  const entries = listing.split("\0").filter(Boolean);
  const changed: string[] = [];
  const untracked: string[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i] ?? "";
    const state = entry.slice(0, 2);
    const path = entry.slice(3);
    if (state === "??") untracked.push(path);
    else changed.push(path);
    // A rename or copy is followed by the path it came from.
    if (state.includes("R") || state.includes("C")) i += 1;
  }
  const untrackedPython = untracked.filter((path) => path.endsWith(".py")).sort();
  return {
    changed: changed.sort(),
    untrackedPython,
    untrackedOther: untracked.length - untrackedPython.length,
  };
}

async function main(argv: string[]): Promise<number> {
  if (argv.includes("--check")) return check();

  const only = valueOf(argv, "--only");
  // As it is spelled, by the operating system: `resolve` and plain `realpathSync` take `..`
  // out of the spelling as text, and `missing/../checkout` would then name a folder the
  // spelling does not lead to.
  const root = realpathSync.native(valueOf(argv, "--root")[0] ?? HERE);
  const underMinskyState = `${root}${sep}`.startsWith(
    `${join(homedir(), ".local", "state", "minsky")}${sep}`
  );
  const pinnedSuite = existsSync(join(root, "evals", "suite"));
  if (only.length === 0 && (underMinskyState || !pinnedSuite) && !argv.includes("--force")) {
    note(`not recording from ${root}:`);
    if (underMinskyState) {
      note("  it is under ~/.local/state/minsky, which the comparison tests' sandbox denies");
    }
    if (!pinnedSuite) note("  it has no pinned task suite at evals/suite");
    note("Pass --root <checkout> for one at the same commit without these, or --force.");
    return 2;
  }
  const state = await checkoutState(root);
  if (only.length === 0 && state.changed.length > 0 && !argv.includes("--force")) {
    note(`not recording from ${root}: tracked files under evals/ differ from its commit:`);
    for (const path of state.changed) note(`  ${path}`);
    note("The record would name a commit that does not hold what was tested. Or pass --force.");
    return 2;
  }

  const tracked = await trackedTestFiles(root);
  const files = tracked.filter(isModulePath);
  const unknown = only.filter((name) => !files.some((file) => moduleName(file) === name));
  if (unknown.length > 0) {
    note(`no tracked test module is named: ${unknown.join(", ")}`);
    return 2;
  }
  const selected = only.length ? files.filter((file) => only.includes(moduleName(file))) : files;
  const work = mkdtempSync(join(tmpdir(), "parity-baseline-"));
  const run: Run = { root, work };
  const modules: Record<string, ModuleRecord> = {};
  const totals = emptyCounts();
  let python = "";
  for (const [index, file] of selected.entries()) {
    const result = await runModule(run, file);
    modules[moduleName(file)] = result.record;
    python ||= result.python;
    for (const name of OUTCOMES) totals[name] += result.record.counts[name];
    note(`[${index + 1}/${selected.length}] ${moduleName(file)}: ${summarize(result.record)}`);
  }
  const record = {
    schema: 1,
    commit: (await capture(["git", "rev-parse", "HEAD"], root)).trim(),
    python,
    platform: `${process.platform}-${process.arch}`,
    conditions: {
      command: "uv run --locked python evals/parity/unittest_report.py <module> <report>",
      workingDirectory: "evals",
      environment: Object.keys(runEnvironment("", "", false)).sort(),
      blockedTools: [...BLOCKED_TOOLS],
      secondForm: "PYTHONPATH=agent, used only for a module the first form cannot import",
      // `changed` is empty unless the run was forced.
      checkout: { pinnedSuite, underMinskyState, ...state },
    },
    /** `test_*.py` files that are data of a test, not a module: a path part is no identifier. */
    notModules: tracked.filter((file) => !isModulePath(file)),
    totals,
    modules,
  };
  if (only.length) {
    say(JSON.stringify(record, null, 2));
    return 0;
  }
  mkdirSync(dirname(RECORD), { recursive: true });
  writeFileSync(RECORD, `${JSON.stringify(record, null, 2)}\n`);
  note(`wrote ${RECORD} (logs in ${work})`);
  return 0;
}

process.exitCode = await main(process.argv.slice(2));
