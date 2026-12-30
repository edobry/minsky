/**
 * Client for `evals/parity/oracle.py`: asks the Python code what it returns for an input.
 *
 * The oracle needs `uv` and the locked Python environment of `evals/`, which CI does not have.
 * Tests that talk to it run only when `PARITY_LIVE=1` is set, and then a missing `uv` is an
 * error: a live run that silently skipped would look like a pass.
 */
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { PyValue } from "../py/values";
import { asciiJson, encodeWire, type Wire, type WireOutcome } from "./wire";

const EVALS = resolve(import.meta.dir, "..", "..");
const START_TIMEOUT_MS = 120_000;

/** Where a Python function lives. `sysPath` entries are relative to `evals/`. */
export interface OracleTarget {
  module: string;
  fn: string;
  sysPath?: string[];
}

export interface OracleReply {
  outcome: WireOutcome;
  /** The arguments as they are after the call. */
  argsAfter: Wire[];
  /** The keyword arguments as they are after the call. */
  kwargsAfter: Record<string, Wire>;
  /** The file the called module was loaded from, relative to `evals/`; null for Python's own. */
  file: string | null;
}

/** Per function of the covered file: its lines and the lines that ran (none: never entered). */
export type CoverageReport = Record<string, { lines: number[]; hit: number[] }>;

export interface OracleOptions {
  /** Fixes Python's string hashing, and with it the order in which a set of strings iterates. */
  hashSeed?: number;
  /** Extra environment for the Python process, on top of PATH, HOME, LANG and TMPDIR. */
  env?: Record<string, string>;
}

/** The harness failed: the oracle is absent, died, or could not serve a request. */
export class OracleFault extends Error {}

export function liveRequested(): boolean {
  return process.env.PARITY_LIVE === "1";
}

export function recordRequested(): boolean {
  return process.env.PARITY_RECORD === "1";
}

const shared = new Map<number, Promise<Oracle>>();

/**
 * One oracle per hash seed for the whole test run. Starting Python through uv takes about a
 * second, and every test file would otherwise pay it. The process ends when this one does.
 */
export function sharedOracle(hashSeed = 0): Promise<Oracle> {
  let oracle = shared.get(hashSeed);
  if (!oracle) {
    oracle = Oracle.start({ hashSeed });
    shared.set(hashSeed, oracle);
  }
  return oracle;
}

/** Ends every shared oracle. A test file calls it when it is done, so no process outlives it. */
export async function closeSharedOracles(): Promise<void> {
  const open = [...shared.values()];
  shared.clear();
  for (const oracle of open) await (await oracle).close();
}

type Pending = { resolve: (line: string) => void; reject: (error: Error) => void };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class Oracle {
  private readonly pending: Pending[] = [];
  private closed: Error | null = null;

  private constructor(private readonly proc: Bun.Subprocess<"pipe", "pipe", "inherit">) {
    void this.pump();
  }

  static async start(options: OracleOptions = {}): Promise<Oracle> {
    if (!Bun.which("uv")) throw new OracleFault("uv is not on PATH; the Python oracle needs it");
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      LANG: "en_US.UTF-8",
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      ...(options.hashSeed === undefined ? {} : { PYTHONHASHSEED: String(options.hashSeed) }),
      ...options.env,
    };
    const proc = Bun.spawn({
      cmd: ["uv", "run", "--locked", "python", "-m", "parity.oracle"],
      cwd: EVALS,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });
    // Not a reason to keep the test run alive: when this process ends, stdin closes and so
    // does the oracle.
    proc.unref();
    const oracle = new Oracle(proc);
    const timer = setTimeout(() => proc.kill(), START_TIMEOUT_MS);
    try {
      await oracle.hello();
    } finally {
      clearTimeout(timer);
    }
    return oracle;
  }

  private async pump(): Promise<void> {
    const decoder = new TextDecoder();
    let buffered = "";
    for await (const chunk of this.proc.stdout) {
      buffered += decoder.decode(chunk, { stream: true });
      let newline = buffered.indexOf("\n");
      while (newline >= 0) {
        this.pending.shift()?.resolve(buffered.slice(0, newline));
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf("\n");
      }
    }
    const code = await this.proc.exited;
    this.closed = new OracleFault(`the Python oracle exited with code ${code}`);
    for (const waiter of this.pending.splice(0)) waiter.reject(this.closed);
  }

  private async request(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.closed) throw this.closed;
    const line = new Promise<string>((resolveLine, reject) => {
      this.pending.push({ resolve: resolveLine, reject });
    });
    // ASCII only, so the request reads the same whatever encoding Python picks for stdin.
    this.proc.stdin.write(`${asciiJson(body)}\n`);
    await this.proc.stdin.flush();
    const reply: unknown = JSON.parse(await line);
    if (!isRecord(reply)) throw new OracleFault("the Python oracle sent a reply that is no object");
    if (typeof reply.oracle === "string") throw new OracleFault(`oracle: ${reply.oracle}`);
    return reply;
  }

  async hello(): Promise<{ python: string; hashSeed: string }> {
    const reply = await this.request({ op: "hello" });
    return { python: String(reply.python), hashSeed: String(reply.hashSeed) };
  }

  /** SHA-256 of a file under `evals/`, as Python reads it. */
  async sha256(path: string): Promise<string> {
    return String((await this.request({ op: "sha256", path })).sha256);
  }

  async callWire(
    target: OracleTarget,
    args: Wire[],
    kwargs: Record<string, Wire> = {}
  ): Promise<OracleReply> {
    const reply = await this.request({ op: "call", ...target, args, kwargs });
    if (!Array.isArray(reply.argsAfter) || !isRecord(reply.kwargsAfter)) {
      throw new OracleFault("the Python oracle sent no arguments after the call");
    }
    const after = {
      argsAfter: reply.argsAfter as Wire[],
      kwargsAfter: reply.kwargsAfter as Record<string, Wire>,
      file: typeof reply.file === "string" ? reply.file : null,
    };
    if (reply.ok === true) return { outcome: { ok: true, value: reply.value as Wire }, ...after };
    if (!isRecord(reply.error)) throw new OracleFault("the Python oracle sent no error detail");
    const error = {
      type: String(reply.error.type),
      message: String(reply.error.message),
      mro: Array.isArray(reply.error.mro) ? reply.error.mro.map(String) : [],
    };
    return { outcome: { ok: false, error }, ...after };
  }

  async call(
    target: OracleTarget,
    args: PyValue[],
    kwargs: Record<string, PyValue> = {}
  ): Promise<OracleReply> {
    const wireKwargs: Record<string, Wire> = {};
    for (const [name, value] of Object.entries(kwargs)) wireKwargs[name] = encodeWire(value);
    return this.callWire(target, args.map(encodeWire), wireKwargs);
  }

  /** Starts recording which lines of a file under `evals/` run during later calls. */
  async cover(path: string): Promise<void> {
    await this.request({ op: "cover", path });
  }

  /** Stops recording and returns, per function, its lines and the lines that ran. */
  async covered(): Promise<CoverageReport> {
    const reply = await this.request({ op: "covered" });
    return (reply.functions ?? {}) as CoverageReport;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    await this.proc.stdin.end();
    await this.proc.exited;
  }
}
